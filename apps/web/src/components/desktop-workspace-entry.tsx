// Desktop runtime entry for the single workspace UI. The shell injects
// `window.__adeaDesktop` before this client boots, so this entry owns only the
// shell session bootstrap (guest credential, PKCE sign-in) and the start
// surface; the workspace itself renders through the shared
// `WorkspaceNavigation`.
import {
  createEffect,
  createMemo,
  createSignal,
  flush,
  Loading,
  onCleanup,
  onSettled,
  Show,
} from 'solid-js'
import type { JSX } from '@solidjs/web'
import { createAsyncResource } from '@adea-ai/state/async-resource'
import { visibleInterval } from '@adea-ai/state/visible-interval'
import type { AgentHqApiClient, ApiWorkspaceDeleteResponse } from '@adea-ai/api-client'
import type { DesktopSession, DesktopSessionState } from '@adea-ai/auth/desktop'
import { useWorkspaceState, workspaceStore } from '@adea-ai/state'
import { browserStorage } from '@adea-ai/state/persisted-storage'
import type {
  WorkspacePlatformServices,
  UpdateChannelSetting,
} from '@adea-ai/workspace-ui/platform'
import { notifyWarning } from '@adea-ai/app-ui/lib/notify'
import { noteUpdatePhase } from '@adea-ai/workspace-ui/update-pending'
import { devPullStatus } from '../lib/dev-pull'
import { createHomeBackupService } from '../lib/home-backup'
import { showChatConversation } from '../lib/dev-chat-open'
import type { StartSurfaceSettingsProps } from '@adea-ai/workspace-ui/start-surface-settings'
import type { WorkspaceSummary } from '@adea-ai/types'
import type { RoamHostAction, RoamHostStatus } from '@adea-ai/types/roam'
import {
  currentDesktopWindow,
  invoke,
  listen,
  listenFileChooserBusy,
  openExternalUrl,
  pickDesktopFolder,
} from '../lib/desktop-bridge'
import {
  createDesktopAccountDeletion,
  DESKTOP_ACCOUNT_SIGNED_OUT_NOTICE,
} from '../lib/desktop-account-deletion'
import {
  createDesktopDevRuntimeService,
  createDesktopNativeSessionInventoryDiagnosticService,
} from '../lib/desktop-dev-runtime'
import { desktopServiceClisService } from '../lib/desktop-service-clis'
import { createDesktopUsageLimitsService } from '../lib/desktop-usage-limits'
import { desktopProviderProfilesService } from '../lib/desktop-provider-profiles'
import { desktopAutomationsService } from '../lib/desktop-automations'
import { sharedBackgroundWork } from '../lib/shared-background-work'
import { desktopStandingRulesService } from '../lib/desktop-standing-rules'
import { createDesktopWorkspaceConnectionsService } from '../lib/desktop-workspace-connections'
import {
  createDesktopDevScopeSelector,
  devScopeCredential,
  type DesktopDevScopeSelector,
} from '../lib/desktop-dev-scope'
import { settleCarriedProjects } from '../lib/desktop-carry-over'
import { localContentAuthority } from '../lib/desktop-local-content'
import { createDesktopThisMachineModels, routeDesktopWorkspace } from '../lib/desktop-local-agent'
import { createDesktopAppPackages } from '../lib/desktop-app-packages'
import { desktopCortanaAddOn } from '../lib/desktop-cortana-add-on'
import { useDesktopCortanaMemoryProposals } from '../lib/desktop-cortana-memory-proposals'
import { desktopMemoryService } from '../lib/desktop-memory'
import { showDamagedSettings, showKeptChats, showSpendCapStandIn } from '../lib/desktop-kept-chats'
import {
  desktopRelayApprovals,
  desktopSelfRelaySession,
  desktopSpendAlert,
} from '../lib/desktop-relay-approvals'
import { desktopDefaultEditorService } from '../lib/desktop-default-editor'
import { desktopDefaultTerminalService } from '../lib/desktop-default-terminal'
import { createDesktopVoice } from '../lib/desktop-voice'
import { createVoiceDictation } from '@adea-ai/workspace-ui/voice-dictation'
import { migrateLegacyDictationPreferences } from '../lib/app-voice'
import { followOtherWindowSettings } from '../lib/other-window-settings'
import {
  desktopAppIconService,
  desktopCompletionSoundService,
  desktopLoginItemService,
  desktopWindowCaptureService,
  desktopNotificationPermissionService,
  desktopCapabilityProvider,
  desktopDeviceSyncService,
  desktopSettingsProvider,
  registerDesktopWindowOpacity,
} from '../lib/desktop-platform-services'

// Appearance › Window Opacity fades the whole native window; this module is desktop-only, so
// registering here never offers the row on the web lane.
registerDesktopWindowOpacity()
import { desktopNoticeOpens } from '../lib/desktop-notice-opens'
import { desktopRuntime } from '../lib/desktop-runtime'
import { createDesktopSignInWait, desktopSignInRefusalMessage } from '../lib/desktop-sign-in-wait'
import { desktopSignInFailure, desktopSignInFailureNote } from '../lib/desktop-sign-in-failure'
import { desktopSessionEndedMessage } from '../lib/desktop-session-ended'
import {
  DESKTOP_SIGN_IN_LINK_MESSAGE,
  desktopSignInStartFailureMessage,
  startDesktopBrowserSignIn,
} from '../lib/desktop-sign-in-start'
import { DESKTOP_SIGN_IN_LINK_TITLE, DesktopSignInLinkNotice } from './desktop-sign-in-link-notice'
import { Toaster, toast, type ToastOptions } from '@adea-ai/ui/components/ui/toast'
import { AppearanceWindowSync } from './appearance-window-sync'
import { SystemThemeSync } from './system-theme-sync'
import { desktopMacPermissionsService } from '../lib/desktop-permissions'
import {
  bootstrapDesktopWorkspace,
  openDesktopWorkspaceForStartup,
  prepareDeviceLocalWorkspace,
  desktopWorkspaceFailureMessage,
  createWorkspaceRequestGuard,
  createStartupRestoreHandoff,
  openRestoredWithRetry,
  openSignedInWorkspace,
  flushWorkspaceTakedown,
  showDesktopWorkspace,
  waitForReconnect,
  watchStartupWorkspaceActivity,
  transitionDesktopWorkspaceIdentity,
  withListedWorkspaces,
  loadTemporaryWorkspaceCredential,
  type DesktopWorkspaceBootstrap,
} from '../lib/desktop-workspace-session'
import { deviceLocalIdentity } from '@adea-ai/workspace-ui/device-local-workspace'
import { createOnce } from '@adea-ai/workspace-ui/kept-request-keys'
import { signOutAccountStorage } from '@adea-ai/workspace-ui/account-storage'
import { createDeferredPluginsProvider, WorkspaceNavigation } from './workspace-navigation'
import type { DevSessionChatHost } from './dev-session-chat'
import type { AgentSessionSelection } from './agent-session-dev-view'
import type { RemoteChildSelection } from './remote-child-dev-view'
import { createAnswerFocus } from '../lib/pending-focus'
import { agentSessionScope, linkedAgentSessionId } from '../lib/agent-session-read'
import type { DesktopChatModelHost } from '../lib/desktop-chat-host'
import { createSharedDevUtilityOwner } from '@adea-ai/dev-view/utility-owner'
import { setSessionSurface } from '@adea-ai/dev-view/session-surface'
import type { WorkspaceShellProps } from '@adea-ai/apps/services'
import lazyComponent from './lazy-component'
import { DesktopWindowCapture } from './desktop-window-capture'
import { WorkspaceEntryLoading } from './workspace-entry-loading'
import {
  afterWorkspaceReady,
  reportStartupWhenReady,
  startupMark,
  whenWorkspaceReady,
} from '../lib/startup-marks'
import { onStartupShift, shiftHeldAtStart } from '../lib/startup-shift'
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@adea-ai/ui/components/ui/alert-dialog'
import { Button } from '@adea-ai/ui/components/ui/button'
import { LoadingBar } from '@adea-ai/ui/components/ui/progress'
import { Heading } from '@adea-ai/ui/components/ui/typography'
import {
  desktopWorkspaceDeletion,
  retryPendingWorkspaceCloudCleanup,
  type PendingWorkspaceCleanup,
} from '../lib/desktop-workspace-deletion'
import { registerBuiltInApps } from '@adea-ai/apps/registry'

// Defined only by the desktop build (vite.desktop.config.ts); absent from the web build.
declare const __ADEA_DEVELOPER_APP__: boolean | undefined
/** Adea (Dev): the shell runs from the main worktree with the UI on the Vite dev server. */
const developerApp = typeof __ADEA_DEVELOPER_APP__ !== 'undefined' && __ADEA_DEVELOPER_APP__
/** How often Adea (Dev) looks for new commits on origin/main for the updates badge. */
const DEV_MAIN_CHECK_MS = 10 * 60_000
// One reader of this computer's models for the window: `services()` is rebuilt on every read.
const desktopThisMachineModels = createDesktopThisMachineModels()
/** Adea (Dev)'s updates badge: on while origin/main has commits the checkout lacks. */
const checkMainForUpdates = () =>
  void devPullStatus()
    .then((pull) => noteUpdatePhase((pull.behind ?? 0) > 0 ? 'available' : undefined))
    .catch(() => undefined)

