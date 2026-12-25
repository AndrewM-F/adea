import type { RemoteApprovals } from '../../lib/remote-approvals'

/**
 * Home's mark after an approval was answered in a conversation: what still waits is read again, and
 * the mark goes with the last of it. Home and Approvals settle it themselves while they are open.
 */
export function createHomeMark(
  load: () => Promise<Pick<RemoteApprovals, 'approvals' | 'unread'>>,
  mark: (on: boolean) => void
): (approvalId: string) => void {
  // Its machine may still list one that was just answered.
  const answered = new Set<string>()
  let reads = 0
  return (approvalId) => {
    answered.add(approvalId)
    const read = ++reads
    void load().then(
      ({ approvals, unread }) => {
        if (read !== reads) return
        const waiting = approvals.some((approval) => !answered.has(approval.approvalId))
        // A machine that could not be read may still wait: the mark stays as it is.
        if (waiting || !unread) mark(waiting)
      },
      () => undefined
    )
  }
}
