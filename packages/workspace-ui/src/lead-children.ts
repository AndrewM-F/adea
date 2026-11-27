import { createEffect, createSignal, onCleanup, type Accessor } from 'solid-js'
import {
  leadChildCancelMessage,
  leadChildJobsRead,
  type LeadChildJobsPort,
  type LeadChildJobsRead,
} from './lead-child-jobs-state'

/**
 * The child jobs of one dispatched lead turn, re-read every 5 seconds while the lead is live,
 * with each job's own cancel. Switching turns starts again from nothing.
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
  const [read, setRead] = createSignal<LeadChildJobsRead | null>(null)
  const [pending, setPending] = createSignal<ReadonlySet<string>>(new Set())
  const [notice, setNotice] = createSignal<string | null>(null)
  let epoch = 0
  // The effect passes the ids its compute read; a poll or a handler reads the current ones.
  const refresh = async (
    ids: readonly [string | undefined, string | undefined] = [input.workspaceId(), input.intentId()]
  ) => {
    const current = ++epoch
    const [workspaceId, intentId] = ids
    if (!workspaceId || !intentId) return
    try {
      const response = await input.client.getLeadTurnChildren(workspaceId, intentId, {
        limit: 50,
      })
      if (current === epoch) setRead(leadChildJobsRead(response))
    } catch {
      if (current === epoch)
        setRead({
          availability: 'unavailable',
          message: 'Child jobs could not be read right now. Refresh to try again.',
        })
    }
  }
  createEffect(
    () => [input.workspaceId(), input.intentId()] as const,
    (ids) => {
      setRead(null)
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
  let polled = false
  createEffect(
    () => input.live() && Boolean(input.intentId()),
    (polling) => {
      if (!polling) {
        if (polled) void refresh()
        polled = false
        return
      }
      polled = true
      const timer = setInterval(() => void refresh(), 5_000)
      return () => clearInterval(timer)
    }
  )
  onCleanup(() => {
    epoch += 1
  })
  const cancel = async (delegationId: string, role: string) => {
    const workspaceId = input.workspaceId()
    const intentId = input.intentId()
    if (!workspaceId || !intentId || pending().has(delegationId)) return
    setPending(new Set([...pending(), delegationId]))
    setNotice(null)
    try {
      const response = await input.client.cancelLeadTurnChild(workspaceId, intentId, delegationId)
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
  return { read, pending, notice, refresh, cancel }
}
