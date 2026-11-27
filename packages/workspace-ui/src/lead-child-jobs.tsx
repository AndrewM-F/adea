import { Badge } from '@adea-ai/ui/components/ui/badge'
import { Button } from '@adea-ai/ui/components/ui/button'
import { EmptyDescription } from '@adea-ai/ui/components/ui/empty'
import { createEffect, createSignal, For, Show } from 'solid-js'
import {
  DESCENDANT_CANCEL_UNAVAILABLE,
  leadChildCancelMessage,
  leadChildJobRows,
  leadChildJobsRead,
  leadChildStateLabel,
  type LeadChildJobsPort,
  type LeadChildJobsRead,
} from './lead-child-jobs-state'
import { useViewActive } from './view-active'
import { subagentProgress } from './agent-thread-handoff'
import type { RuntimeEvent } from '@adea-ai/types/dev-runtime-wire'

/**
 * The latest child-jobs read per lead turn, shared by every mounted block for that turn: the
 * conversation's inline block and the Threads panel show the same read. A read is ordered by when
 * it was asked, so a slow answer still lands unless a later-asked read already did; a newer read
 * is never replaced by an older one.
 */
const [sharedReads, setSharedReads] = createSignal<
  Readonly<Record<string, Readonly<{ asked: number; read: LeadChildJobsRead }>>>
>({})
let asked = 0
const readKey = (workspaceId: string, intentId: string) => `${workspaceId}\u0000${intentId}`
function recordRead(key: string, order: number, read: LeadChildJobsRead) {
  setSharedReads((current) => {
    const held = current[key]
    if (held && held.asked > order) return current
    return { ...current, [key]: { asked: order, read } }
  })
}

/**
 * What the inline block re-reads on: the lead's state, how far its progress has read, and how many
 * child observations (`subagent.observed`) its events carry. A child that starts while the lead
 * waits moves only the last of these.
 */
export function leadChildJobsObserved(
  state: string | undefined,
  cursor: number,
  events: readonly RuntimeEvent[]
): string {
  return `${state ?? ''}:${cursor}:${subagentProgress(events)}`
}

/** A live lead's child jobs are read every 5 s while shown, and every 15 s in a hidden window. */
export const LEAD_CHILD_JOBS_POLL_MS = 5_000
export const LEAD_CHILD_JOBS_HIDDEN_TICKS = 3

