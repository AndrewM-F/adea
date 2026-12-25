import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { Button } from '@adea-ai/ui/components/ui/button'
import { EmptyDescription } from '@adea-ai/ui/components/ui/empty'
import { cn } from '@adea-ai/ui/lib/utils'
import type { TaskSummary } from '@adea-ai/types'
import { RefreshCw } from '@lucide/solid'
import { slowerWhenIdle } from '@adea-ai/state/visible-interval'
import { createEffect, createMemo, createSignal, For, onSettled, Show } from 'solid-js'
import {
  createNoticeToast,
  dismissNotice,
  notifyError,
  notifyInfo,
} from '@adea-ai/app-ui/lib/notify'
import {
  LEAD_CHILD_JOBS_NOT_STARTED,
  leadChildCancelMessage,
  leadChildJobRows,
  leadChildStateLabel,
  type LeadChildJobRow,
  type LeadChildJobsPort,
  type LeadChildJobsRead,
} from './lead-child-jobs-state'
import {
  leadChildKnownJobs,
  leadChildrenUnsettled,
  leadChildSharedRead,
  readLeadChildren,
} from './lead-child-reads'
import { keepFocus } from './keep-focus'
import { taskJobSignal, taskOverviewStatus } from './task-overview-model'
import { TASK_STATUS_TEXT, TaskStatusRing } from './task-status-ring'
import { useViewActive } from './view-active'
import { subagentProgress } from './agent-subtask-handoff'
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
 * control plane had it, then only every 30 s (re-run of row 2, 2026-11-27 Mac cert). Only once nobody
 * has touched the app for ten minutes does it read every 30 s: a child that starts or ends is still
 * read at once then, through the lead's own events (`observed`).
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
   * The lead has ended (completed, failed, cancelled or timed out). Its machine stops answering
   * child reads once the turn's intent is retired, so a read it refuses then is not an error: the
   * block keeps the jobs it listed while the lead ran, or shows nothing when it listed none.
   */
  ended?: boolean
  /**
   * What the lead turn last showed: its state and how far its progress has read. Each change is one
   * read, shown or not, so a child that started or ended between polls is listed, and a lead that
   * just ended is read once more after its last child ended.
   */
  observed?: string
  /** Opens a child's own session in Dev, the same way the lead's task does. */
  onOpenSession?: (runtimeSessionId: string) => void
}) {
  const read = (): LeadChildJobsRead | null =>
    leadChildSharedRead(props.workspaceId, props.intentId)
  const [pending, setPending] = createSignal<ReadonlySet<string>>(new Set())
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
    const timer = setInterval(slowerWhenIdle(tick), LEAD_CHILD_JOBS_POLL_MS)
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
    // The outcome is a toast: the block keeps its rows and its height. What the cancel answers belongs
    // to the turn it was asked on, not to one shown since.
    const asked = lead()
    const key = `lead-child-cancel:${asked.workspaceId}:${asked.intentId}`
    dismissNotice(key)
    try {
      const response = await asked.client.cancelLeadTurnChild(
        asked.workspaceId,
        asked.intentId,
        delegationId
      )
      const notify = response.childCancel.availability === 'unavailable' ? notifyError : notifyInfo
      notify(leadChildCancelMessage(role, response.childCancel), { key })
    } catch {
      notifyError(leadChildCancelMessage(role, 'request_failed'), { key })
    } finally {
      setPending((current) => {
        const next = new Set(current)
        next.delete(delegationId)
        return next
      })
      await refresh(asked)
    }
  }
  const known = () => leadChildKnownJobs(props.workspaceId, props.intentId)
  const available = () => {
    const value = read()
    return value?.availability === 'available' ? value : (known() ?? undefined)
  }
  const unavailable = () => {
    const value = read()
    return value?.availability === 'unavailable' ? value : undefined
  }
  /** Not started yet: an explanation, not a failure, so it stays in the block. */
  const notStarted = () =>
    unavailable()?.message === LEAD_CHILD_JOBS_NOT_STARTED ? unavailable() : undefined
  /** A read that failed for a lead still running, and nothing listed yet to show instead. */
  const failed = () => {
    const value = unavailable()
    return value && !notStarted() && !props.ended && !known() ? value : undefined
  }
  // Errors are toasts, never inline: the block keeps its place and its Refresh control.
  createNoticeToast(() => failed()?.message, {
    key: `lead-child-jobs:${props.workspaceId}:${props.intentId}`,
  })
  /** A finished lead whose jobs cannot be read and that listed none: nothing to show. */
  const hidden = () => Boolean(props.ended && unavailable() && !notStarted() && !known())
  return (
    <Show when={!hidden()}>
      <LeadChildJobsBlock
        notStarted={notStarted()?.message}
        available={available()}
        pending={pending()}
        onRefresh={() => void refresh()}
        onCancel={(delegationId, role) => void cancel(delegationId, role)}
        {...(props.onOpenSession ? { onOpenSession: props.onOpenSession } : {})}
      />
    </Show>
  )
}

