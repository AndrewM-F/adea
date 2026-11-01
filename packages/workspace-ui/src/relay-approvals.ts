import { createSignal, onCleanup, onMount, type Accessor } from 'solid-js'

import type {
  RelayApprovalRequest,
  RelayApprovalService,
  SpendAlertNotice,
  SpendAlertService,
} from './platform'

/** How often the open workspace asks the main machine for waiting requests. */
const POLL_MS = 2_000

/**
 * The main machine's waiting session requests, for the agent view to show and answer. Without a
 * service (any surface but the desktop main machine) there are never any.
 */
export function useRelayApprovals(service: RelayApprovalService | undefined): Readonly<{
  approvals: Accessor<readonly RelayApprovalRequest[]>
  approve(requestId: string): Promise<void>
  deny(requestId: string): Promise<void>
}> {
  const [approvals, setApprovals] = createSignal<readonly RelayApprovalRequest[]>([])
  async function refresh() {
    if (!service) return
    try {
      setApprovals(await service.list())
    } catch {
      setApprovals([])
    }
  }
  async function answer(requestId: string, approve: boolean) {
    if (!service) return
    // The request leaves the list at once, so a second press cannot answer it twice.
    setApprovals((current) => current.filter((request) => request.requestId !== requestId))
    try {
      await service.answer(requestId, approve)
    } finally {
      await refresh()
    }
  }
  onMount(() => {
    if (!service) return
    void refresh()
    const timer = setInterval(() => void refresh(), POLL_MS)
    onCleanup(() => clearInterval(timer))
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
  const [latest, setLatest] = createSignal<SpendAlertNotice | undefined>()
  const [dismissedAt, setDismissedAt] = createSignal<string | undefined>()
  onMount(() => {
    if (!service) return
    const refresh = async () => {
      try {
        setLatest(await service.read())
      } catch {
        // The last report stays until the next read answers.
      }
    }
    void refresh()
    const timer = setInterval(() => void refresh(), SPEND_POLL_MS)
    onCleanup(() => clearInterval(timer))
  })
  return {
    notice: () => {
      const notice = latest()
      return notice && notice.at !== dismissedAt() ? notice : undefined
    },
    dismiss: () => setDismissedAt(latest()?.at),
  }
}