// The start surface's Settings lists the apps' pages, which can open before the shell has loaded.
registerBuiltInApps()

// The Dev chat kit and the session views render only inside Dev's slots, so
// they load on first use instead of on every desktop launch.
const DevSessionChat = lazyComponent(() =>
  import('./dev-session-chat').then((module) => module.DevSessionChat)
)
const DevFirstRun = lazyComponent(() =>
  import('./dev-session-chat').then((module) => module.DevFirstRun)
)
const DevOnboardingEntry = lazyComponent(() =>
  import('./dev-onboarding-entry').then((module) => module.DevOnboardingEntry)
)
const AgentSessionDevView = lazyComponent(
  () => import('./agent-session-dev-view').then((module) => module.AgentSessionDevView),
  { dismiss: (props) => props.onClose() }
)
const RemoteChildDevView = lazyComponent(
  () => import('./remote-child-dev-view').then((module) => module.RemoteChildDevView),
  { dismiss: (props) => props.onClose() }
)

// Follows the person's Pi Roam preferences; loaded only where this device serves a Roam.
const RoamPreferenceSync = lazyComponent(
  () => import('./roam-preference-sync').then((module) => module.RoamPreferenceSync),
  { quiet: true }
)

// Not Solid `lazy()`: nothing above it has a Suspense boundary, so suspending
// here blanked the window while the chunk loaded.
const WorkspaceEmpty = lazyComponent(
  () => import('./workspace-empty').then((module) => module.WorkspaceEmpty),
  { loading: () => <WorkspaceEntryLoading /> }
)
const prefetchDevSessionChat = () => void DevSessionChat.preload()
// Settings from the start surface: loaded when the person first opens it, never with the entry.
const StartSurfaceSettings = lazyComponent(
  () =>
    import('@adea-ai/workspace-ui/start-surface-settings').then(
      (module) => module.StartSurfaceSettings
    ),
  { dismiss: (props) => props.onClose() }
)

startupMark('entry-loaded')

type AppStatus =
  | 'authenticated'
  | 'failed'
  | 'guest'
  | 'loading'
  | 'offline'
  | 'opening'
  | 'waiting'

/**
 * What the start surface says: a sentence, or, while something is under way, the name of that work.
 * Work in progress shows as a loading bar named for it, never as loading text.
 */
export type StartMessage = string | Readonly<{ busy: string }>

