// The main machine's waiting approvals (any request kind), read from and answered through the desktop shell
// (apps/desktop/shell/src/pi-device/relay-approval-queue.ts). Only the desktop app has them.
import type { RelayApprovalRequest, RelayApprovalService } from '@adea-ai/workspace-ui'
import { invoke } from './desktop-bridge'

export const desktopRelayApprovals: RelayApprovalService = Object.freeze({
  list: () => invoke<readonly RelayApprovalRequest[]>('relay_approvals_list'),
  answer: async (requestId: string, approve: boolean) => {
    await invoke('relay_approval_answer', { requestId, approved: approve })
  },
})