/** Child jobs of one dispatched lead turn, each with its own cancel. Stopping the lead is separate. */
export function LeadChildJobs(props: {
  client: LeadChildJobsPort
  workspaceId: string
  intentId: string
  /** Re-read while the lead is live; a finished lead is read once. */
  live: boolean
  /**
   * What the lead turn last showed: its state and how far its progress has read. Each change is one
   * read, shown or not, so a child that started or ended between polls is listed, and a lead that
   * just ended is read once more after its last child ended.
   */
  observed?: string
  /** Opens a child's own session in Dev, the same way the lead's thread does. */
  onOpenSession?: (runtimeSessionId: string) => void
}) {
  const read = (): LeadChildJobsRead | null =>
    sharedReads()[readKey(props.workspaceId, props.intentId)]?.read ?? null
  const [pending, setPending] = createSignal<ReadonlySet<string>>(new Set())
  const [notice, setNotice] = createSignal<string | null>(null)
  // The lead turn a read is for: the effect below tracks it, a tick or a handler reads it as is.
  const lead = () => ({
    client: props.client,
    workspaceId: props.workspaceId,
    intentId: props.intentId,
  })
  const refresh = async ({ client, workspaceId, intentId } = lead()) => {
    const key = readKey(workspaceId, intentId)
    const order = ++asked
    try {
      const response = await client.getLeadTurnChildren(workspaceId, intentId, {
        limit: 50,
      })
      // The read is the turn's, not this block's: it lands in the shared reads even when the block
      // that asked was unmounted meanwhile. The turn's controls remount the block as they update,
      // and dropping those reads kept a running child unlisted until the lead ended (adea#4, row
      // 1d of the 2026-11-27 cert: 21 reads, each listing the child running, none shown).
      recordRead(key, order, leadChildJobsRead(response))
    } catch {
      recordRead(key, order, {
        availability: 'unavailable',
        message: 'Child jobs could not be read right now. Refresh to try again.',
      })
    }
  }
  createEffect(lead, (input) => {
    setPending(new Set<string>())
    setNotice(null)
    void refresh(input)
  })
  // The turn moved on (a step such as delegate_child, or its end): read the jobs again. The first
  // value is the mount, which the effect above already read.
  let observed: string | undefined
  createEffect(
    () => ({ next: props.observed, input: lead() }),
    ({ next, input }) => {
      const changed = observed !== undefined && next !== observed
      observed = next
      if (changed) void refresh(input)
    }
  )
  // The live re-read runs while this view is the one shown in the app; another view skips its
  // ticks and reads once when this one is shown again. A hidden or covered window still reads,
  // every third tick: the lead emits nothing while it waits on a child, so a skipped poll kept a
  // running child unlisted until the turn ended (adea#4, row 1d of the 2026-11-27 cert).
  const active = useViewActive()
  const shown = () => active() && document.visibilityState !== 'hidden'
  let hiddenTicks = 0
  const tick = () => {
    if (!active()) return
    if (document.visibilityState === 'hidden') {
      hiddenTicks += 1
      if (hiddenTicks < LEAD_CHILD_JOBS_HIDDEN_TICKS) return
    }
    hiddenTicks = 0
    void refresh()
  }
  // Shown again: read at once.
  const readIfShown = () => {
    if (shown()) {
      hiddenTicks = 0
      void refresh()
    }
  }
  createEffect(
    () => props.live,
    (live) => {
      if (!live) return
      hiddenTicks = 0
      const timer = setInterval(tick, LEAD_CHILD_JOBS_POLL_MS)
      document.addEventListener('visibilitychange', readIfShown)
      return () => {
        clearInterval(timer)
        document.removeEventListener('visibilitychange', readIfShown)
      }
    }
  )
  // Shown again (a kept view brought back): a live lead reads at once. Only the transition reads;
  // a lead going live starts its poll above, and a new lead is read by the first effect.
  let wasShown: boolean | undefined
  createEffect(
    () => ({ shown: active(), live: props.live, lead: lead() }),
    ({ shown: nowShown, live, lead: input }) => {
      const showing = nowShown && wasShown === false
      wasShown = nowShown
      if (showing && live && document.visibilityState !== 'hidden') void refresh(input)
    }
  )
  const cancel = async (delegationId: string, role: string) => {
    // `pending()` lags a write until the next flush; a second press before then is caught by
    // the updater, which sees the set the first press wrote.
    let claimed = false
    setPending((current) => {
      if (current.has(delegationId)) return current
      claimed = true
      return new Set([...current, delegationId])
    })
    if (!claimed) return
    setNotice(null)
    try {
      const response = await props.client.cancelLeadTurnChild(
        props.workspaceId,
        props.intentId,
        delegationId
      )
      setNotice(leadChildCancelMessage(role, response.childCancel))
    } catch {
      setNotice(leadChildCancelMessage(role, 'request_failed'))
    } finally {
      setPending((current) => {
        const next = new Set(current)
        next.delete(delegationId)
        return next
      })
      await refresh()
    }
  }
  const available = () => {
    const value = read()
    return value?.availability === 'available' ? value : undefined
  }
  return (
    <section aria-label="Lead child jobs" class="flex flex-col gap-1">
      <div class="flex flex-wrap items-center gap-2">
        <span class="text-sm font-medium">Child jobs</span>
        <Button size="sm" variant="ghost" onClick={() => void refresh()}>
          Refresh jobs
        </Button>
      </div>
      <Show when={read()?.availability === 'unavailable' ? read() : undefined}>
        {(value) => (
          <EmptyDescription role="status">
            {(value() as Extract<LeadChildJobsRead, { availability: 'unavailable' }>).message}
          </EmptyDescription>
        )}
      </Show>
      <Show when={available()}>
        {(value) => (
          <>
            <Show when={value().children.length === 0}>
              <EmptyDescription>The lead has not started any child jobs.</EmptyDescription>
            </Show>
            <ul class="flex flex-col gap-1" aria-label="Child jobs of this lead turn">
              <For each={leadChildJobRows(value().children, pending())}>
                {(row) => (
                  <li class="flex flex-wrap items-center gap-2">
                    <span>{row.role}</span>
                    <Badge variant="outline">{leadChildStateLabel(row.state)}</Badge>
                    <Show when={props.onOpenSession && row.runtimeSessionId}>
                      {(runtimeSessionId) => (
                        <Button
                          size="sm"
                          variant="ghost"
                          aria-label={`Open job in Dev: ${row.role}`}
                          onClick={() => props.onOpenSession?.(runtimeSessionId())}
                        >
                          Open in Dev
                        </Button>
                      )}
                    </Show>
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={!row.cancel.available}
                      aria-describedby={
                        row.cancel.available ? undefined : `lead-child-${row.delegationId}-reason`
                      }
                      aria-label={`Cancel job: ${row.role}`}
                      onClick={() => void cancel(row.delegationId, row.role)}
                    >
                      Cancel job
                    </Button>
                    <Show when={!row.cancel.available && row.cancel}>
                      {(state) => (
                        <span
                          id={`lead-child-${row.delegationId}-reason`}
                          class="text-muted-foreground text-xs"
                        >
                          {(state() as Readonly<{ reason: string }>).reason}
                        </span>
                      )}
                    </Show>
                  </li>
                )}
              </For>
            </ul>
            <Show when={!value().complete}>
              <EmptyDescription>
                Showing {value().children.length} of {value().totalChildren} child jobs.
              </EmptyDescription>
            </Show>
            <EmptyDescription>{DESCENDANT_CANCEL_UNAVAILABLE}</EmptyDescription>
          </>
        )}
      </Show>
      <Show when={notice()}>
        {(message) => <EmptyDescription role="status">{message()}</EmptyDescription>}
      </Show>
    </section>
  )
}