export function DesktopWorkspaceEntry(props: {
  virtual: boolean
  virtualProps: WorkspaceShellProps
  characterDesigner?: boolean
  roomDesigner?: boolean
}) {
  const runtime = desktopRuntime()
  const [status, setStatus] = createSignal<AppStatus>('loading')
  const [message, setMessage] = createSignal<StartMessage>({ busy: 'Opening your workspace' })
  // The sign-in link to copy when the system browser did not open; cleared when the attempt ends.
  const [signInLink, setSignInLink] = createSignal<string | undefined>()
  // Why the last sign-in did not finish: a toast with Sign in, and Settings › Account, say it even
  // while a workspace is open (the start surface's sentence is hidden then). Each failure is a new
  // object, so a second failure with the same reason shows its toast again.
  const [signInIssue, setSignInIssue] = createSignal<{ message: string } | undefined>()
  const [workspaceState, setWorkspaceState] = createSignal<DesktopWorkspaceBootstrap | null>(null)
  const [session, setSession] = createSignal<DesktopSession | undefined>()
  const liveSession = (held: DesktopSession | undefined) => held && runtime.liveSession(held)
  // The sign-in Adea ended while this window was open. Its workspace stays on screen, with what
  // is typed in it, until the person signs in again.
  const [endedSessionId, setEndedSessionId] = createSignal<string | undefined>()
  const sessionEnded = () => Boolean(session() && session()?.sessionId === endedSessionId())
  const [pendingRestoredSession, setPendingRestoredSession] = createSignal<DesktopSession>()
  const [nativeInventoryAuthorizationContext, setNativeInventoryAuthorizationContext] =
    createSignal<string | undefined>()
  // Lives with the Entry rather than the keyed resource view: a provider retired
  // by a rotation must still see the generation that replaced it.
  const nativeInventoryContext = createMemo(
    (
      previous: { identity: string; admission: string | undefined; generation: number } | undefined
    ) => {
      const identity = JSON.stringify([
        session()?.sessionId ?? null,
        workspaceState() ? (workspaceState()!.userId ?? null) : undefined,
      ])
      const admission = nativeInventoryAuthorizationContext()
      if (previous && previous.identity === identity && previous.admission === admission)
        return previous
      // A retired provider cannot revive if the same identity returns, or a
      // bootstrap replaces its signed binding without changing that identity.
      return { identity, admission, generation: (previous?.generation ?? 0) + 1 }
    }
  )
  const [appVersion, setAppVersion] = createSignal('0.0.0')
  const [updatesOpen, setUpdatesOpen] = createSignal(false)
  const [signOutOpen, setSignOutOpen] = createSignal(false)
  // Set when Settings › Delete account finds the account gone and this app signs out.
  const [accountGoneNotice, setAccountGoneNotice] = createSignal(false)
  // Seed the update-pending badge from the shell's own updater state once per
  // desktop session. `desktop_update_status` answers from the same updater the
  // version dialog drives (no second update-checker). It starts a release
  // check only where the idle check is opted in (shell network-policy.ts), so
  // a default start contacts no release feed.
  onSettled(() => {
    let disposed = false
    let stopInterval: (() => void) | undefined
    const cancelReady = afterWorkspaceReady(() => {
      if (disposed) return
      // Adea (Dev) installs nothing: its update is new commits on origin/main, which Pull latest
      // changes (the version dialog) brings in. The same badge says so, read off the main thread
      // now and every few minutes.
      if (developerApp) {
        checkMainForUpdates()
        stopInterval = visibleInterval(checkMainForUpdates, DEV_MAIN_CHECK_MS)
        return
      }
      void invoke<{ phase: string }>('desktop_update_status')
        .then((snapshot) => {
          if (!disposed) noteUpdatePhase(snapshot.phase)
        })
        .catch(() => {
          if (!disposed) noteUpdatePhase(undefined)
        })
    })
    return () => {
      disposed = true
      cancelReady()
      stopInterval?.()
    }
  })
  const selectedWorkspaceId = useWorkspaceState((state) => state.selectedWorkspaceId)
  let temporaryCredential: string | null = null
  let clientRef: AgentHqApiClient | undefined
  let identityEpoch = 0
  const [pendingCleanup, setPendingCleanup] = createSignal<readonly PendingWorkspaceCleanup[]>([])
  const [cleanupBusy, setCleanupBusy] = createSignal(false)
  const deletion = desktopWorkspaceDeletion({
    credential: () => devScopeCredential(liveSession(session()), temporaryCredential),
    pending: setPendingCleanup,
  })
  async function retryCleanup() {
    const retryEpoch = identityEpoch
    const isCurrentIdentity = () => identityEpoch === retryEpoch
    const client = clientRef
    setCleanupBusy(true)
    try {
      const pending = await deletion.resume(isCurrentIdentity)
      if (!isCurrentIdentity()) return
      await retryPendingWorkspaceCloudCleanup(client, pending, isCurrentIdentity)
      if (!isCurrentIdentity()) return
      await openWorkspace(session())
    } catch {
      if (isCurrentIdentity())
        await deletion.refreshPending(isCurrentIdentity).catch(() => undefined)
    } finally {
      setCleanupBusy(false)
    }
  }
  const workspaceRequestGuard = createWorkspaceRequestGuard()
  let authCallbackObserved = false
  // Counts sign-ins started and callbacks taken, so a start still waiting for the browser to open
  // stops when its own callback, or a newer sign-in, got there first.
  let signInStart = 0
  // A browser sign-in that is refused or never answered ends on its own and re-enables Sign in
  // with the reason (#267).
  const signInWait = createDesktopSignInWait<AppStatus>({
    onAbandon(previous, sentence) {
      setSignInLink(undefined)
      if (status() !== 'waiting' && status() !== 'opening') return
      void runtime.cancelAuthorization().catch(() => undefined)
      setStatus(previous)
      setMessage(sentence)
      setSignInIssue({ message: sentence })
    },
  })
  // Each cloud workspace owns its own Dev partition: the shell selects the
  // device workspace scope only after proving membership with this session's
  // credential (ADR 0011). Dev mounts per workspace and re-reads its scope
  // after the selection settles.
  const devScope = createDesktopDevScopeSelector({
    credential: () => devScopeCredential(liveSession(session()), temporaryCredential),
    onAccountWorkspace: (workspaceId, selected) =>
      settleCarriedProjects({ workspaceId, client: () => runtime.createClient(selected) }),
  })
  // The Home that lives only on this device keeps the look the person gave it on the device.
  const localized = <T extends WorkspaceSummary>(workspaces: readonly T[]): readonly T[] =>
    workspaceState()?.deviceLocal
      ? workspaces.map((item) => deviceLocalIdentity.apply(item) as T)
      : workspaces
  const activeWorkspace = (): WorkspaceSummary | undefined => {
    const state = workspaceState()
    const found = state
      ? (state.workspaces.find(({ id }) => id === selectedWorkspaceId()) ??
        state.workspace ??
        undefined)
      : undefined
    return found && state?.deviceLocal ? deviceLocalIdentity.apply(found) : found
  }
  // The plugins provider reads these lazily, so accessors deliver the current
  // ids directly — no mutable variables synchronized through effects.
  const plugins = createDeferredPluginsProvider({
    client: () => clientRef!,
    getWorkspaceId: () => activeWorkspace()?.id,
    getUserId: () => workspaceState()?.userId,
    requestedHarness: 'codex',
  })

  onSettled(() => {
    void runtime
      .getUserVersion()
      .then((version) => setAppVersion(version))
      .catch(() => undefined)
  })

  const showWorkspace = (next: DesktopWorkspaceBootstrap) =>
    showDesktopWorkspace({
      current: workspaceState(),
      shownWorkspaceId: activeWorkspace()?.id ?? null,
      next,
      takeDown: () => {
        setWorkspaceState(null)
        flushWorkspaceTakedown(flush)
      },
      switchWorkspace: (id) => workspaceStore.getState().switchWorkspace(id),
      show: setWorkspaceState,
    })

  // The shell still held a workspace of an account (or guest) when this window opened.
  let startedOnAccountScope = false

  // The cloud could not be reached: open the shell's device-local Home so every local feature
  // (terminal, projects, source control) works with no account and no network. Absent only when
  // the shell itself cannot answer.
  const openDeviceLocalWorkspace = async (
    activeSession: DesktopSession | undefined,
    storedTemporaryCredential: string | null,
    requestIsCurrent: () => boolean,
    startup = false,
    // Startup keeps the scope the shell already holds. A sign-out does not: that scope is the
    // workspace of the account that just left.
    preserveCurrentScope = startup
  ): Promise<boolean> => {
    startedOnAccountScope = false
    try {
      if (!requestIsCurrent()) return true
      const local = await prepareDeviceLocalWorkspace({
        selector: devScope,
        preserveCurrentScope,
        requestIsCurrent,
        authorizeWorkspace: (workspaceId) => localContentAuthority.authorizeWorkspace(workspaceId),
        storedTemporaryCredential,
        onSelected: (kind) => {
          startedOnAccountScope = startup && kind === 'device'
        },
      })
      if (!requestIsCurrent()) return true
      if (!local) return false
      startupMark('local-scope-ready')
      temporaryCredential = local.temporaryCredential
      showWorkspace(local)
      setNativeInventoryAuthorizationContext(
        JSON.stringify([activeSession?.sessionId ?? null, null])
      )
      setStatus(startup ? 'guest' : 'offline')
      setMessage(startup ? 'Working on this computer.' : 'Working offline on this computer.')
      return true
    } catch {
      return false
    }
  }

  // `keepLocalOnFailure`: a saved sign-in restored behind the local startup workspace. If the
  // cloud workspace cannot open, the local workspace comes back as it was at startup, never as an
  // offline state the person did not ask for.
  // `leaveAccount`: a sign-out. It opens this computer's own Home, not the account's workspace.
  const openWorkspace = async (
    activeSession?: DesktopSession,
    keepLocalOnFailure = false,
    leaveAccount = false
  ) => {
    setPendingRestoredSession(undefined)
    const requestIsCurrent = workspaceRequestGuard.begin()
    // Drop captured output and abort an old read before changing app identity.
    // A replacement is admitted only after this bootstrap's scope selection.
    setNativeInventoryAuthorizationContext(undefined)
    const currentState = workspaceState()
    transitionDesktopWorkspaceIdentity({
      currentSession: session(),
      nextSession: activeSession,
      workspaceIds: [activeWorkspace()?.id, selectedWorkspaceId(), currentState?.workspace?.id],
      invalidateWorkspace: (workspaceId) =>
        workspaceStore.getState().invalidateConversationAudience(workspaceId),
      // Unmount principal-bound views and their query client before the
      // replacement session can be observed by the client factory.
      retireWorkspace: () => {
        identityEpoch += 1
        clientRef = undefined
        setWorkspaceState(null)
        // Dispose the retired principal-bound view before the replacement session
        // is visible to the client factory.
        flushWorkspaceTakedown(flush)
      },
      setSession,
    })
    setStatus('loading')
    setMessage({
      busy: activeSession ? 'Opening your saved workspace' : 'Opening a private guest workspace',
    })
    let storedTemporaryCredential = temporaryCredential
    // A signed-out desktop opens its existing local authority immediately. Neither
    // guest provisioning nor the legacy guest vault is on the launch critical path.
    if (
      !activeSession &&
      (await openDeviceLocalWorkspace(
        undefined,
        storedTemporaryCredential,
        requestIsCurrent,
        true,
        !leaveAccount
      ))
    )
      return
    try {
      if (!storedTemporaryCredential) {
        storedTemporaryCredential = await loadTemporaryWorkspaceCredential(
          runtime.temporaryVault.load
        )
      }
      const nextWorkspace = await bootstrapDesktopWorkspace({
        createClient: ({ session: clientSession, temporaryCredential: guestCredential }) =>
          runtime.createClient(clientSession, guestCredential),
        session: activeSession,
        storedTemporaryCredential,
        onTemporaryCredentialClaimed: () => {
          temporaryCredential = null
        },
        temporaryVault: runtime.temporaryVault,
      })
      if (!requestIsCurrent()) return
      if (nextWorkspace.workspace)
        await localContentAuthority.authorizeWorkspace(nextWorkspace.workspace.id)
      if (!requestIsCurrent()) return
      temporaryCredential = nextWorkspace.temporaryCredential
      // Resume before switching the device authority away from the old scope.
      await deletion.resume(requestIsCurrent).catch(() => undefined)
      // Select the Dev scope for the bootstrapped workspace before Dev mounts.
      // A refusal never blocks the workspace: Dev reports itself unavailable.
      if (nextWorkspace.workspace)
        await devScope.select(
          nextWorkspace.workspace.id,
          devScopeCredential(liveSession(activeSession), nextWorkspace.temporaryCredential)
        )
      if (!requestIsCurrent()) return
      // The scene is a router fact; WorkspaceNavigation reconciles the URL to
      // this workspace's scene once it mounts with the summary.
      temporaryCredential = nextWorkspace.temporaryCredential
      showWorkspace(nextWorkspace)
      setNativeInventoryAuthorizationContext(
        JSON.stringify([activeSession?.sessionId ?? null, nextWorkspace.userId ?? null])
      )
      setStatus(activeSession ? 'authenticated' : 'guest')
      setMessage(
        activeSession
          ? 'Your workspace is saved to your ADEA account.'
          : nextWorkspace.temporaryCredentialPersisted
            ? 'Sign in anytime to save this workspace.'
            : 'Sign in before closing to save this workspace.'
      )
    } catch (error) {
      // The fallbacks below hide the cause, so it is the one thing written down.
      console.warn(
        `desktop workspace: the workspace did not open (${error instanceof Error ? error.message : 'unknown error'})`
      )
      if (!requestIsCurrent()) return
      if (
        await openDeviceLocalWorkspace(
          activeSession,
          storedTemporaryCredential,
          requestIsCurrent,
          keepLocalOnFailure
        )
      )
        return
      if (!requestIsCurrent()) return
      setStatus('offline')
      setMessage(desktopWorkspaceFailureMessage(error))
    }
  }

  // Startup and the shell event subscriptions run once per mount. (An effect's
  // return value is not a cleanup in Solid: the listeners used to outlive it.)
  onSettled(() => {
    let disposed = false
    const startupReady = new AbortController()
    let unlisten: (() => void) | undefined
    let unlistenSettings: (() => void) | undefined
    let unlistenRefused: (() => void) | undefined
    let unlistenPromptLink: (() => void) | undefined
    let unlistenFileChooser: (() => void) | undefined
    const cleanup = () => {
      disposed = true
      startupReady.abort()
      stopWatchingLocalActivity()
      stopListening()
      unlisten?.()
      unlistenSettings?.()
      unlistenPromptLink?.()
      unlistenFileChooser?.()
      unlistenRefused?.()
      signInWait.settle()
    }

    // A background refresh may finish after the person starts working. Retiring the local
    // principal at that point would unmount editors and terminal drafts without warning.
    const handoff = createStartupRestoreHandoff({
      isLocalWorkspaceActive: () => workspaceState()?.deviceLocal === true,
      defer: setPendingRestoredSession,
      open: (restored) => openWorkspace(restored, true),
    })
    const stopWatchingLocalActivity = watchStartupWorkspaceActivity(window, handoff.recordActivity)

    startupMark('entry-settled')
    const startupRequestIsCurrent = workspaceRequestGuard.begin()
    const startupIsCurrent = () => !disposed && !authCallbackObserved && startupRequestIsCurrent()
    void openDesktopWorkspaceForStartup({
      requestIsCurrent: startupIsCurrent,
      openLocal: () =>
        openDeviceLocalWorkspace(undefined, temporaryCredential, startupIsCurrent, true),
      restore: () => runtime.sessionManager.restore().then(noteEndedSession),
      reconnected: () => waitForReconnect(window),
      waitForFirstPaint: () => whenWorkspaceReady(startupReady.signal),
      signedOut: async () => {
        // The scope a start keeps belongs to an account nobody is signed in to any more. A guest
        // workspace keeps it, and so does a window already in use: the next start moves it.
        if (!startedOnAccountScope || handoff.localWorkspaceUsed()) return
        if (await loadTemporaryWorkspaceCredential(runtime.temporaryVault.load)) return
        if (startupIsCurrent() && !handoff.localWorkspaceUsed())
          await openWorkspace(undefined, false, true)
      },
      openRestored: (restored) =>
        restored
          ? openRestoredWithRetry({
              open: () => handoff.openRestored(restored),
              reconnected: () => waitForReconnect(window),
              stillLocal: () => workspaceState()?.deviceLocal === true && !pendingRestoredSession(),
              isCurrent: () =>
                !disposed && !authCallbackObserved && session()?.sessionId === restored.sessionId,
            })
          : handoff.openRestored(restored),
    })

    const stopListening = runtime.onSessionChange({
      ended: (ended, reason) => {
        if (disposed || session()?.sessionId !== ended.sessionId) return
        const sentence = desktopSessionEndedMessage(reason)
        if (!sentence) return
        setEndedSessionId(ended.sessionId)
        setSignInIssue({ message: sentence })
      },
      replaced: (replacement) => {
        if (disposed || !session()) return
        setSignInIssue(undefined)
        setPendingRestoredSession(replacement)
      },
    })

    // From the shell's announcement until the sign-in succeeded or failed.
    let takingCallback = 0
    async function receiveCallback() {
      takingCallback += 1
      try {
        await takeCallback()
      } finally {
        takingCallback -= 1
      }
    }

    async function takeCallback() {
      let callbackUrl: string | null
      try {
        callbackUrl = await invoke<string | null>('desktop_auth_take_callback').catch(() => null)
      } catch {
        return
      }
      if (!callbackUrl || disposed) return
      signInWait.settle()
      signInStart += 1
      setSignInLink(undefined)
      authCallbackObserved = true
      workspaceRequestGuard.invalidate()
      try {
        const exchange = await runtime.consumeAuthorization(callbackUrl)
        const sessionState = await runtime.sessionManager.completeSignIn(exchange)
        if (sessionState.status !== 'authenticated') throw new Error('Authentication failed')
        setAccountGoneNotice(false)
        setSignInIssue(undefined)
        const signedIn = sessionState.session
        // The sign-in is saved from here on. A workspace that does not open is reported as that,
        // never as a sign-in to repeat.
        let epoch = identityEpoch
        const unopened = await openSignedInWorkspace({
          open: () => {
            const opened = openWorkspace(signedIn)
            epoch = identityEpoch
            return opened
          },
          isCurrent: () => !disposed && identityEpoch === epoch,
        })
        if (unopened) {
          void invoke('desktop_auth_note_failure', { reason: 'workspace_not_opened' }).catch(
            () => undefined
          )
          setSession(signedIn)
          setStatus('offline')
          setMessage(desktopWorkspaceFailureMessage(unopened.error))
        }
      } catch (error) {
        const failure = desktopSignInFailure(error)
        // The reason code (and HTTP status) only, never the callback or the server's answer, goes
        // to the shell's lasting log so a failed sign-in can be diagnosed afterwards.
        void invoke('desktop_auth_note_failure', desktopSignInFailureNote(failure)).catch(
          () => undefined
        )
        setStatus('failed')
        setMessage(failure.message)
        setSignInIssue({ message: failure.message })
        // The callback that started ADEA stopped the local start: finish it, since nothing on this
        // computer needs the sign-in.
        if (!workspaceState() && !disposed) await openWorkspace()
      }
    }

    // The native Settings… item (and its Cmd+, accelerator) asks the page to open Settings.
    void listen('desktop-menu-open-settings', () => {
      window.location.hash = '#settings/account'
    }).then((dispose) => {
      if (disposed) return dispose()
      unlistenSettings = dispose
    })

    // A prompt link the OS opened (adea#398): the shell holds it; the page takes it into the
    // fragment, where the workspace's review reads and clears it. Taken on mount too, for a link
    // that arrived before the page did.
    const takePromptLink = () =>
      void invoke<string | null>('desktop_prompt_link_take')
        .then((hash) => {
          if (!disposed && typeof hash === 'string' && hash.startsWith('#prompt/v1/'))
            window.location.hash = hash
        })
        .catch(() => undefined)
    void listen('desktop-prompt-link', takePromptLink).then((dispose) => {
      if (disposed) return dispose()
      unlistenPromptLink = dispose
      takePromptLink()
    })

    void listenFileChooserBusy((words) => notifyWarning(words, { key: 'file-chooser-busy' })).then(
      (dispose) => {
        if (disposed) return dispose()
        unlistenFileChooser = dispose
      }
    )

    void listen('desktop-auth-callback-ready', () => void receiveCallback()).then((dispose) => {
      if (disposed) return dispose()
      unlisten = dispose
      void receiveCallback()
    })

    // A refused callback never reaches the handoff, so it is announced on its own (#267).
    // With no sign-in waiting (a link opened again after it was used) the wait has nothing to
    // abandon, so the refusal is said on its own.
    void listen<{ reason?: string } | null>('desktop-auth-callback-refused', (event) => {
      const reason = event?.payload?.reason
      // A used link (Open ADEA pressed twice, or an old tab) says nothing about a sign-in under
      // way, and a signed-in window needs no new one.
      if (reason === 'replay' && (status() === 'waiting' || takingCallback)) return
      if ((reason === 'replay' || reason === 'no-pending-attempt') && session()) return
      if (!signInWait.refuse(reason))
        setSignInIssue({ message: desktopSignInRefusalMessage(reason) })
    }).then((dispose) => {
      if (disposed) return dispose()
      unlistenRefused = dispose
    })
    return cleanup
  })

  createEffect(
    () => activeWorkspace()?.id,
    (workspaceId) => {
      if (!workspaceId) return
      void localContentAuthority.authorizeWorkspace(workspaceId).catch(() => undefined)
    }
  )

  // Stable identity: every reactive reader must get the same client for a
  // given session/workspace — creating one per call means each accessor read
  // allocates a fresh client and breaks reference equality for consumers.
  // Opening the same workspace with the same sign-in again (Try again) keeps it too: a view that
  // stays mounted holds the routes registered on it, and its requests went to Adea without them.
  let clientFor: { session: DesktopSession | undefined; identity: string } | undefined
  const client = createMemo(() => {
    const state = workspaceState()
    const current = session()
    if (!state) return clientRef
    const identity = JSON.stringify([
      state.temporaryCredential,
      state.userId,
      state.deviceLocal === true,
    ])
    if (clientRef && clientFor?.session === current && clientFor?.identity === identity)
      return clientRef
    const nextClient = deletion.attach(
      runtime.createClient(current, state.temporaryCredential ?? undefined)
    )
    clientFor = { session: current, identity }
    clientRef = nextClient
    return nextClient
  })

  async function beginSignIn() {
    // Signing in again while waiting starts a fresh attempt and keeps the status to go back to.
    const previous = signInWait.previous() ?? status()
    const start = ++signInStart
    signInWait.settle()
    setSignInLink(undefined)
    setSignInIssue(undefined)
    setStatus('opening')
    setMessage({ busy: 'Opening your system browser' })
    try {
      const nextAttempt = await runtime.beginAuthorization()
      const started = await startDesktopBrowserSignIn(
        runtime.authorizationUrl(nextAttempt),
        (command, args) => invoke(command, args)
      )
      // Some openers run for as long as the browser does, so the callback can come back first.
      if (start !== signInStart) return
      setStatus('waiting')
      if (started.opened) {
        setMessage(
          'Finish signing in in your browser. ADEA reopens on its own. Not working? Sign in again.'
        )
      } else {
        // The attempt is still good: opening the link anywhere finishes it through adea://.
        setSignInLink(started.link)
        setMessage('Your browser didn’t open. Copy the sign-in link and open it in your browser.')
      }
      signInWait.start(previous)
    } catch (error) {
      if (start !== signInStart) return
      await runtime.cancelAuthorization().catch(() => undefined)
      const sentence = desktopSignInStartFailureMessage(error)
      setStatus(previous)
      setMessage(sentence)
      // An open workspace hides the start surface's sentence, so a toast says it too.
      setSignInIssue({ message: sentence })
    }
  }

  async function signOut() {
    setUpdatesOpen(false)
    // A credential store that refuses to forget still counts: the shell ignores what it kept.
    await runtime.sessionManager.signOut(session()).catch(() => undefined)
    signOutAccountStorage()
    await openWorkspace(undefined, false, true)
  }

  /** Warn before signing out: the shell ends the account's running sessions and terminals. */
  async function requestSignOut(): Promise<void> {
    setSignOutOpen(true)
  }

  async function confirmSignOut(): Promise<void> {
    setSignOutOpen(false)
    await signOut()
  }

  /**
   * The cloud no longer resolves `ended` (the account was deleted, or its sign-in ended). Sign out
   * only while this app still holds that session, and keep this computer's workspace.
   */
  async function signOutEndedSession(ended: DesktopSession) {
    if (session()?.sessionId !== ended.sessionId) return false
    const cleared = await runtime.sessionManager
      .forgetEndedSession(ended.sessionId)
      .catch(() => false)
    // A check that finds the sign-in gone may already have forgotten it (`onSessionChange`).
    if (!cleared && endedSessionId() !== ended.sessionId) return false
    if (session()?.sessionId !== ended.sessionId) return false
    setSignInIssue(undefined)
    setUpdatesOpen(false)
    setAccountGoneNotice(true)
    signOutAccountStorage()
    await openWorkspace(undefined, false, true)
    return true
  }

  /** A restore that forgot the saved sign-in (ADEA refused it for good) says why, in a toast. */
  function noteEndedSession(state: DesktopSessionState): DesktopSessionState {
    const ended = state.status === 'unauthenticated' ? state.ended : undefined
    const sentence = ended ? desktopSessionEndedMessage(ended) : undefined
    if (sentence) setSignInIssue({ message: sentence })
    return state
  }

  // 'waiting' is not busy: the browser may never answer, so Sign in stays available to retry (#267).
  const busy = () => status() === 'loading' || status() === 'opening'

  // Offline is a toast, never a row in the window: as a row above the title bar it pushed the
  // whole layout down. It follows the state: shown while offline, dismissed when that ends.
  let offlineToast: number | undefined
  const dismissOfflineToast = () => {
    if (offlineToast !== undefined) toast.dismiss(offlineToast)
    offlineToast = undefined
  }
  createEffect(
    () => {
      const text = message()
      return status() === 'offline' && activeWorkspace() && typeof text === 'string'
        ? text
        : undefined
    },
    (text) => {
      dismissOfflineToast()
      if (!text) return
      offlineToast = toast.show({
        title: text,
        tone: 'warning',
        persistent: true,
        action: () => (
          <Button
            variant="outline"
            size="sm"
            disabled={busy()}
            onClick={() => void openWorkspace(session())}
          >
            Try again
          </Button>
        ),
      })
    }
  )
  onCleanup(dismissOfflineToast)

  // The window's other notices are toasts too, each following its state: shown while it holds,
  // taken down when it ends. As rows they pushed the full-height window around.
  createStateToast(
    () => (pendingCleanup().length > 0 ? true : undefined),
    () => ({
      title: 'Device cleanup pending. Stay online and retry.',
      tone: 'warning',
      persistent: true,
      action: () => (
        <Button
          variant="outline"
          size="sm"
          disabled={cleanupBusy()}
          onClick={() => void retryCleanup()}
        >
          Retry cleanup
        </Button>
      ),
    })
  )
  createStateToast(signInLink, (link) => ({
    title: DESKTOP_SIGN_IN_LINK_TITLE,
    description: DESKTOP_SIGN_IN_LINK_MESSAGE,
    tone: 'destructive',
    persistent: true,
    action: () => <DesktopSignInLinkNotice link={link} />,
  }))
  createStateToast(pendingRestoredSession, (restored) => ({
    title: 'Your saved sign-in is ready. Save your work here before opening the saved workspace.',
    tone: 'info',
    persistent: true,
    action: () => (
      <Button variant="outline" size="sm" onClick={() => void openWorkspace(restored)}>
        Open saved workspace
      </Button>
    ),
  }))
  createStateToast(signInIssue, (issue) => ({
    title: issue.message,
    tone: 'warning',
    persistent: true,
    action: () => (
      <Button variant="outline" size="sm" disabled={busy()} onClick={() => void beginSignIn()}>
        Sign in
      </Button>
    ),
  }))
  createStateToast(
    () => (accountGoneNotice() ? true : undefined),
    () => ({ title: DESKTOP_ACCOUNT_SIGNED_OUT_NOTICE, tone: 'info' })
  )

  return (
    <>
      <AppearanceWindowSync />
      <SystemThemeSync />
      {/* The workspace shell mounts the toast region; before a workspace opens (start surface,
          first workspace) this one shows the same toasts, so there is never a second region. */}
      <Show when={!activeWorkspace()}>
        <Toaster position="bottom-right" />
      </Show>
      {/* Not keyed on the summary: a device-local Home's summary is rebuilt
          whenever its look changes (icon, name, accent), and remounting the
          whole workspace for that dropped Settings and stranded the window on
          "Opening workspace…". The inner Show below remounts on a real
          workspace or principal change. */}
      <Show
        when={activeWorkspace()}
        fallback={
          <Show
            when={workspaceState() && workspaceState()!.workspaces.length === 0 && client()}
            fallback={
              <DesktopStartSurface
                busy={busy()}
                message={message()}
                onRetry={() => void openWorkspace(session())}
                status={status()}
                settings={{
                  deviceSync: desktopDeviceSyncService,
                  permissionsService: desktopMacPermissionsService,
                }}
              />
            }
          >
            <WorkspaceEmpty
              onCreate={async (name) => {
                // Trying again after a lost answer keeps the key, so it makes one workspace.
                await createOnce('workspace', name, (idempotencyKey) =>
                  client()!.createWorkspace({ idempotencyKey, name })
                )
                await openWorkspace(session())
              }}
              // The bootstrap account label is the only creator identity
              // this host holds; absent labels fall back to the generic
              // owner sentence and unknown placement renders honestly.
              creationContext={{ ownerLabel: workspaceState()?.accountLabel ?? undefined }}
            />
          </Show>
        }
      >
        {(workspace) => (
          // Dev services and post-await callbacks belong to both the workspace
          // and principal. A same-workspace account claim must retire their
          // closures just like a workspace switch does.
          <Show
            when={JSON.stringify([
              workspace().id,
              workspaceState() ? (workspaceState()!.userId ?? null) : undefined,
            ])}
            keyed
          >
            {(_identityKey) => (
              <DesktopWorkspace
                accountLabel={workspaceState()?.accountLabel ?? undefined}
                activeWorkspace={workspace()}
                deviceLocal={workspaceState()?.deviceLocal === true}
                devScope={devScope}
                devScopeWorkspaceId={workspace().id}
                hostedWorkspaceReachable={!workspaceState()?.deviceLocal && status() !== 'offline'}
                appVersion={appVersion()}
                busy={busy()}
                client={client()!}
                accountPrincipalId={() => {
                  const state = workspaceState()
                  return state ? (state.userId ?? null) : undefined
                }}
                plugins={plugins}
                characterDesigner={props.characterDesigner ?? false}
                roomDesigner={props.roomDesigner ?? false}
                session={session()}
                nativeInventoryAuthorizationContext={nativeInventoryAuthorizationContext()}
                nativeInventoryContext={nativeInventoryContext}
                onBeginSignIn={beginSignIn}
                signInIssue={signInIssue()?.message}
                sessionEnded={sessionEnded()}
                onSignOut={requestSignOut}
                onSessionEnded={signOutEndedSession}
                onUpdatesOpenChange={setUpdatesOpen}
                updatesOpen={updatesOpen()}
                virtual={props.virtual}
                virtualProps={props.virtualProps}
                workspaces={localized(workspaceState()?.workspaces ?? [])}
                onOpenWorkspace={(opening) =>
                  setWorkspaceState((current) =>
                    !current || current.workspaces.some(({ id }) => id === opening.id)
                      ? current
                      : { ...current, workspaces: [...current.workspaces, opening] }
                  )
                }
                onWorkspacesListed={(listed) =>
                  setWorkspaceState((current) => current && withListedWorkspaces(current, listed))
                }
                onWorkspaceDeleted={(result) =>
                  setWorkspaceState(
                    (current) => current && withListedWorkspaces(current, result.workspaces)
                  )
                }
              />
            )}
          </Show>
        )}
      </Show>
      <AlertDialog open={signOutOpen()} onOpenChange={setSignOutOpen}>
        <Show when={signOutOpen()}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Sign out?</AlertDialogTitle>
              <AlertDialogDescription>
                Running sessions and terminals on this computer will stop. Your files and local data
                stay on this computer.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel as={Button} type="button" variant="outline">
                Cancel
              </AlertDialogCancel>
              <Button type="button" variant="destructive" onClick={() => void confirmSignOut()}>
                Sign out
              </Button>
            </AlertDialogFooter>
          </AlertDialogContent>
        </Show>
      </AlertDialog>
    </>
  )
}

