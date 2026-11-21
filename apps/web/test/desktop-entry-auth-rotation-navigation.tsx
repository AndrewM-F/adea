import { createEffect, onCleanup, onSettled } from 'solid-js'
import { workspaceStore } from '@adea-ai/state'
import type { WorkspaceSummary } from '@adea-ai/types'
import type { WorkspacePlatformServices } from '@adea-ai/workspace-ui/platform'
import { Button } from '@adea-ai/ui/components/ui/button'
import { NativeSessionInventoryDiagnostic } from '../../../packages/workspace-ui/src/native-session-inventory-diagnostic'
import { createWorkspaceSelectionAuthorityGuard } from '../src/lib/workspace-selection-authority'
import { openThreadSessionWithFallback } from '../src/lib/workspace-thread-session'
import {
  observeProvider,
  recordWorkspaceViewMount,
  recordWorkspaceViewRetire,
  rotationWorkspaceB,
} from './desktop-entry-auth-rotation-state'

// Replace only the unrelated navigation tree. Providers are constructed by the
// real DesktopWorkspace component and read through reactive props on every use.
export function WorkspaceNavigation(props: {
  account: { authenticated: boolean; onSignOut(): void }
  activeWorkspace: WorkspaceSummary
  workspaces: readonly WorkspaceSummary[]
  onAuthorizeWorkspace(workspaceId: string): Promise<void>
  accountPrincipalId?(): string | null | undefined
  services: WorkspacePlatformServices
  openAgentSession(runtimeSessionId: string): Promise<boolean>
  remoteDevActive(): boolean
}) {
  const selectionAuthority = createWorkspaceSelectionAuthorityGuard({
    audienceEpoch: () =>
      workspaceStore.getState().conversationAudienceEpochs[props.activeWorkspace.id] ?? 0,
    principalId: () => props.accountPrincipalId?.(),
    workspaceId: () => props.activeWorkspace.id,
  })
  // The view records what it mounted as. Its cleanup runs after the Entry's <Show> has let go of
  // the workspace, so reading the props there would read a value that no longer exists.
  const mountedAs = { authenticated: false, workspaceId: '' }
  onSettled(() => {
    mountedAs.authenticated = props.account.authenticated
    mountedAs.workspaceId = props.activeWorkspace.id
    recordWorkspaceViewMount(mountedAs.authenticated, mountedAs.workspaceId)
  })
  onCleanup(() => {
    selectionAuthority.dispose()
    recordWorkspaceViewRetire(mountedAs.authenticated, mountedAs.workspaceId)
  })
  // Solid 2 effects take a tracked compute and an untracked apply.
  createEffect(() => props.services.nativeSessionInventoryDiagnostics, observeProvider)
  const openThreadSession = (runtimeSessionId: string) =>
    openThreadSessionWithFallback({
      authority: selectionAuthority.capture(),
      isCurrentAuthority: selectionAuthority.isCurrent,
      runtimeSessionId,
      openAgentSession: (sessionId) =>
        props.openAgentSession(sessionId).then((handled) => {
          window.desktopEntryAuthRotation.recordAgentSessionOpenResult(handled)
          window.desktopEntryAuthRotation.recordAgentSessionRemoteDevActive(props.remoteDevActive())
          return handled
        }),
      openDevSession: () => window.desktopEntryAuthRotation.recordAgentSessionDevFallback(),
    })
  return (
    <>
      {props.account.authenticated &&
      new URLSearchParams(window.location.search).get('flow') === 'guest-claim' ? (
        <Button type="button" onClick={() => props.account.onSignOut()}>
          Sign out to guest
        </Button>
      ) : null}
      {!props.account.authenticated &&
      new URLSearchParams(window.location.search).get('flow') === 'guest-claim' ? (
        <Button type="button" onClick={() => void openThreadSession('held-agent-session')}>
          Queue guest agent-session read
        </Button>
      ) : null}
      {new URLSearchParams(window.location.search).get('flow') === 'workspace-switch' &&
      props.activeWorkspace.id !== rotationWorkspaceB.id ? (
        <>
          <Button type="button" onClick={() => void openThreadSession('held-agent-session')}>
            Open held A session
          </Button>
          <Button
            type="button"
            onClick={async () => {
              await props.onAuthorizeWorkspace(rotationWorkspaceB.id)
              workspaceStore.getState().switchWorkspace(rotationWorkspaceB.id)
            }}
          >
            Switch to workspace B
          </Button>
        </>
      ) : null}
      <NativeSessionInventoryDiagnostic
        diagnostics={props.services.nativeSessionInventoryDiagnostics}
        workspaceId={props.activeWorkspace.id}
      />
    </>
  )
}

export function createDeferredPluginsProvider() {
  return Object.freeze({})
}
