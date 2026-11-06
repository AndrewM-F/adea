import type { WorkspaceSelectionAuthority } from './workspace-selection-authority'

type OpenThreadSessionOptions = Readonly<{
  authority: WorkspaceSelectionAuthority
  isCurrentAuthority(authority: WorkspaceSelectionAuthority): boolean
  runtimeSessionId: string
  openAgentSession?: (runtimeSessionId: string) => Promise<boolean>
  openDevSession(target: { runtimeSessionId: string; projectId?: string }): void
}>

/** Opens a host session when available, falling back to Dev only for the current workspace. */
export function openThreadSessionWithFallback(options: OpenThreadSessionOptions): Promise<void> {
  if (!options.isCurrentAuthority(options.authority)) return Promise.resolve()

  const openDevFallback = () => {
    if (!options.isCurrentAuthority(options.authority)) return
    options.openDevSession({ runtimeSessionId: options.runtimeSessionId })
  }

  const openAgentSession = options.openAgentSession
  if (!openAgentSession) {
    openDevFallback()
    return Promise.resolve()
  }

  return (async () => {
    try {
      const handled = await openAgentSession(options.runtimeSessionId)
      if (!handled) openDevFallback()
    } catch {
      openDevFallback()
    }
  })()
}