function DesktopWorkspace(props: {
  accountLabel?: string
  activeWorkspace: WorkspaceSummary
  onWorkspaceDeleted: (result: ApiWorkspaceDeleteResponse) => void
  /** The member's workspaces as just read: one archived, left or renamed is followed here. */
  onWorkspacesListed: (workspaces: readonly WorkspaceSummary[]) => void
  /** Adds a workspace created or shared since this app opened, before the switch to it. */
  onOpenWorkspace: (workspace: WorkspaceSummary) => void
  appVersion: string
  busy: boolean
  client: AgentHqApiClient
  /** The shell session's principal id, for the account cache guard (M11.03). */
  accountPrincipalId: () => string | null | undefined
  devScope: DesktopDevScopeSelector
  devScopeWorkspaceId: string
  /** False while this Mac runs on its own: there is no hosted workspace to hold a stored default. */
  hostedWorkspaceReachable: boolean
  /** True while this Mac runs its own Home with no hosted workspace behind it. */
  deviceLocal: boolean
  plugins: ReturnType<typeof createDeferredPluginsProvider>
  characterDesigner: boolean
  roomDesigner: boolean
  session: DesktopSession | undefined
  nativeInventoryAuthorizationContext?: string
  nativeInventoryContext?: () => {
    identity: string
    admission: string | undefined
    generation: number
  }
  onBeginSignIn: () => Promise<void>
  /** Why the last sign-in did not finish, for Settings › Account. */
  signInIssue?: string | undefined
  /** Adea ended the sign-in while its workspace was open: the account asks to sign in again. */
  sessionEnded: boolean
  onSignOut: () => Promise<void>
  /** Signs out of a session the cloud no longer resolves, only while it is still this app's. */
  onSessionEnded: (ended: DesktopSession) => Promise<boolean>
  onUpdatesOpenChange: (open: boolean) => void
  updatesOpen: boolean
  virtual: boolean
  virtualProps: WorkspaceShellProps
  workspaces: readonly WorkspaceSummary[]
}) {
  const signedIn = () => Boolean(props.session)
  let disposed = false
  onCleanup(() => {
    disposed = true
  })
  // The provider's bound identity: the shell session and the principal the
  // bootstrap authenticated.
  const boundIdentity = () =>
    [props.session?.sessionId ?? null, props.accountPrincipalId() ?? null] as const
  const selectionAuthority = () => ({
    audienceEpoch:
      workspaceStore.getState().conversationAudienceEpochs[props.activeWorkspace.id] ?? 0,
    principalId: props.accountPrincipalId(),
    workspaceId: props.activeWorkspace.id,
  })
  const isCurrentSelectionAuthority = (authority: ReturnType<typeof selectionAuthority>) => {
    if (disposed) return false
    const selectedWorkspaceId = workspaceStore.getState().selectedWorkspaceId
    if (selectedWorkspaceId !== null && selectedWorkspaceId !== authority.workspaceId) return false
    const current = selectionAuthority()
    return (
      current.audienceEpoch === authority.audienceEpoch &&
      current.principalId === authority.principalId &&
      current.workspaceId === authority.workspaceId
    )
  }
  // Async launch callbacks retain this authority. If the shell replaces the
  // account or workspace while they are in flight, they cannot select a
  // session or rewrite the shared URL afterward.
  const mountedAuthority = selectionAuthority()
  // Without an Adea account the workspace's conversations live on this machine: its own store and
  // its own Pi host serve the Agent view, so nothing here waits on a sign-in. A signed-in session
  // keeps using Adea's workspace, unless the Home it works on is this machine's own (the cloud was
  // unreachable). Registered while the component is built, so the surfaces below find the
  // machine's port the first time they connect (a memo computes when it is created; an effect
  // would only apply once the surfaces had already connected).
  createMemo(() => {
    onCleanup(
      routeDesktopWorkspace(props.client, {
        workspaceId: props.activeWorkspace.id,
        signedIn: signedIn(),
        deviceLocal: props.deviceLocal,
      })
    )
  })
  // Whether the workspace's chats run in this computer's Pi Roam. The shell decides, from the
  // identity it holds; every answer says it again.
  const [roamOn, setRoamOn] = createSignal<string>()
  const roamHost = async (action: RoamHostAction): Promise<RoamHostStatus> => {
    const workspaceId = props.activeWorkspace.id
    const status = await props.client.roamHost(workspaceId, action)
    if (props.activeWorkspace.id === workspaceId) setRoamOn(status.on ? workspaceId : undefined)
    return status
  }
  createEffect(
    () => [props.activeWorkspace.id, signedIn(), props.deviceLocal],
    () => void roamHost('status').catch(() => setRoamOn(undefined))
  )
  const accountLabel = () => (signedIn() ? (props.accountLabel ?? 'Account') : 'Not signed in')
  // Invariant services are built once: rebuilding the object per evaluation
  // would also rebuild the dev runtime service on every busy/version update.
  // The scope is read only after this workspace's selection settles; a shell
  // scope for any other workspace keeps Dev unavailable (fail closed).
  // Dev shows a remote child, or a session Octy runs on this machine, in place of the local view.
  const [remoteDevSelection, setRemoteDevSelection] = createSignal<
    | (RemoteChildSelection & Readonly<{ kind: 'remote-child' }>)
    | (AgentSessionSelection & Readonly<{ kind: 'agent-session' }>)
  >()
  createEffect(
    () => [props.activeWorkspace.id, ...boundIdentity()],
    () => {
      setRemoteDevSelection(undefined)
    }
  )
  const devRuntime = createDesktopDevRuntimeService({
    scopeSelection: props.devScope.ensure(props.devScopeWorkspaceId),
    retrySelection: () => props.devScope.select(props.devScopeWorkspaceId),
    expectedWorkspaceId: props.devScopeWorkspaceId,
  })
  // Idle sleep (adea#394) plans for the whole workspace, whichever view is shown: it ran only
  // while Dev view's sidebar was mounted, so a window left on the Agent view slept nothing. The
  // main window plans; the session Dev view has selected counts as on screen.
  if (typeof window !== 'undefined' && currentDesktopWindow() === 'main') {
    let stopIdleSleep: (() => void) | undefined
    let stopped = false
    void import('@adea-ai/dev-view/idle-sleep').then(({ startIdleSessionSleep }) => {
      if (stopped) return
      stopIdleSleep = startIdleSessionSleep({
        runtime: devRuntime,
        shownSessionIds: () => {
          const selected = workspaceStore.getState().selectedRuntimeSessionId
          return new Set(selected ? [selected] : [])
        },
      })
    })
    onCleanup(() => {
      stopped = true
      stopIdleSleep?.()
    })
  } else if (typeof window !== 'undefined') {
    // A pop-out (adea#404) tells the main window which session it shows, so that one stays awake.
    const shown = useWorkspaceState((state) => state.selectedRuntimeSessionId)
    createEffect(shown, (sessionId) => {
      if (!sessionId) return
      let hide: (() => void) | undefined
      let gone = false
      void import('@adea-ai/dev-view/idle-sleep').then(({ showSessionHere }) => {
        if (!gone) hide = showSessionHere(sessionId)
      })
      return () => {
        gone = true
        hide?.()
      }
    })
  }
  const connections = createDesktopWorkspaceConnectionsService(devRuntime)
  // This machine's usage limits and, while Settings shows them, the other machines' (adea#403).
  const usageLimits = createDesktopUsageLimitsService(devRuntime)
  const appPackages = createDesktopAppPackages(devRuntime)
  const nativeSessionInventoryDiagnostics = createMemo(() => {
    const context = props.nativeInventoryContext?.()
    if (!context || context.admission !== context.identity) return undefined
    // Re-read the shell's signed scope after the current bootstrap selection.
    // The previous provider keeps its original, permanently invalidated fence.
    const inventoryRuntime = createDesktopDevRuntimeService({
      scopeSelection: props.devScope.ensure(props.devScopeWorkspaceId),
      retrySelection: () => props.devScope.select(props.devScopeWorkspaceId),
      expectedWorkspaceId: props.devScopeWorkspaceId,
    })
    return createDesktopNativeSessionInventoryDiagnosticService(inventoryRuntime, {
      // App identity invalidates the provider; it never declares runtime scope
      // or reads/copies the credential.
      authorizationContext: () => {
        const current = props.nativeInventoryContext?.()
        if (!current) return undefined
        // The binding names the shell session and account it was admitted under,
        // not just the provider generation that replaced it.
        return JSON.stringify([
          props.session?.sessionId ?? null,
          props.accountPrincipalId() ?? null,
          current.identity,
          current.generation,
        ])
      },
    })
  })
  // A new launched conversation starts on the stored direct default; a failed read blocks it.
  // On its own (no account or no network) there is no stored default to read: the harness's own
  // model applies, and nothing is blocked for a service this Mac is not using.
  // The chat model is Dev's alone: it loads with the session chat (once the workspace is idle, or
  // when Dev first shows a chat), not with the workspace.
  const [chatModelWanted, setChatModelWanted] = createSignal(false)
  const chatDrafts = new AbortController()
  onCleanup(() => chatDrafts.abort())
  const pageStorage = browserStorage()
  const [chatModelHost] = createAsyncResource(chatModelWanted, () =>
    import('../lib/desktop-chat-host').then(({ createDesktopChatModelHost }) =>
      createDesktopChatModelHost(devRuntime, {
        // One unsent draft per session across the main window and its pop-outs (adea#404).
        ...(typeof window === 'undefined' || !pageStorage
          ? {}
          : {
              draftSync: {
                storage: pageStorage,
                events: window,
                signal: chatDrafts.signal,
              },
            }),
        initialModel: async () => {
          if (!props.hostedWorkspaceReachable) return { kind: 'harness_default' }
          const { readDirectLaunchModel } =
            await import('@adea-ai/workspace-ui/direct-session-model')
          return readDirectLaunchModel(props.client, props.devScopeWorkspaceId)
        },
      })
    )
  )
  const utilityOwner = createSharedDevUtilityOwner(devRuntime, pageStorage)
  onCleanup(() => utilityOwner.dispose())
  // Opening a lead's remote child shows it in Dev in place of the local view.
  const openRemoteDev = (selection: RemoteChildSelection) =>
    showRemoteDev({ ...selection, kind: 'remote-child' }, mountedAuthority)
  const showRemoteDev = (
    selection: NonNullable<ReturnType<typeof remoteDevSelection>>,
    authority: ReturnType<typeof selectionAuthority>
  ) => {
    if (!isCurrentSelectionAuthority(authority)) return
    setRemoteDevSelection(selection)
    const nextUrl = new URL(window.location.href)
    nextUrl.searchParams.set('view', 'dev')
    nextUrl.searchParams.delete('app')
    nextUrl.searchParams.delete('devProject')
    nextUrl.searchParams.delete('devSession')
    window.history.replaceState(null, '', nextUrl)
    window.dispatchEvent(new PopStateEvent('popstate'))
  }
  // A lead turn's or child job's session belongs to the workspace, not a project: Dev cannot find
  // it in a project's list, so it opens in the read-only Octy session view. A project's own
  // session returns false and opens through the usual deep link.
  const openAgentSession = async (runtimeSessionId: string) => {
    const authority = mountedAuthority
    if (!isCurrentSelectionAuthority(authority)) return false
    const scope = await agentSessionScope(devRuntime, runtimeSessionId)
    if (!scope || !isCurrentSelectionAuthority(authority)) return false
    showRemoteDev({ kind: 'agent-session', scope, runtimeSessionId }, authority)
    return true
  }
  startupMark('workspace-mounted')
  onSettled(() => reportStartupWhenReady())
  onSettled(() => void showKeptChats())
  onSettled(() => void showSpendCapStandIn())
  onSettled(() => void showDamagedSettings())
  // A Dev link that names a lead's or child's session (a reload, or a link opened from elsewhere)
  // shows that session too, instead of Dev's project picker.
  onSettled(() => {
    const linked = linkedAgentSessionId(window.location.href)
    if (linked) void openAgentSession(linked).catch(() => undefined)
  })
  // Dev asks for the chat model by showing a chat: wanting it starts the load once it is shown.
  const WithChatModel = (gate: {
    fallback?: JSX.Element
    children: (modelHost: DesktopChatModelHost) => JSX.Element
  }) => {
    onSettled(() => {
      setChatModelWanted(true)
    })
    return (
      <Show when={chatModelHost()} fallback={gate.fallback}>
        {(modelHost) => gate.children(modelHost())}
      </Show>
    )
  }
  const chatHost = (modelHost: DesktopChatModelHost): DevSessionChatHost => ({
    client: props.client,
    runtime: devRuntime,
    modelHost,
    onOpenRemoteDev: openRemoteDev,
    onSignIn: props.onBeginSignIn,
    temporary: !signedIn(),
    workspaceId: props.activeWorkspace.id,
    // The Chat UI composer dictates with the same button and voice client as the Agent composer.
    dictation: () => createVoiceDictation(voice),
  })
  // Offered only while the Cortana add-on runs for this workspace.
  const cortanaMemoryProposals = useDesktopCortanaMemoryProposals()
  // Dictation and read aloud over the shell's voice services. The controls ask the shell what can
  // run here and stay disabled, with the reason, when nothing can.
  const voice = createDesktopVoice()
  onSettled(() => void migrateLegacyDictationPreferences(voice, desktopSettingsProvider))
  onSettled(() => followOtherWindowSettings(voice))
  // Installed apps load from this machine's app store (no network); each verifies before it's served.
  // Shift held while ADEA opens turns safe mode on for this start, before or after they load.
  onSettled(() => {
    let safe = false
    const startSafe = async () => {
      if (safe || !appPackages.setSafeMode) return
      safe = true
      const state = await appPackages.setSafeMode(true, true)
      await appPackages.load()
      if (state.safeMode?.on)
        toast.show({
          title: 'Safe mode is on because Shift was held while ADEA opened.',
          description: 'Apps you added or downloaded are off until ADEA quits.',
        })
    }
    // Solid 2 forbids onCleanup inside onSettled; returning the stop function is its cleanup.
    const stopShiftWatch = onStartupShift(() => void startSafe().catch(() => undefined))
    if (!shiftHeldAtStart()) void appPackages.load().catch(() => undefined)
    return stopShiftWatch
  })
  onCleanup(() => voice.dispose())
  // The Dev session chat is off the first screen's path; fetch it once the workspace is idle so
  // opening Dev does not wait on it.
  const prefetchDevChat = () => {
    prefetchDevSessionChat()
    setChatModelWanted(true)
  }
  onSettled(() => {
    if (typeof requestIdleCallback === 'function') {
      const idle = requestIdleCallback(prefetchDevChat, { timeout: 5_000 })
      return () => globalThis.cancelIdleCallback?.(idle)
    }
    const timer = setTimeout(prefetchDevChat, 2_000)
    return () => clearTimeout(timer)
  })
  const accountDeletion = createDesktopAccountDeletion({
    // Read on open only: building Settings never touches the runtime's cloud origin.
    url: () => desktopRuntime().deleteAccountUrl(),
    openExternal: openExternalUrl,
    session: () => props.session,
    // A plain read made with exactly the checked session: it never rotates the credential, so a
    // check that finds the account still there leaves the signed-in workspace mounted.
    probe: (checked) => desktopRuntime().createClient(checked).listWorkspaces(),
    signOutEnded: (ended) => props.onSessionEnded(ended),
  })
  const services = (): WorkspacePlatformServices => ({
    account: {
      authenticated: signedIn(),
      busy: props.busy,
      label: accountLabel(),
      onSignIn: () => void props.onBeginSignIn(),
      onSignOut: () => void props.onSignOut(),
    },
    app: { name: 'ADEA', platform: 'desktop', version: props.appVersion },
    appIcon: desktopAppIconService,
    loginItem: desktopLoginItemService,
    windowCapture: desktopWindowCaptureService,
    notifications: desktopNotificationPermissionService,
    completionSound: desktopCompletionSoundService,
    defaultEditor: desktopDefaultEditorService,
    defaultTerminal: desktopDefaultTerminalService,
    serviceClis: desktopServiceClisService,
    homeBackup: createHomeBackupService(invoke),
    usageLimits,
    providerProfiles: desktopProviderProfilesService,
    // A pause of Octy's background work covers every computer of the workspace (adea#442).
    automations: sharedBackgroundWork(
      desktopAutomationsService,
      props.client,
      undefined,
      () => props.deviceLocal
    ),
    standingRules: desktopStandingRulesService,
    capabilities: desktopCapabilityProvider,
    client: props.client,
    connections,
    devRuntime,
    // Settings shows its path field when no picker can open.
    pickFolder: () => pickDesktopFolder({ orThrow: true }),
    deviceSync: desktopDeviceSyncService,
    nativeSessionInventoryDiagnostics: nativeSessionInventoryDiagnostics(),
    memory: desktopMemoryService,
    get roam() {
      const { id } = props.activeWorkspace
      return roamOn() === id ? props.client.roam(id) : undefined
    },
    roamHost,
    privateContent: localContentAuthority,
    voice,
    // Voice mode in Agent conversations runs here only, over the shell's voice helpers.
    desktopVoiceMode: true,
    // A copied prompt link names the cloud origin, never this window's loopback one.
    promptLinks: { webUrl: (payload: string) => desktopRuntime().promptLinkUrl(payload) },
    guestShares: {
      get linkOrigin() {
        return desktopRuntime().guestLinkOrigin()
      },
    },
    relayApprovals: desktopRelayApprovals,
    // Signed in, the window drives the workspace's other machines (a VPS) over the relay.
    selfRelaySession: desktopSelfRelaySession,
    // Settings › Machines › Octy reads this computer's models when no machine is connected.
    thisMachineModels: desktopThisMachineModels,
    spendAlert: desktopSpendAlert,
    noticeOpens: desktopNoticeOpens,
    cortanaMemoryProposals: cortanaMemoryProposals(),
    cortanaAddOn: desktopCortanaAddOn,
    appPackages,
    plugins: props.plugins,
    settings: desktopSettingsProvider,
    updates: {
      channel: () => invoke<UpdateChannelSetting>('desktop_update_channel'),
      setChannel: (channel) =>
        invoke<UpdateChannelSetting>('desktop_update_channel_save', { channel }),
    },
  })

  return (
    <>
      <Show when={services().roam}>{(roam) => <RoamPreferenceSync roam={roam()} />}</Show>
      <WorkspaceNavigation
        account={{
          authenticated: signedIn(),
          busy: props.busy,
          label: accountLabel(),
          ...(props.signInIssue && (!signedIn() || props.sessionEnded)
            ? { issue: props.signInIssue }
            : {}),
          ended: props.sessionEnded,
          onOpenUpdates: () => props.onUpdatesOpenChange(true),
          onSignIn: () => void props.onBeginSignIn(),
          onSignOut: () => void props.onSignOut(),
          deleteAccount: accountDeletion,
        }}
        activeWorkspace={props.activeWorkspace}
        deviceLocal={props.deviceLocal}
        onWorkspaceDeleted={(result) => {
          if (!isCurrentSelectionAuthority(mountedAuthority)) return
          props.onWorkspaceDeleted(result)
        }}
        remoteDevActive={() => Boolean(remoteDevSelection())}
        openAgentSession={openAgentSession}
        remoteDevEntry={() => {
          const selection = remoteDevSelection()
          if (!selection) return undefined
          return (
            <Loading>
              {selection.kind === 'agent-session' ? (
                <AgentSessionDevView
                  runtime={devRuntime}
                  selection={selection}
                  onClose={() => setRemoteDevSelection(undefined)}
                />
              ) : (
                <RemoteChildDevView
                  runtime={devRuntime}
                  selection={selection}
                  onClose={() => setRemoteDevSelection(undefined)}
                />
              )}
            </Loading>
          )
        }}
        devSessionChat={{
          // Loaded on first use: only a newly created session needs it.
          launchHarnessTerminal: (target, options) =>
            import('../lib/dev-harness-terminal').then(({ launchDefaultHarnessTerminal }) =>
              launchDefaultHarnessTerminal({
                client: props.client,
                runtime: devRuntime,
                workspaceId: props.activeWorkspace.id,
                target,
                signal: options?.signal,
                ...(options?.harness !== undefined ? { harness: options.harness } : {}),
                ...(options?.alongside ? { alongside: true as const } : {}),
              })
            ),
          prepareHarnessTerminal: (scope) =>
            void import('../lib/dev-harness-terminal').then(({ prepareDefaultHarnessTerminal }) =>
              prepareDefaultHarnessTerminal({
                client: props.client,
                runtime: devRuntime,
                workspaceId: props.activeWorkspace.id,
                scope,
              })
            ),
          renderSessionChat: (target) => (
            <Loading>
              <WithChatModel>
                {(modelHost) => (
                  <DevSessionChat
                    {...chatHost(modelHost)}
                    target={target}
                    onShowTerminal={() => {
                      if (!isCurrentSelectionAuthority(mountedAuthority)) return
                      // A pane's own agent flips only its pane; the session's agent, the session.
                      if (target.terminalId !== undefined) target.showAgentTerminal?.()
                      else setSessionSurface(target.runtimeSessionId, 'terminal')
                    }}
                    onLaunched={(conversation) => {
                      if (!isCurrentSelectionAuthority(mountedAuthority)) return
                      setSessionSurface(conversation.runtimeSessionId, 'chat')
                      showChatConversation(target, conversation, (shown) => {
                        const store = workspaceStore.getState()
                        store.setSelectedDevProjectId(shown.projectId)
                        store.setSelectedRuntimeSessionId(shown.runtimeSessionId)
                      })
                    }}
                  />
                )}
              </WithChatModel>
            </Loading>
          ),
          // The Dev view setup for a workspace with no project; projects without a session keep
          // the chat first run below.
          renderOnboarding: (context) => (
            <Loading fallback={context.fallback}>
              <DevOnboardingEntry
                runtime={devRuntime}
                settings={desktopSettingsProvider}
                fallback={context.fallback}
                onAddProject={context.onAddProject}
                openLink={(url) => void openExternalUrl(url)}
              />
            </Loading>
          ),
          onProjectsListed: (count) =>
            void import('@adea-ai/workspace-ui/dev-onboarding-progress').then(
              ({ noteDevProjects }) => noteDevProjects(count)
            ),
          renderFirstRun: (context) => (
            <Loading fallback={context.fallback}>
              <WithChatModel fallback={context.fallback}>
                {(modelHost) => (
                  <DevFirstRun
                    {...chatHost(modelHost)}
                    fallback={context.fallback}
                    onAddProject={context.onAddProject}
                    onNewSession={context.onNewSession}
                    projectCount={context.projectCount}
                    onAttached={(conversation) => {
                      if (!isCurrentSelectionAuthority(mountedAuthority)) return
                      setSessionSurface(conversation.runtimeSessionId, 'chat')
                      const store = workspaceStore.getState()
                      store.setSelectedDevProjectId(conversation.projectId)
                      store.setSelectedRuntimeSessionId(conversation.runtimeSessionId)
                      // The new session is not in Dev's list yet; until it is, first run stays on screen.
                      void context.refresh()
                    }}
                  />
                )}
              </WithChatModel>
            </Loading>
          ),
        }}
        client={props.client}
        accountPrincipalId={props.accountPrincipalId}
        initialBootstrap={() => {
          const userId = props.accountPrincipalId()
          return {
            activeWorkspace: props.activeWorkspace,
            principal: {
              ...(props.accountLabel ? { displayName: props.accountLabel } : {}),
              temporary: !signedIn(),
              ...(userId === undefined || userId === null ? {} : { userId }),
            },
            sessionRotated: false,
            workspaces: props.workspaces,
          }
        }}
        onOpenWorkspace={props.onOpenWorkspace}
        onWorkspacesListed={props.onWorkspacesListed}
        onAuthorizeWorkspace={async (workspaceId) => {
          if (!isCurrentSelectionAuthority(mountedAuthority)) return
          await localContentAuthority.authorizeWorkspace(workspaceId)
          if (!isCurrentSelectionAuthority(mountedAuthority)) return
          // Switching workspaces switches the Dev scope before the store does;
          // the selection result is awaited, never thrown.
          await props.devScope.select(workspaceId)
        }}
        platform="desktop"
        characterDesigner={props.characterDesigner}
        roomDesigner={props.roomDesigner}
        services={services()}
        updates={{ open: props.updatesOpen, onOpenChange: props.onUpdatesOpenChange }}
        utilityOwner={utilityOwner}
        virtual={props.virtual}
        virtualProps={props.virtualProps}
        workspaces={props.workspaces}
      />
      <DesktopWindowCapture />
    </>
  )
}

