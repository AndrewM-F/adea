// The approvals waiting on this machine (any request kind), read from and answered through the desktop
// shell (apps/desktop/shell/src/pi-device/relay-approval-queue.ts), and the changes a machine that
// manages the workspace makes to who manages it. Only the desktop app has them.
import type {
  RelayApprovalRequest,
  RelayApprovalService,
  RelayManagerChoice,
  RelayPendingEnrollment,
  RelayRecoveryKeyCreation,
  RelayRecoveryKeyStatus,
  RelayThisDevice,
  SelfRelaySessionService,
  SpendAlertNotice,
  SpendAlertService,
} from '@adea-ai/workspace-ui/platform'
import { invoke } from './desktop-bridge'

export const desktopRelayApprovals: RelayApprovalService = Object.freeze({
  list: () => invoke<readonly RelayApprovalRequest[]>('relay_approvals_list'),
  pendingEnrollment: (workspaceId: string) =>
    invoke<RelayPendingEnrollment | null>('relay_device_pending_enrollment', { workspaceId }),
  thisDevice: (workspaceId: string) =>
    invoke<RelayThisDevice | null>('relay_this_device', { workspaceId }),
  retryEnrollment: (workspaceId: string) =>
    invoke<boolean>('relay_device_retry_enrollment', { workspaceId }),
  answer: async (requestId: string, approve: boolean) => {
    await invoke('relay_approval_answer', { requestId, approved: approve })
  },
  setDeviceManager: (workspaceId: string, deviceId: string, manage: boolean) =>
    invoke<string>('relay_device_set_manager', { workspaceId, deviceId, manage }),
  revokeDevice: (workspaceId: string, deviceId: string) =>
    invoke<string>('relay_device_revoke', { workspaceId, deviceId }),
  managerChoice: (workspaceId: string) =>
    invoke<RelayManagerChoice | null>('relay_manager_choice', { workspaceId }),
  chooseManagers: (workspaceId: string, deviceIds: readonly string[]) =>
    invoke<string>('relay_choose_managers', { workspaceId, deviceIds }),
  recoveryKeyStatus: (workspaceId: string) =>
    invoke<RelayRecoveryKeyStatus | null>('relay_recovery_key_status', { workspaceId }),
  createRecoveryKey: (workspaceId: string) =>
    invoke<RelayRecoveryKeyCreation>('relay_recovery_key_create', { workspaceId }),
  useRecoveryKey: (workspaceId: string, code: string) =>
    invoke<string>('relay_recovery_key_use', { workspaceId, code }),
})

// The window's own relay session, approved by this machine when it manages the workspace, without a second screen
// (apps/desktop/shell/src/pi-device/self-relay-sessions.ts).
export const desktopSelfRelaySession: SelfRelaySessionService = Object.freeze({
  register: (sessionFingerprint: string) =>
    invoke<{ primaryFingerprint: string | null }>('relay_self_session', { sessionFingerprint }),
})

// The latest time this machine's Pi host reported its spend reaching the alert line.
export const desktopSpendAlert: SpendAlertService = Object.freeze({
  read: async () => (await invoke<SpendAlertNotice | null>('pi_spend_alert')) ?? undefined,
})
