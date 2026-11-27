import { Badge } from '@adea-ai/ui/components/ui/badge'
import { Button } from '@adea-ai/ui/components/ui/button'
import { EmptyDescription } from '@adea-ai/ui/components/ui/empty'
import { createEffect, createMemo, createSignal, For, Show } from 'solid-js'
import {
  DESCENDANT_CANCEL_UNAVAILABLE,
  leadChildCancelMessage,
  leadChildJobRows,
  leadChildStateLabel,
  type LeadChildJobsPort,
  type LeadChildJobsRead,
} from './lead-child-jobs-state'
import { leadChildrenUnsettled, leadChildSharedRead, readLeadChildren } from './lead-child-reads'
import { useViewActive } from './view-active'
import { subagentProgress } from './agent-thread-handoff'
import type { RuntimeEvent } from '@adea-ai/types/dev-runtime-wire'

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

/**
 * A live lead's child jobs are read every 5 s while its view is the one shown, in a hidden or
 * covered window too: reading every third tick there (!648) showed a child `running` 14 s after the
 * control plane had it, then only every 30 s (re-run of row 2, 2026-11-27 Mac cert).
 */
export const LEAD_CHILD_JOBS_POLL_MS = 5_000

/** Child jobs of one dispatched lead turn, each with its own cancel. Stopping the lead is separate. */
export function LeadChildJobs(props: {
  client: LeadChildJobsPort
  workspaceId: string
  intentId: string
  /**
   * Re-read while the lead is live. A finished or stopped lead is read once more, and then for as
   * long as any child it lists has not ended: a child keeps running after its lead stops.
   */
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
    leadChildSharedRead(props.workspaceId, props.intentId)
  const [pending, setPending] = createSignal<ReadonlySet<string>>(new Set())
  const [notice, setNotice] = createSignal<string | null>(null)
  // The lead turn a read is for: the effect below tracks it, a tick or a handler reads it as is.
  const lead = () => ({
    client: props.client,
    workspaceId: props.workspaceId,
    intentId: props.intentId,
  })
  const refresh = ({ client, workspaceId, intentId } = lead()) =>
    readLeadChildren(client, workspaceId, intentId)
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
  // ticks and reads once when this one is shown again. A hidden or covered window reads on every
  // tick: the lead emits nothing while it waits on a child, so a skipped poll kept a running child
  // unlisted until the turn ended (adea#4, row 1d of the 2026-11-27 cert), and reading only every
  // third tick there kept it `dispatched` for 14 s, then 30 s between reads (re-run of row 2).
  const active = useViewActive()
  const shown = () => active() && document.visibilityState !== 'hidden'
  const tick = () => {
    if (active()) void refresh()
  }
  // Shown again: read at once.
  const readIfShown = () => {
    if (shown()) void refresh()
  }
  // The jobs are followed while the lead is live, and after it ends while any listed child has not:
  // the lead's own end stopped the reads, so a child still running then was shown `running` after
  // it completed, and one read only as dispatched stayed so (row 2 of the 2026-11-27 Mac cert).
  // A memo, so only a change of the answer restarts the poll: `live` is worked out from the lead's
  // view, which updates every few seconds while the lead runs, and every child read lands in the
  // shared reads. Each update re-ran the poll's effect and restarted its 5 s timer, which so never
  // fired; the jobs were read only when the lead's progress moved (14 s, then every ~30 s, in the
  // re-run of row 2).
  const following = createMemo(() => props.live || leadChildrenUnsettled(read()))
  createEffect(following, (live) => {
    if (!live) return
    const timer = setInterval(tick, LEAD_CHILD_JOBS_POLL_MS)
    document.addEventListener('visibilitychange', readIfShown)
    return () => {
      clearInterval(timer)
      document.removeEventListener('visibilitychange', readIfShown)
    }
  })
  // Shown again (a kept view brought back): a live lead reads at once. Only the transition reads;
  // a lead going live starts its poll above, and a new lead is read by the first effect.
  let wasShown: boolean | undefined
  createEffect(
    () => ({ shown: active(), live: following(), lead: lead() }),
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