/** The pre-workspace surface the desktop entry shows while no workspace is
 * active: loading, offline, or failed. Exported for the start-surface
 * presentation harness; the runtime entry keeps owning when it mounts. */
export function DesktopStartSurface(props: {
  busy: boolean
  message: StartMessage
  onRetry(): void
  status: AppStatus
  /** This device's services for the Settings the surface opens when no workspace could. */
  settings?: Pick<StartSurfaceSettingsProps, 'deviceSync' | 'permissionsService'>
}) {
  const [settingsOpen, setSettingsOpen] = createSignal(false)
  // Mounted from the first open on, so the dialog closes with its own exit rather than vanishing.
  const [settingsMounted, setSettingsMounted] = createSignal(false)
  const [settingsOpener, setSettingsOpener] = createSignal<HTMLButtonElement>()
  const recoverable = () => props.status === 'offline' || props.status === 'failed'
  startupMark('start-surface')
  const busyLabel = () =>
    typeof props.message === 'string' ? 'Opening your workspace' : props.message.busy
  // Trying again takes the button away, and the card that comes back says why it did not open.
  const messageRef = createAnswerFocus(() =>
    props.busy || typeof props.message !== 'string' ? undefined : props.message
  )
  return (
    <Show
      when={!props.busy}
      fallback={
        // Opening the workspace shows nothing but a loading bar along the top of the window. It
        // fades in after 200 ms, so a quick start goes straight from a blank frame to the
        // workspace; the welcome card is only for a start that needs the person.
        <main class="auth-shell auth-shell--opening" aria-busy="true">
          <LoadingBar label={busyLabel()} />
        </main>
      }
    >
      <main class="auth-shell">
        <section class="auth-panel" aria-labelledby="desktop-title">
          <p class="auth-eyebrow">ADEA Desktop</p>
          <Heading as="h1" size="display" data-auth-title id="desktop-title">
            Your workspace, ready when you are.
          </Heading>
          <p class="auth-introduction">No account needed. Sign in later to sync devices.</p>

          <p class="auth-status" role="status" aria-live="polite" tabindex={-1} ref={messageRef}>
            {typeof props.message === 'string' ? props.message : props.message.busy}
          </p>

          <div class="auth-actions">
            <Show when={recoverable()}>
              <Button type="button" onClick={() => props.onRetry()}>
                Try again
              </Button>
              {/* Settings that need no workspace stay in reach when none could open. */}
              <Show when={props.settings}>
                <Button
                  ref={setSettingsOpener}
                  type="button"
                  variant="outline"
                  aria-haspopup="dialog"
                  onPointerEnter={() => void StartSurfaceSettings.preload()}
                  onFocus={() => void StartSurfaceSettings.preload()}
                  onClick={() => {
                    setSettingsMounted(true)
                    setSettingsOpen(true)
                  }}
                >
                  Settings
                </Button>
              </Show>
            </Show>
          </div>
        </section>
        <Show when={props.settings && settingsMounted()}>
          <StartSurfaceSettings
            {...props.settings}
            open={settingsOpen() && recoverable()}
            onClose={() => setSettingsOpen(false)}
            opener={settingsOpener}
          />
        </Show>
      </main>
    </Show>
  )
}

/**
 * Shows a toast while `state` holds a value and takes it down when the value clears or changes,
 * so a notice that follows app state never stacks and never outlives its state.
 */
function createStateToast<T>(
  state: () => T | undefined,
  options: (value: T) => ToastOptions
): void {
  let shown: number | undefined
  const dismiss = () => {
    if (shown !== undefined) toast.dismiss(shown)
    shown = undefined
  }
  createEffect(state, (value) => {
    dismiss()
    if (value !== undefined) shown = toast.show(options(value))
  })
  onCleanup(dismiss)
}
