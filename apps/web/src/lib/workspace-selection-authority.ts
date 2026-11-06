import { workspaceStore } from '@adea-ai/state'

export type WorkspaceSelectionAuthority = Readonly<{
  audienceEpoch: number
  principalId: string | null | undefined
  workspaceId: string | undefined
}>

type WorkspaceSelectionAuthoritySources = Readonly<{
  audienceEpoch(): number
  principalId(): string | null | undefined
  workspaceId(): string | undefined
}>

/** Captures navigation identity and fences callbacks after workspace retirement. */
export function createWorkspaceSelectionAuthorityGuard(
  sources: WorkspaceSelectionAuthoritySources
) {
  let disposed = false
  const capture = (): WorkspaceSelectionAuthority => ({
    audienceEpoch: sources.audienceEpoch(),
    principalId: sources.principalId(),
    workspaceId: sources.workspaceId(),
  })

  return {
    capture,
    isCurrent(authority: WorkspaceSelectionAuthority) {
      if (disposed) return false
      const selectedWorkspaceId = workspaceStore.getState().selectedWorkspaceId
      if (selectedWorkspaceId !== null && selectedWorkspaceId !== authority.workspaceId)
        return false
      const current = capture()
      return (
        current.audienceEpoch === authority.audienceEpoch &&
        current.principalId === authority.principalId &&
        current.workspaceId === authority.workspaceId
      )
    },
    dispose() {
      disposed = true
    },
  }
}
