import { workspaceStore } from '@adea-ai/state'

export type WorkspaceSelectionAuthority = Readonly<{
  epoch: number
  workspaceId: string | undefined
}>

function currentEpoch(workspaceId: string | undefined): number {
  return workspaceId ? (workspaceStore.getState().conversationAudienceEpochs[workspaceId] ?? 0) : 0
}

/** Capture an authority token for a selection callback that may cross an await. */
export function captureWorkspaceSelectionAuthority(
  workspaceId: string | undefined
): WorkspaceSelectionAuthority {
  return { epoch: currentEpoch(workspaceId), workspaceId }
}

/** Read the global epoch directly so a disposed view still sees principal retirement. */
export function isWorkspaceSelectionAuthorityCurrent(
  authority: WorkspaceSelectionAuthority,
  workspaceId: string | undefined
): boolean {
  return authority.workspaceId === workspaceId && authority.epoch === currentEpoch(workspaceId)
}

/** Writes the selected project and channel (from effect applies and handlers). */
export function setStoreSelection(projectId: string | null, channelId: string | null): void {
  const store = workspaceStore.getState()
  store.setSelectedProjectId(projectId)
  store.setSelectedChannelId(channelId)
}
