import { Badge } from '@adea-ai/ui/components/ui/badge'
import { Button } from '@adea-ai/ui/components/ui/button'
import { EmptyDescription } from '@adea-ai/ui/components/ui/empty'
import { createEffect, createSignal, For, on, onCleanup, Show, untrack } from 'solid-js'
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

/** Child jobs of one dispatched lead turn, each with its own cancel. Stopping the lead is separate. */
export function LeadChildJobs(props: {
  client: LeadChildJobsPort
  workspaceId: string
  intentId: string
  /** Re-read while the lead is live; a finished lead is read once. */
  live: boolean
  /** Opens a child's own session in Dev, the same way the lead's thread does. */
  onOpenSession?: (runtimeSessionId: string) => void
}) {
  const read = (): LeadChildJobsRead | null =>
    sharedReads()[readKey(props.workspaceId, props.intentId)]?.read ?? null
  const [pending, setPending] = createSignal<ReadonlySet<string>>(new Set())
  const [notice, setNotice] = createSignal<string | null>(null)
  let disposed = false
  const refresh = async () => {
    const workspaceId = props.workspaceId
    const intentId = props.intentId
    const key = readKey(workspaceId, intentId)
    const order = ++asked
    try {
      const response = await props.client.getLeadTurnChildren(workspaceId, intentId, {
        limit: 50,
      })
      if (!disposed) recordRead(key, order, leadChildJobsRead(response))
    } catch {
      if (!disposed)
        recordRead(key, order, {
          availability: 'unavailable',
          message: 'Child jobs could not be read right now. Refresh to try again.',
        })
    }
  }
  createEffect(() => {
    void props.workspaceId
    void props.intentId
    setPending(new Set<string>())
    setNotice(null)
    void untrack(refresh)
  })
  // The live re-read runs only while the jobs are on screen: a hidden view or
  // window skips its ticks and reads once when it is shown again.
  const active = useViewActive()
  const shown = () => active() && document.visibilityState !== 'hidden'
  const readIfShown = () => {
    if (shown()) void refresh()
  }
  createEffect(() => {
    if (!props.live) return
    const timer = setInterval(readIfShown, 5_000)
    document.addEventListener('visibilitychange', readIfShown)
    onCleanup(() => {
      clearInterval(timer)
      document.removeEventListener('visibilitychange', readIfShown)
    })
  })
  createEffect(
    on(
      active,
      () => {
        if (props.live) readIfShown()
      },
      { defer: true }
    )
  )
  onCleanup(() => {
    disposed = true
  })
  const cancel = async (delegationId: string, role: string) => {
    if (pending().has(delegationId)) return
    setPending(new Set([...pending(), delegationId]))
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
      const next = new Set(pending())
      next.delete(delegationId)
      setPending(next)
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
