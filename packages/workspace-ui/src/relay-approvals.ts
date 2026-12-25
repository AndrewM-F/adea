import { createSignal, onSettled, type Accessor } from 'solid-js'

import type {
  RelayApprovalRequest,
  RelayApprovalService,
  SpendAlertNotice,
  SpendAlertService,
} from './platform'
import { visibleInterval } from './visible-interval'

/** How often the open workspace asks the main machine for waiting requests. */
const POLL_MS = 2_000

/**
 * Every field of these records is a string, number or boolean, so equal fields mean an unchanged
 * record. A poll that returns the same records then notifies nothing and redraws nothing.
 */
function sameFields<T extends object>(left: T, right: T): boolean {
  const keys = Object.keys(right) as (keyof T)[]
  return keys.length === Object.keys(left).length && keys.every((key) => left[key] === right[key])
}

function sameRequests(
  left: readonly RelayApprovalRequest[],
  right: readonly RelayApprovalRequest[]
): boolean {
  return (
    left.length === right.length &&
    left.every((request, index) => sameFields(request, right[index]!))
  )
}

/**
 * The main machine's waiting session requests, for the agent view to show and answer. Without a
 * service (any surface but the desktop main machine) there are never any.
 */
export function useRelayApprovals(service: RelayApprovalService | undefined): Readonly<{
  approvals: Accessor<readonly RelayApprovalRequest[]>
  approve(requestId: string): Promise<void>
  deny(requestId: string): Promise<void>
}> {
  const [approvals, setApprovals] = createSignal<readonly RelayApprovalRequest[]>([], {
    equals: sameRequests,
  })
  const answering = new Set<string>()
  // Reads overlap: one older than what is shown, or begun before an answer, is out of date.
  let started = 0
  let settled = 0
  async function refresh() {
    if (!service) return
    const read = ++started
    try {
      const requests = await service.list()
      if (read <= settled) return
      settled = read
      setApprovals(requests)
    } catch {
      // The requests still wait on the machine: they stay until the next read answers.
    }
  }
  async function answer(requestId: string, approve: boolean) {
    if (!service || answering.has(requestId)) return
    answering.add(requestId)
    try {
      await service.answer(requestId, approve)
      settled = started
      setApprovals((current) => current.filter((request) => request.requestId !== requestId))
      await refresh()
    } finally {
      answering.delete(requestId)
    }
  }
  onSettled(() => {
    if (!service) return
    void refresh()
    return visibleInterval(() => void refresh(), POLL_MS)
  })
  return {
    approvals,
    approve: (requestId) => answer(requestId, true),
    deny: (requestId) => answer(requestId, false),
  }
}

/** How often the open workspace asks this machine's host whether spend reached the alert line. */
const SPEND_POLL_MS = 5_000

/**
 * The latest spend alert from this machine's Pi host, until the person dismisses that report. A
 * newer report shows again. Without a service there is never one.
 */
export function useSpendAlert(service: SpendAlertService | undefined): Readonly<{
  notice: Accessor<SpendAlertNotice | undefined>
  dismiss(): void
}> {
  const [latest, setLatest] = createSignal<SpendAlertNotice | undefined>(undefined, {
    equals: (left, right) =>
      left === right || (left !== undefined && right !== undefined && sameFields(left, right)),
  })
  const [dismissedAt, setDismissedAt] = createSignal<string | undefined>()
  onSettled(() => {
    if (!service) return
    const refresh = async () => {
      try {
        setLatest(await service.read())
      } catch {
        // The last report stays until the next read answers.
      }
    }
    void refresh()
    return visibleInterval(() => void refresh(), SPEND_POLL_MS)
  })
  return {
    notice: () => {
      const notice = latest()
      return notice && notice.at !== dismissedAt() ? notice : undefined
    },
    dismiss: () => setDismissedAt(latest()?.at),
  }
}
