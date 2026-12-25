import { settledData, useWorkspaceMembersQuery } from '@adea-ai/data'

type MembersClient = Parameters<typeof useWorkspaceMembersQuery>[0]

/**
 * Whether the viewer owns the shown workspace, so decides the approvals Octy waits on. The members
 * are read whatever is on screen: Home, the notifications and the conversations all ask, and with
 * the read tied to the Tasks panel an owner who had it closed was shown no approval (adea#448).
 */
export function useViewerOwnsWorkspace(
  input: Readonly<{
    client: MembersClient
    workspaceId: () => string | undefined
    userId: () => string | null | undefined
    /** This machine serves the workspace itself, so its person is the owner. */
    servedHere?: () => boolean
  }>
): (() => boolean) & {
  /** The members were never read and the last try failed: the viewer may be the owner. */
  unread: () => boolean
} {
  const servedHere = () => input.servedHere?.() === true
  const members = useWorkspaceMembersQuery(input.client, () =>
    servedHere() ? undefined : input.workspaceId()
  )
  const owns = () => {
    if (servedHere()) return true
    const userId = input.userId()
    return (
      !!userId &&
      // A pending or failed read never suspends the shell around it: it only is not the owner yet.
      settledData(members)?.members?.some(
        (member) => member.userId === userId && member.role === 'owner'
      ) === true
    )
  }
  return Object.assign(owns, {
    unread: () =>
      !servedHere() && !!input.userId() && members.isError && settledData(members) === undefined,
  })
}
