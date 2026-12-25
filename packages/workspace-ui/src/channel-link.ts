/**
 * Whether a link names a conversation nobody can open any more: it was deleted, archived, or is
 * not this person's. A read that failed for another reason says nothing, so the link waits.
 */
export function channelLinkGone(
  read: Readonly<{ error?: unknown; lifecycleState?: 'active' | 'archived' }>
): boolean {
  const status = (read.error as { status?: unknown } | null | undefined)?.status
  return status === 404 || status === 403 || read.lifecycleState === 'archived'
}