/** A job reads as its Task does in the Tasks list: the same ring and colour. */
const childTaskStatus = (state: LeadChildJobRow['state']) =>
  state === 'completed' || state === 'cancelled'
    ? 'resolved'
    : taskOverviewStatus('in_progress', taskJobSignal({ state } as TaskSummary['job']))

function LeadChildJobsBlock(props: {
  notStarted: string | undefined
  available: Extract<LeadChildJobsRead, { availability: 'available' }> | undefined
  pending: ReadonlySet<string>
  onRefresh: () => void
  onCancel: (delegationId: string, role: string) => void
  onOpenSession?: (runtimeSessionId: string) => void
}) {
  const available = () => props.available
  const pending = () => props.pending
  const refresh = () => props.onRefresh()
  const cancel = (delegationId: string, role: string) => props.onCancel(delegationId, role)
  // Cancel job goes once it has been asked for.
  let section!: HTMLElement
  onSettled(() => keepFocus(section, () => section.querySelector('button')))
  return (
    <section
      ref={(element) => {
        section = element
      }}
      aria-label="Lead child jobs"
      class="flex flex-col gap-1"
    >
      <div class="flex min-h-7 items-center gap-2">
        <span class="text-xs font-medium text-muted-foreground">Child jobs</span>
        <ActionButton
          variant="ghost"
          size="icon-xs"
          aria-label="Refresh jobs"
          tooltip="Refresh jobs"
          tooltipSide="top"
          onClick={() => void refresh()}
        >
          <RefreshCw aria-hidden="true" />
        </ActionButton>
      </div>
      <Show when={props.notStarted}>
        {(message) => <EmptyDescription role="status">{message()}</EmptyDescription>}
      </Show>
      <Show when={available()}>
        {(value) => (
          <>
            <Show when={value().children.length === 0}>
              <EmptyDescription>The lead has not started any child jobs.</EmptyDescription>
            </Show>
            <ul class="flex flex-col gap-1" aria-label="Child jobs of this lead turn">
              {/* Keyed by job: each read answers new objects, and a row drawn anew loses a press under
                  way and the focus on its buttons. */}
              <For
                each={leadChildJobRows(value().children, pending())}
                keyed={(row) => row.delegationId}
              >
                {(row) => (
                  <li class="flex min-h-7 flex-wrap items-center gap-2">
                    <TaskStatusRing kind={childTaskStatus(row().state)} size="sm" />
                    <span class="max-w-full truncate text-sm" title={row().role}>
                      {row().role}
                    </span>
                    <span class={cn('text-xs', TASK_STATUS_TEXT[childTaskStatus(row().state)])}>
                      {leadChildStateLabel(row().state)}
                    </span>
                    <Show when={props.onOpenSession && row().runtimeSessionId}>
                      {(runtimeSessionId) => (
                        <Button
                          size="sm"
                          variant="ghost"
                          aria-label={`Open job in Dev: ${row().role}`}
                          onClick={() => props.onOpenSession?.(runtimeSessionId())}
                        >
                          Open in Dev
                        </Button>
                      )}
                    </Show>
                    <Show when={row().cancel.available}>
                      <Button
                        size="sm"
                        variant="ghost"
                        aria-label={`Cancel job: ${row().role}`}
                        onClick={() => void cancel(row().delegationId, row().role)}
                      >
                        Cancel job
                      </Button>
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
          </>
        )}
      </Show>
    </section>
  )
}
