// The main machine's waiting approvals (any request kind), read from and answered through the desktop shell
// (apps/desktop/shell/src/pi-device/relay-approval-queue.ts). Only the desktop app has them.
import type {
  RelayApprovalRequest,
  RelayApprovalService,
  RelayPendingEnrollment,
  SelfRelaySessionService,
  SpendAlertNotice,
  SpendAlertService,
} from '@adea-ai/workspace-ui/platform'
import { invoke } from './desktop-bridge'

export const desktopRelayApprovals: RelayApprovalService = Object.freeze({
  list: () => invoke<readonly RelayApprovalRequest[]>('relay_approvals_list'),
  pendingEnrollment: (workspaceId: string) =>
    invoke<RelayPendingEnrollment | null>('relay_device_pending_enrollment', { workspaceId }),
  retryEnrollment: (workspaceId: string) =>
    invoke<boolean>('relay_device_retry_enrollment', { workspaceId }),
  answer: async (requestId: string, approve: boolean) => {
    await invoke('relay_approval_answer', { requestId, approved: approve })
  },
})

// The window's own relay session, approved by this main machine without a second screen
// (apps/desktop/shell/src/pi-device/self-relay-sessions.ts).
export const desktopSelfRelaySession: SelfRelaySessionService = Object.freeze({
  register: (sessionFingerprint: string) =>
    invoke<{ primaryFingerprint: string | null }>('relay_self_session', { sessionFingerprint }),
})

// The latest time this machine's Pi host reported its spend reaching the alert line.
export const desktopSpendAlert: SpendAlertService = Object.freeze({
  read: async () => (await invoke<SpendAlertNotice | null>('pi_spend_alert')) ?? undefined,
})
