import { createEffect, createMemo, createSignal, type Accessor } from 'solid-js'
import {
  leadChildCancelMessage,
  type LeadChildJobsPort,
  type LeadChildJobsRead,
} from './lead-child-jobs-state'
import { leadChildrenUnsettled, leadChildSharedRead, readLeadChildren } from './lead-child-reads'
import { visibleInterval } from './visible-interval'

/**
 * The child jobs of one dispatched lead turn, re-read every 5 seconds while the lead is live and,
 * after it ends or is stopped, while any child it lists has not ended, with each job's own cancel.
 * The read is the one the conversation's inline block shows (one shared read per turn), so the
 * Tasks panel and the block never disagree. Switching turns starts again from nothing.
 */
export function useLeadChildren(input: {
  client: LeadChildJobsPort
  workspaceId: Accessor<string | undefined>
  /** The dispatched turn whose children to read; nothing while none is dispatched. */
  intentId: Accessor<string | undefined>
  live: Accessor<boolean>
  /**
   * What the lead's progress last showed about its children. Each change is one read, so a child
   * the lead just started is listed at once, not on the next poll, which a fast child can finish
   * before.
   */
  observed?: Accessor<string | undefined>
}) {
  // Nothing is shown for a turn until a read of it answers here: a read already shared by another
  // view counts once this hook asked for the turn.
  const [asked, setAsked] = createSignal<string | null>(null)
  const read = (): LeadChildJobsRead | null => {
    const workspaceId = input.workspaceId()
    const intentId = input.intentId()
    return asked() === `${workspaceId}\u0000${intentId}`
      ? leadChildSharedRead(workspaceId, intentId)
      : null
  }
  const [pending, setPending] = createSignal<ReadonlySet<string>>(new Set())
  const [notice, setNotice] = createSignal<string | null>(null)
  // The effect passes the ids its compute read; a poll or a handler reads the current ones.
  const refresh = async (
    ids: readonly [string | undefined, string | undefined] = [input.workspaceId(), input.intentId()]
  ) => {
    const [workspaceId, intentId] = ids
    if (!workspaceId || !intentId) return
    await readLeadChildren(input.client, workspaceId, intentId)
    // A read for a turn this hook has since left shows nothing here.
    if (input.workspaceId() === workspaceId && input.intentId() === intentId)
      setAsked(`${workspaceId}\u0000${intentId}`)
  }
  createEffect(
    () => [input.workspaceId(), input.intentId()] as const,
    (ids) => {
      setAsked(null)
      setPending(new Set<string>())
      setNotice(null)
      void refresh(ids)
    }
  )
  // The lead started or ended a child: read the jobs again. The first value is the mount, which
  // the effect above already read.
  let observed: string | undefined
  createEffect(
    () => input.observed?.(),
    (next) => {
      const changed = observed !== undefined && next !== observed
      observed = next
      if (changed) void refresh()
    }
  )
  // A lead that just ended is read once more: its last child may have ended after the last poll.
  // A child that has not ended keeps the reads going after its lead ends or is stopped, until every
  // listed child has ended (row 2 of the 2026-11-27 Mac cert).
  // A memo, so only a change of the answer restarts the 5 s timer: the lead's state is re-read and
  // every child read lands in the shared reads more often than every 5 s, and each re-ran the
  // effect and restarted the timer before it fired (re-run of row 2 of the 2026-11-27 Mac cert).
  const polling = createMemo(
    () => (input.live() || leadChildrenUnsettled(read())) && Boolean(input.intentId())
  )
  let polled = false
  createEffect(polling, (following) => {
    if (!following) {
      if (polled) void refresh()
      polled = false
      return
    }
    polled = true
    // A hidden or unattended window skips its ticks and reads once when it is back.
    return visibleInterval(() => void refresh(), 5_000)
  })
  const cancel = async (delegationId: string, role: string) => {
    const workspaceId = input.workspaceId()
    const intentId = input.intentId()
    if (!workspaceId || !intentId || pending().has(delegationId)) return
    setPending(new Set([...pending(), delegationId]))
    setNotice(null)
    // What the cancel answers belongs to the turn it was asked on, not to one shown since.
    const say = (message: string) => {
      if (input.workspaceId() === workspaceId && input.intentId() === intentId) setNotice(message)
    }
    try {
      const response = await input.client.cancelLeadTurnChild(workspaceId, intentId, delegationId)
      say(leadChildCancelMessage(role, response.childCancel))
    } catch {
      say(leadChildCancelMessage(role, 'request_failed'))
    } finally {
      const next = new Set(pending())
      next.delete(delegationId)
      setPending(next)
      await refresh([workspaceId, intentId])
    }
  }
  return { read, pending, notice, refresh, cancel }
}
