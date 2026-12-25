// Workspace entry for both lanes. The desktop runtime renders the same
// navigation component from the shell session bootstrap; the browser renders
// it from the cookie bootstrap. See
// https://adea.dev/docs/decisions/adea/adr-038-browser-lanes-and-desktop-shell/.
import { createApiClient } from '@adea-ai/api-client'
import { keptData, useWorkspaceBootstrapQuery } from '@adea-ai/data'
import { useWorkspaceState } from '@adea-ai/state'
import type { WorkspacePlatformServices } from '@adea-ai/workspace-ui/platform'
import { createBrowserSettingsProvider } from '@adea-ai/workspace-ui/preferences'
import {
  signOutAccountStorage,
  watchAccountLeavesElsewhere,
} from '@adea-ai/workspace-ui/account-storage'
import { notifyError } from '@adea-ai/app-ui/lib/notify'
import { createWebVoiceClient } from '@adea-ai/app-framework/voice'
import { clearOctyAccount } from '../lib/clear-octy-account'
import { isDesktopRuntime } from '../lib/desktop-bridge'
import { migrateLegacyDictationPreferences } from '../lib/app-voice'
import { createMemo, onCleanup, onSettled } from 'solid-js'
import lazyComponent from './lazy-component'
import { WorkspaceEntryLoading } from './workspace-entry-loading'
import { createDeferredPluginsProvider, WorkspaceNavigation } from './workspace-navigation'
import type { WorkspaceShellProps } from '@adea-ai/apps/services'
import { version as appVersion } from '../../package.json'

// Both lanes remain available in local development. The production web build
// excludes the native bootstrap; the packaged desktop build retains it.
declare const __ADEA_DESKTOP_COMPONENTS__: boolean
const desktopComponents =
  typeof __ADEA_DESKTOP_COMPONENTS__ !== 'undefined' && __ADEA_DESKTOP_COMPONENTS__

// Set only in the packaged desktop client. The shell puts its bridge in every page it serves, so the
// browser entry below never renders there: its speech engine stays out of the desktop's startup.
declare const __ADEA_DESKTOP_CLOUD_ORIGIN__: string
const browserVoice =
  typeof __ADEA_DESKTOP_CLOUD_ORIGIN__ === 'undefined' || __ADEA_DESKTOP_CLOUD_ORIGIN__ === ''

// Created once at module scope: a `lazy()` built in the component body has no
// local Suspense, so the route's boundary (with no pending component) blanked
// the window until the chunk arrived. This loader keeps the placeholder up and
// shares one import with the warm request in workspace-entry.tsx.
const DesktopWorkspaceEntry = desktopComponents
  ? lazyComponent(
      () => import('./desktop-workspace-entry').then((module) => module.DesktopWorkspaceEntry),
      { loading: () => <WorkspaceEntryLoading />, essential: true }
    )
  : undefined

const requestedScene = () =>
  typeof window === 'undefined'
    ? undefined
    : (new URLSearchParams(window.location.search).get('scene') ?? undefined)

export function WorkspaceNavigationEntry(props: {
  virtual: boolean
  virtualProps: WorkspaceShellProps
  characterDesigner?: boolean
  roomDesigner?: boolean
}) {
  if (DesktopWorkspaceEntry && isDesktopRuntime()) {
    return (
      <DesktopWorkspaceEntry
        characterDesigner={props.characterDesigner ?? false}
        roomDesigner={props.roomDesigner ?? false}
        virtual={props.virtual}
        virtualProps={props.virtualProps}
      />
    )
  }
  return (
    <WebNavigationEntry
      characterDesigner={props.characterDesigner ?? false}
      roomDesigner={props.roomDesigner ?? false}
      virtual={props.virtual}
      virtualProps={props.virtualProps}
    />
  )
}

function WebNavigationEntry(props: {
  virtual: boolean
  virtualProps: WorkspaceShellProps
  characterDesigner?: boolean
  roomDesigner?: boolean
}) {
  const client = createApiClient()
  const bootstrap = useWorkspaceBootstrapQuery(client)
  const selectedWorkspaceId = useWorkspaceState((state) => state.selectedWorkspaceId)
  const bootstrapData = () => keptData(bootstrap)
  const activeWorkspace = () =>
    bootstrapData()?.workspaces.find(({ id }) => id === selectedWorkspaceId()) ??
    bootstrapData()?.workspaces.find(({ scene }) => scene === requestedScene()) ??
    bootstrapData()?.activeWorkspace
  const principal = () => bootstrapData()?.principal
  // Undefined only until the first bootstrap settles. A later refetch or cache
  // clear (an archive, an invalidation) must not make the identity unknown
  // again: that would unmount the whole workspace under an open dialog.
  const accountPrincipalId = createMemo<string | null | undefined>((previous) => {
    const current = principal()
    return current ? (current.userId ?? null) : previous
  })
  const accountAuthenticated = () => Boolean(principal() && !principal()!.temporary)
  const accountLabel = () =>
    accountAuthenticated() ? (principal()?.displayName ?? 'Account') : 'Not signed in'
  // Signed out in another tab: this one opens again as whoever is signed in now, or nobody.
  onSettled(() =>
    watchAccountLeavesElsewhere(
      () => (accountAuthenticated() ? principal()?.userId : undefined),
      () => window.location.assign('/')
    )
  )
  // Dictation and read aloud in the browser: on-device recognition and the platform's voices.
  const settings = createBrowserSettingsProvider()
  const voice = browserVoice ? createWebVoiceClient() : undefined
  if (voice) {
    onSettled(() => void migrateLegacyDictationPreferences(voice, settings))
    onCleanup(() => voice.dispose())
  }
  // The plugins provider reads these lazily, so accessors deliver the current
  // ids directly — no mutable variables synchronized through an effect.
  const services: WorkspacePlatformServices = {
    account: {
      onSignIn: () => window.location.assign('/auth/sign-in?returnTo=%2F'),
      onSignOut: async () => {
        try {
          const { createAuthClientAdapter } = await import('@adea-ai/auth/client')
          await createAuthClientAdapter().signOut()
        } catch {
          // The sign-in is the server's to end: until it does, this browser is still signed in.
          notifyError("Couldn't sign out", {
            key: 'sign-out',
            description: 'Check your connection and try again.',
          })
          return
        }
        await clearOctyAccount()
        signOutAccountStorage()
        window.location.assign('/')
      },
    },
    app: { name: 'ADEA', platform: 'web', version: appVersion },
    plugins: createDeferredPluginsProvider({
      client,
      getWorkspaceId: () => activeWorkspace()?.id,
      getUserId: () => principal()?.userId,
      requestedHarness: 'codex',
    }),
    settings,
    voice,
  }

  return (
    <WorkspaceNavigation
      account={{
        authenticated: accountAuthenticated(),
        busy: services.account?.busy ?? false,
        deleteAccountHref: '/auth/delete-account',
        label: accountLabel(),
        onSignIn: () => services.account?.onSignIn(),
        onSignOut: () => services.account?.onSignOut(),
      }}
      accountPrincipalId={accountPrincipalId}
      initialBootstrap={bootstrapData}
      bootstrapFailed={() => bootstrap.isError && !bootstrapData()}
      retryBootstrap={() => void bootstrap.refetch()}
      activeWorkspace={activeWorkspace() ?? undefined}
      client={client}
      platform="web"
      characterDesigner={props.characterDesigner ?? false}
      roomDesigner={props.roomDesigner ?? false}
      services={services}
      virtual={props.virtual}
      virtualProps={props.virtualProps}
      workspaces={bootstrapData()?.workspaces ?? []}
    />
  )
}
