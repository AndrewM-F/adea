// First: drops the launcher's CEF preload from what every child process inherits (Linux).
import '../child-environment'
import { inFlatpak } from '../flatpak-host'
import {
  APP_ICON_ROUTE_PREFIX,
  APP_ROUTE_PREFIX,
  APP_SECRET_SERVICE,
  createAppPackagesHost,
} from '../app-packages/host'
import { allowOpaqueFrame, isFramedPageRequest } from '../app-packages/frame'
import { defaultPersonalAppsRoot } from '../app-packages/personal-apps'
import { APP_SOURCE_TOKEN_SERVICE } from '../app-packages/sources'
import {
  BOOT_LAUNCH_PATH,
  createBootClient,
  insertHeadScripts,
  serveDesktopClient,
} from '../client-assets'
import { HOME_SCENE_TIMEOUT_MS, createHomeScenes } from '../home-scenes'
import {
  proxyClientDevRequest,
  resolveClientDevOrigin,
} from '@adea-ai/app-framework/client-dev-proxy'
// Adea desktop shell — Electrobun 2.x (Bun main process; the window renderer is
// src/desktop-renderer.ts: WKWebView on macOS, WebView2 on Windows, CEF on Linux).
// Serves the single UI (apps/web's TanStack Start SPA output, built by
// apps/desktop/scripts/client.ts) from disk on a loopback port, injects the
// bridge script into the document, and hosts the desktop command surface
// behind the M10 channel gate (issue #33): the legacy invoke/events paths and
// the full-duplex `dev.runtime.*` channel all authenticate through
// src/dev-runtime/channel/. The Dev Runtime scope is not injected as a
// global: it is verified against the cloud from the app's own signed bind
// request and enforced at the gate before any privileged dispatch.
import { constructPartitionedWindow } from '@adea-ai/app-framework/partitioned-window'
import { createWindowOptions } from '@adea-ai/app-framework/window-options'
import { isDeveloperApp } from '@adea-ai/app-framework/developer-app'
import { app, ApplicationMenu, BrowserView, BrowserWindow, Utils } from 'electrobun/bun'
import * as electrobunBun from 'electrobun/bun'
import { promises as dns } from 'node:dns'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { homedir, hostname as machineName } from 'node:os'
import { dirname, join } from 'node:path'
import {
  isReleaseDesktopBuild,
  proxyCloudRequest,
  proxyIdleTimeoutSeconds,
  resolveCloudOrigin,
  shellRouteIdleTimeoutSeconds,
} from '../cloud-proxy'
import {
  appWindowIdOf,
  createAppWindows,
  mainWindowFrame,
  type AppWindowFrame,
} from '../app-windows'
import { createPickerRunner, createWindowCaptureHost } from '../window-capture'
import {
  bringWindowForward,
  electrobunDisplays,
  electrobunGlobalShortcuts,
} from '../app-window-native'
import { createWindowEventRate, electrobunWindowEventTimer } from '../window-event-rate'
import { createLinuxCefFocusForwarder, linuxX11FocusBackend } from '../linux-cef-focus'
import { createHostCommandRunner, createMacPermissionService } from '../desktop-permissions'
import { envPath } from '../env-path'
import { createDesktopAuthCallbackChannel } from '../auth-callback-channel'
import { quitOnHangup } from '../hangup-signal'
import { installStandardApplicationMenu, menuActionHandler, menuVariantFrom } from '../native-menu'
import { createShellLog } from '../shell-log'
import {
  DESKTOP_AUTH_CALLBACK_READY_EVENT,
  DESKTOP_AUTH_CALLBACK_REFUSED_EVENT,
  createDesktopAuthCallbackReceiver,
  desktopAuthCallbackQueueFailureLine,
  desktopAuthCallbackReceiptLine,
  desktopAuthCallbackUrl,
  writeDesktopAuthCallback,
  type DesktopAuthorizationAttempt,
} from '../auth-callback'
import { ADEA_REPOSITORY, createCommandSurface, type BridgeResult } from '../commands'
import { createDesktopUpdater, createUpdater } from '@adea-ai/app-framework/desktop-updater'
import { migrateRetiredUpdateChannel } from '../update-channel-migration'
import { settleUpdateLaunch } from '../update-launch'
import { readPackagedVersion } from '@adea-ai/app-framework/app-bundle'
import desktopPackage from '../../../package.json'
import releaseConfig from '../../../release-config.json' with { type: 'json' }
import { loadDeviceKey } from '../device-key'
import { retireInstallerArchive } from '../installer-archive'
import { createMemoryStore } from '../memory/store'
import { createWorkspaceCleanup, type WorkspaceCleanup } from '../workspace-cleanup'
import { workspaceLocalData, assertWorkspaceDataPath } from '../workspace-local-data'
import {
  createFilePicker,
  createFolderPicker,
  FILE_PICKER_BUSY_EVENT,
  filePickerForPages,
} from '../folder-picker'
import { browserLaneProfileDirectory } from '../dev-runtime/browser/engine'
import { deriveLaneProfileId } from '../dev-runtime/browser/lane-registry'
import {
  devOperationDefinitions,
  type DevCommand,
} from '../../../../../packages/types/src/dev-runtime'
import { piRelayApproversLine } from '../../../../../packages/types/src/pi-device-relay'
import { createPresentedRuntimeSession } from '../notifications/presented-runtime-session'
import {
  createCloudIdentityVerifier,
  createDesktopIdentityAuthority,
} from '../dev-runtime/channel/identity'
import {
  createDesktopAuthStore,
  createDesktopSessionLoader,
  prepareDesktopAuthStore,
  createPlatformKeychainPort,
  createSystemKeychainPort,
  describeSavedSignIn,
  type DesktopAuthKeychainPort,
} from '../desktop-auth-store'
import { createDesktopSessionRefresher } from '../desktop-session-refresh'
import { deriveRefreshRetryKey, loadPiDeviceSeed } from '../pi-device/identity'
import {
  observeUserSessionWrites,
  userSessionWriteLine,
  type UserSessionWrite,
} from '../desktop-session-writes'
import { createTerminalAccount } from '../dev-runtime/terminal/terminal-account'
import {
  createIdentityCommandSurface,
  localDataProblem,
  invokeIdentityCommand,
  type DevRuntimeStatus,
  type LocalDataProblem,
} from '../dev-runtime/channel/identity-commands'
import { createFullDiskRetry } from '../dev-runtime/full-disk-retry'
import {
  createChannelAuthority,
  INTERNAL_DISPATCH_MARKER,
  type ChannelIdentity,
} from '../dev-runtime/channel/authority'
import {
  DEV_CONTROL_CLI_ENV,
  DEV_CONTROL_FULL_RESTART_EXIT_CODE,
  DEV_CONTROL_SHELL_RESTART_EXIT_CODE,
  DEV_CONTROL_SOCKET_ENV,
  createDevControlHandlers,
  createDevControlUiBridge,
  devControlSocketPath,
  ensureDevControlShim,
  serveDevControl,
  type DevControlServer,
  type DevControlUiBridge,
} from '../dev-control'
import { createRuntimeRegistrar } from './runtime-registrations'
import {
  createChannelGateway,
  type ChannelGateway,
  type SocketData,
} from '../dev-runtime/channel/server'
import { createDevRuntimeHost, type DevRuntimeHost } from '../dev-runtime'
import { createCarryOver } from '../dev-runtime/carry-over'
import { createClientOnlyDevRuntime } from '../dev-runtime/client-only'
import { createRemoteChildReader } from '../dev-runtime/project-session/remote-child-reader'
import { harnessFamilySpecs } from '../dev-runtime/discovery/families'
import { createLocalExecutableDiscoverySource } from '../dev-runtime/discovery/source'
import { importLoginShellPath } from '../dev-runtime/discovery/login-path'
import { createCappedCommandRunner } from '../dev-runtime/resources/capped-command'
import { withLinuxProcAnswers } from '../dev-runtime/resources/linux-proc-ports'
import {
  createHarnessRunNotificationPublisher,
  type RunNotificationPublisher,
} from '../notifications/harness-run-notifications'
import {
  createDesktopNotices,
  createNoticeOpens,
  DESKTOP_NOTICE_OPEN_EVENT,
} from '../notifications/desktop-notices'
import { announceAgentUpdate, createHeldWaits, heldRun } from '../notifications/held-waits'
import { requestNativeAskpassNotification } from '../notifications/askpass-notifications'
import { installForegroundNotificationPresenter } from '../mac-permissions-native'
import {
  chimesWithoutNotification,
  createCompletionSoundPlayer,
  deliverRunNotification,
} from '../notifications/completion-sound'
import {
  readNotificationPreferences,
  readNotificationPreferenceValues,
} from '../notifications/notification-preferences'
import { openActivityLedger, type ActivityLedger } from '../notifications/activity-ledger'
import {
  createActivityDelivery,
  harnessRunActivityEvent,
  runtimeScopeKey,
} from '../notifications/activity-delivery'
import { createNativeActivityDestination } from '../notifications/native-activity-destination'
import { createPhoneActivityDestination } from '../notifications/phone-activity-destination'
import { createNotificationPermission } from '../notifications/notification-permission'
import { createFileStreamRelay, FILE_STREAM_RELAY_EVENT } from '../dev-runtime/stream-relay'
import { createOwnerApprovalVerifier } from '../dev-runtime/authority'
import {
  loadPackagedManifestForEntry,
  resolvePackagedComponents,
} from '../../scripts/packaged-install'
import { createProcessAdapter } from '../supervision/process-adapter'
import type { SupervisionAdapter, SupervisionEvent } from '../supervision/supervisor'
import {
  createUnavailableVaultKeyStore,
  isUnavailableCredentialStoreError,
  resolveBootCredentialStore,
  UNAVAILABLE_CREDENTIAL_STORE_REASON,
} from './boot-credential-store'
import { createAppFocus } from '../app-focus'
import { appIconToApplyAtStart, createAppIconApplier } from '../app-icon'
import { createNativeDockIcon } from '../dock-icon-native'
import { createShellVoice } from '../voice'
import { createAppRelaunch } from '../app-relaunch'
import {
  activateRunningInstance,
  instanceSocketPath,
  serveInstanceActivation,
} from '../single-instance'
import {
  createOpenUrlSource,
  launchUrl,
  registerLinuxUrlScheme,
  registerWindowsUrlScheme,
  withOpenUrlSource,
} from '../url-scheme'
import { createPromptLinkInbox, DESKTOP_PROMPT_LINK_EVENT } from '../prompt-link-inbox'
import { appBundleFromExecutable, createLoginItem } from '../login-item'
import { createWindowOpacityHost, windowOpacityApplierFor } from '../window-opacity'
import { createNativeWindowOpacity, prepareSeeThroughWebView } from '../window-opacity-native'
import { showWebView2ProfileRetry, waitForWebView2WindowReady } from '../webview2-profile-lock'
import { desktopRendererFor } from '../desktop-renderer'
import { rendererStorageCarryOverWindowOptions } from '../renderer-storage-carryover'
import {
  nativeProfileMode,
  nativeSdkPartitionEvidence,
  nativeWindowProfileOptions,
} from '../native-profile-isolation'
import { reconcileSupervisionAtBoot } from './boot-supervision'
import {
  ACTIVE_DESKTOP_PROFILE,
  assertProfileDataDir,
  defaultDesktopDataDir,
  desktopDataDir,
  isolatedCredentialServiceName,
  readsHostSignIns,
} from '../desktop-profile'
import { createDesktopPreferencesStore } from '../desktop-preferences-store'
import {
  createPeerUsageSnapshots,
  createUsageLimitsHost,
  RETIRED_USAGE_KEYS,
  defaultKeychainHas,
  runProviderCli,
  USAGE_LIMIT_PROVIDERS,
} from '../usage-limits'
import { runGeminiSignIn } from '../gemini-sign-in'
import {
  createProviderProfiles,
  findProviderCli,
  geminiAccountIdentity,
  geminiOauthCredsPath,
} from '../provider-profiles'
import { RUN_ACTIVE_STATES } from '../dev-runtime/harness/status'
import { createAppCoreHost } from '../herdr-core'
import { shippedCcusageDir } from '../ccusage/install'
import { CORTANA_ADD_ON_DEFAULT_PORT, createCortanaAddOnHost } from '../cortana-add-on/host'
import {
  installShellExit,
  killAfterQuit,
  type QuitEvents,
  stopAppLauncher,
  stopDesktopOwnedProcesses,
} from '../shell-exit'
import {
  DEVELOPER_WINDOW_UP_LINE,
  developerLaunchHandoff,
  requestDeveloperStart,
} from '../developer-handoff'
import {
  createDeviceLocalAgent,
  EXTERNAL_AGENT_REPLIES_WAITING_EVENT,
  LOCAL_CONVERSATION_CHANGED_EVENT,
} from '../local-agent'
import { createExternalAgentSecrets } from '../local-agent/external-agent-secrets'
import {
  createMessagingTokenStore,
  MESSAGING_TOKENS_ACCOUNT,
} from '../local-agent/messaging/token-store'
import { localActivityScopeKey } from '../local-agent/service'
import { requestLocalServeInvite } from '../cli/direct'
import { cliDataDir } from '../cli/state'
import { createDeviceDirectMachines } from '../pi-device/direct-machines'
import { createPairedRoamTurns } from '../pi-device/direct-roam'
import { createLocalProjectAuthorization } from '../local-agent/projects'
import { createProjectConversationAuthorization } from '../local-agent/project-conversations'
import {
  createPiDeviceManager,
  developerPiHostBundlePath,
  packagedPiHostBundlePath,
  resolvePiHostBundle,
} from '../pi-device'
import {
  assertFreshRoamQualificationProfile,
  roamQualificationAllowsInvoke,
  selectDesktopAgentOwner,
} from '../pi-device/desktop-agent-owner'
import { createRoamRoutes } from '../local-agent/roam-routes'
import { createRoamTurns, type RoamTurns } from '../local-agent/roam-turns'
import { placeRoamBridge, shippedRoamBridge } from '../pi-device/roam-bridge-file'
import { createDesktopRoamHost } from '../pi-device/roam-desktop-host'
import { openDesktopRoamReadPilot } from '../pi-device/roam-desktop-read-pilot'
import { createRoamChats } from '../pi-device/roam-chats'
import type { RoamRelay } from '../pi-device/roam-relay'
import { createRoamMachines } from '../pi-device/roam-machines'
import { createRoamMemory } from '../pi-device/roam-memory'
import { createRoamOwner, roamBegun, roamRight } from '../pi-device/roam-owner'
import { createRoamRuntime } from '../pi-device/roam-runtime-install'
import { createRoamToolQuestions } from '../pi-device/roam-tool-questions'
import { createRoamWorkspaceLaunch } from '../pi-device/roam-workspace-launch'
import { createRoamShellLifecycle } from '../pi-device/roam-shell-lifecycle'
import {
  loadPackagedRoamRelease,
  packagedRoamQualificationRequested,
} from '../pi-device/roam-packaged-release'
import { dataFolderPage, dataFolderProblem } from '../data-folder'
import { askToRetryPort } from '../port-busy'
import { createDeviceSyncSettings } from '../device-sync-settings'
import { createStdioAcpDriver } from '../dev-runtime/harness/acp-stdio-driver'
import {
  createClaudeStreamDriver,
  createFamilyDriver,
} from '../dev-runtime/harness/claude-stream-driver'
import { createPiHostSwitch, piHostSwitchPath } from '../pi-device/host-switch'
import { createPiHostSpendCaps, piHostSpendCapPath } from '../pi-device/spend-cap'
import {
  spendCapAmount,
  type OctySpendCapUsd,
} from '../../../../../packages/types/src/octy-spend-cap'
import { handlePiHostSwitchRequest } from '../pi-device/local-credentials'
import { handlePiDeviceDecisionRequest } from '../pi-device/local-decisions'
import { createAutomationsHost } from '../pi-device/local-automations'
import { createStandingRulesHost } from '../pi-device/local-standing-rules'
import {
  createAutomationStepWorker,
  automationStepWorkerFile,
} from '../pi-device/automation-step-worker'
import { createRelayApprovalQueue } from '../pi-device/relay-approval-queue'
import { createSelfRelaySessions } from '../pi-device/self-relay-sessions'
import { idleUpdateCheckAllowed, nonessentialTrafficDisabled } from '../network-policy'
import { createSystemThemeHost } from '../system-theme'

// Opt-in boot timing (ADEA_STARTUP_TRACE=1): one stderr line per boot phase, in milliseconds
// since the process started, so a slow cold start can be attributed on the machine that has it.
const STARTUP_TRACE = process.env.ADEA_STARTUP_TRACE === '1'
function startupMark(phase: string): void {
  if (STARTUP_TRACE)
    console.error(`desktop shell: startup ${phase} ${Math.round(performance.now())}ms`)
}
startupMark('modules-loaded')
const roamQualificationRequested = packagedRoamQualificationRequested()
// The developer app's bundle started on its own (a pinned Dock icon, Finder) has no dev server to
// load: hand the launch to the installed launcher, which starts the dev server and this bundle.
const developerHandoff = roamQualificationRequested
  ? undefined
  : developerLaunchHandoff({
      platform: process.platform,
      execPath: process.execPath,
      env: process.env,
    })
if (developerHandoff) {
  // A runner that is already starting will start this bundle itself, with its dev server.
  const starting = Bun.spawnSync(['pgrep', '-f', 'apps/desktop/scripts/live.ts'], {
    stdout: 'ignore',
    stderr: 'ignore',
  })
  // The launcher is told to start the app: by the time it looks, this process may still be
  // exiting, and a launcher that took it for the app's window would focus it and start nothing.
  if (starting.exitCode !== 0) requestDeveloperStart()
  const opened =
    starting.exitCode === 0
      ? starting
      : Bun.spawnSync(['open', '-b', developerHandoff], { stdout: 'ignore', stderr: 'ignore' })
  console.error(
    starting.exitCode === 0
      ? 'desktop shell: started without its dev server while the developer app is starting; leaving it to the runner'
      : opened.exitCode === 0
        ? `desktop shell: started without its dev server; handed the launch to ${developerHandoff}`
        : `desktop shell: started without its dev server and ${developerHandoff} is not installed; run \`bun run desktop:live:install --main\` in the checkout`
  )
  stopAppLauncher(process.execPath, process.ppid)
  process.exit(opened.exitCode === 0 ? 0 : 1)
}
// The window's first document and handshake requests, as the client reaches them.
const tracedRequests = new Set<string>()
function startupRequest(pathname: string): void {
  if (!STARTUP_TRACE) return
  const phase =
    pathname === '/' ? 'document-requested' : pathname === '/__adea/handshake' ? 'handshake' : ''
  if (phase && !tracedRequests.has(phase)) {
    tracedRequests.add(phase)
    startupMark(phase)
  }
}

// A named profile (ADEA_PROFILE, desktop-profile.ts) refuses to start on the default data directory.
assertProfileDataDir(ACTIVE_DESKTOP_PROFILE)
// ADEA_DATA_DIR, else the platform's per-user data directory (desktop-profile.ts), the same
// formula the browser engine uses for lane profiles.
const DATA_DIR = desktopDataDir()
// Console plus `<data dir>/logs/shell.log`: a packaged app's stdout is /dev/null (#267).
const shellLog = createShellLog(DATA_DIR)
// The packaged `adea://auth/callback` deep link (docs/specs/desktop-auth.md
// "The callback"): the scheme is registered declaratively in
// electrobun.config.ts and Electrobun delivers the OS URL through `open-url`.
// Subscribe at the top of the entry — before the boot's awaits — so a callback
// that lands during start-up is buffered rather than dropped; the receiver is
// attached below once the command surface and gateway exist.
// Linux has no open-url event: its URLs arrive from the registered handler through the instance
// socket (url-scheme.ts), or as a launch argument, and join the same channel.
const linuxOpenUrls = createOpenUrlSource()
const authCallbackChannel = roamQualificationRequested
  ? undefined
  : createDesktopAuthCallbackChannel(withOpenUrlSource(app, linuxOpenUrls))
// Before anything else reads the app tree: an update may be replacing it (update-launch.ts).
if (
  !roamQualificationRequested &&
  (await settleUpdateLaunch({
    entryDirectory: import.meta.dir,
    stateDirectory: join(DATA_DIR, 'desktop-state'),
    log: (line) => shellLog(`desktop shell: ${line}`),
  })) === 'exit'
) {
  stopAppLauncher(process.execPath, process.ppid)
  process.exit(0)
  // Electrobun's `process.exit` asks the native side to quit and returns: no window, server or
  // service below may open while it does.
  await new Promise<never>(() => {})
}

// The client is copied into the bundle (`electrobun.config.ts` build.copy), so
// the packaged app serves `Resources/app/client`. Running from the repo
// (`bun run shell:dev`) falls back to the web app's build output.
const CLIENT_ROOT =
  process.env.ADEA_CLIENT_ROOT ??
  (existsSync(join(import.meta.dir, '../client'))
    ? join(import.meta.dir, '../client')
    : join(import.meta.dir, '../../../../web/dist-desktop/client'))
// The developer app (`bun run desktop:live`): the UI comes from a Vite dev server
// instead of the built client. Refused for a release build.
const CLIENT_DEV_ORIGIN = resolveClientDevOrigin(
  process.env.ADEA_CLIENT_DEV_URL,
  isReleaseDesktopBuild(CLIENT_ROOT)
)
if (roamQualificationRequested) {
  assertFreshRoamQualificationProfile(ACTIVE_DESKTOP_PROFILE, DATA_DIR, defaultDesktopDataDir())
  if (process.env.ADEA_CLIENT_ROOT || process.env.ADEA_CLIENT_DEV_URL)
    throw new Error('Roam qualification requires the bundled client')
}
const savedDesktopPreferences = createDesktopPreferencesStore(join(DATA_DIR, 'desktop-state'))
const launchMode = process.env.ADEA_DESKTOP_CLIENT_ONLY
const requestedClientOnly =
  launchMode === '1' ||
  (launchMode !== '0' &&
    (savedDesktopPreferences.load() as { desktopClientOnly?: unknown } | null)
      ?.desktopClientOnly === true)
const agentOwner = selectDesktopAgentOwner({
  clientOnly: requestedClientOnly,
  roamQualificationRequested,
})
const roamQualification = roamQualificationRequested ? await loadPackagedRoamRelease() : undefined
if (roamQualificationRequested && !roamQualification)
  throw new Error('Roam qualification package unavailable')
// This nonshipping shell must not start legacy local services (including Herdr and app sidecars).
// The ordinary Dev View and the existing client-only preference retain their normal meaning.
const clientOnly = requestedClientOnly || agentOwner === 'roam'
shellLog(`desktop shell: agent owner ${agentOwner}`)
// A Dock or Finder launch has launchd's bare PATH; add the login shell's so installed harnesses and
// the runtimes they need (node, bun, python) are found. Discovery waits for it
// before scanning, and apps' sidecars before they start.
const loginShellPathImport =
  agentOwner === 'roam' ? Promise.resolve() : importLoginShellPath(process.env)
const PORT = Number(process.env.ADEA_SHELL_PORT ?? installerQualificationPort() ?? 4789)

/**
 * The loopback port the framework's installer qualification assigns on a
 * disposable GitHub-hosted runner (the release-assets workflow launches the
 * installed app with only its own environment). Never set elsewhere.
 */
function installerQualificationPort(): string | undefined {
  const env = process.env
  if (
    env.CI !== 'true' ||
    env.GITHUB_ACTIONS !== 'true' ||
    env.RUNNER_ENVIRONMENT !== 'github-hosted' ||
    !env.FRAMEWORK_CI_ORIGIN
  )
    return undefined
  const match = /^http:\/\/127\.0\.0\.1:([1-9]\d{3,4})$/.exec(env.FRAMEWORK_CI_ORIGIN)
  return match?.[1]
}
const nativeAcceptanceProfile = nativeProfileMode({
  environment: process.env,
  platform: process.platform,
  darwinRelease: process.platform === 'darwin' ? (await import('node:os')).release() : '',
})
if (agentOwner === 'roam' && !nativeAcceptanceProfile)
  throw new Error('Roam qualification requires an isolated native browser profile')
const SHELL_ORIGIN = `http://127.0.0.1:${PORT}`

// macOS delivers the standard key equivalents (copy, paste, quit, hide) through
// the application menu; without one the window has none of them.
installStandardApplicationMenu({
  applicationMenu: ApplicationMenu,
  name: 'ADEA',
  platform: process.platform,
  variant: menuVariantFrom(process.env.ADEA_MENU_VARIANT),
  log: (line) => console.error(`desktop shell: ${line}`),
  // Settings… (diagnostic variants only) is the page's: tell it to open Settings, after the native
  // menu callback has returned.
  onAction: menuActionHandler({
    publish: (event, payload) => gateway.publish(event, payload),
    log: (line) => console.error(`desktop shell: ${line}`),
  }),
})
// The native window is created at the end of this module. A callback that
// arrives before then still reaches the handoff; the reveal is best effort
// once the window exists.
let desktopShellWindow: BrowserWindow | undefined
function presentDesktopShellWindow(): void {
  try {
    if (desktopShellWindow) bringWindowForward(desktopShellWindow)
  } catch {
    /* the window may already be gone; the queued handoff still stands */
  }
}

// The window starts here, before the credential store, the updater and the Dev Runtime host:
// the browser engine takes a second or more to start and request its first document, and the
// rest of the boot runs in that time. The loopback server binds now so the window has an origin
// to load. Until the boot below has finished (bootComplete, at the end of this module) it sends
// only the client's built files (createBootClient) and holds every other request.
let bootComplete: () => void = () => {}
const bootReady = new Promise<void>((resolve) => {
  bootComplete = resolve
})
let booted = false
// The gateway exists before the Dev Runtime host does: from then on the page can run its own code,
// up to its first call to the shell.
let gatewayComplete: () => void = () => {}
const gatewayReady = new Promise<void>((resolve) => {
  gatewayComplete = resolve
})
const bootClient = createBootClient({
  clientRoot: CLIENT_ROOT,
  ready: gatewayReady,
  isWindowDocument: shouldInjectBootstrap,
  launchScript: () => launchScript(gateway.bootstrapToken()),
})
// Electrobun activates a BrowserWindow by default. Focus events keep this
// presentation signal current without polling or querying the OS.
const appFocus = createAppFocus({
  initial: 'main',
  onFocus: () => {
    windowOpacity.setFocused(true)
    windowEventRate.setFocused(true)
    // A session waiting on this machine's approval shows as soon as the person is back (adea#292).
    wakeRelayApprovals()
  },
  onLeave: () => {
    heldWaits.windowLeft()
    windowOpacity.setFocused(false)
    windowEventRate.setFocused(false)
  },
})
// Waits not seen while ADEA was in front, told once it is left.
const heldWaits = createHeldWaits({ windowFocused: appFocus.isFocused })
/** The Agent conversation each window shows, by window id. */
const conversationsOnScreen = new Map<string, string>()
// The ADEA window used last: `main` or a pop-out's id (app-windows.ts). A window capture goes there.
let lastFocusedAppWindow = 'main'
// Set once the Pi device manager exists; the window can be focused before it does.
let wakeRelayApprovals: () => void = () => undefined
let qualificationQuitRequested = false
let requestQualificationQuit: () => void = () => {
  qualificationQuitRequested = true
}

// A second launch on Linux (single-instance.ts) shows the running window and stops here, before
// it binds anything or starts any part of the boot.
const instanceSocket = instanceSocketPath(DATA_DIR)
// The sign-in callback's scheme: `adea-dev` for the developer app, `adea` for a release build.
const AUTH_CALLBACK_SCHEME = new URL(
  desktopAuthCallbackUrl(isDeveloperApp() && !isReleaseDesktopBuild(CLIENT_ROOT))
).protocol.slice(0, -1)
// A launch the desktop started to open the callback (Linux) carries it as an argument.
const launchOpenUrl = instanceSocket ? launchUrl(AUTH_CALLBACK_SCHEME) : undefined
// A link opened once must not come back in a program Adea starts.
delete process.env.ADEA_LAUNCH_URL
if (instanceSocket && (await activateRunningInstance(instanceSocket, undefined, launchOpenUrl))) {
  shellLog('desktop shell: Adea is already running; showed its window instead of starting again')
  process.exit(0)
}

// A full disk or a folder this account may not write stops every store below. The window says so
// (data-folder.ts), and the boot goes on once it is put right.
let folderProblem = dataFolderProblem(DATA_DIR)

// The post-update relaunch can race the old bundle's socket release, so the
// bind is retried for a bounded window instead of dying inside the launcher.
let server: ReturnType<typeof Bun.serve> | undefined
for (let attempt = 0; !server; attempt++) {
  if (attempt === 30) {
    shellLog(`desktop shell: could not bind http://127.0.0.1:${PORT}`)
    if (!(await askToRetryPort(PORT, (box) => Utils.showMessageBox(box)))) process.exit(1)
    attempt = 0
  }
  if (attempt > 0) {
    await new Promise((resolve) => setTimeout(resolve, 1_000))
  }
  try {
    server = Bun.serve<SocketData>({
      hostname: '127.0.0.1',
      port: PORT,
      async fetch(request, bunServer) {
        const url = new URL(request.url)
        startupRequest(url.pathname)
        if (folderProblem)
          return request.headers.get('sec-fetch-dest') === 'document'
            ? dataFolderPage(folderProblem)
            : new Response(null, { status: 503 })
        try {
          // The server and window start before the rest of the boot (see bootReady). The client's
          // built files need none of it; every route below needs the composed shell.
          if (!CLIENT_DEV_ORIGIN && (!booted || url.pathname === BOOT_LAUNCH_PATH)) {
            // The document's launch script waits for the boot, which can outlast the idle timeout.
            bunServer.timeout(request, 120)
            const early = await bootClient(request)
            if (early) return allowOpaqueFrame(request, early)
          }
          await (url.pathname === '/__adea/bridge.js' ? gatewayReady : bootReady)
          // Everything under /__adea/* — bridge script, guarded invoke,
          // handshake, events, and the authenticated full-duplex channel —
          // is the M10 boundary's surface.
          if (url.pathname.startsWith('/__adea/')) {
            const idleTimeout = shellRouteIdleTimeoutSeconds(url.pathname)
            if (idleTimeout !== undefined) bunServer.timeout(request, idleTimeout)
            const response = await gateway.handle(request, (req, data) =>
              bunServer.upgrade(req, { data })
            )
            // The opt-in startup trace records the real renderer reaching the authorized bridge,
            // not just requesting its route. Never look at or log the returned credentials.
            if (
              STARTUP_TRACE &&
              url.pathname === '/__adea/handshake' &&
              request.method === 'POST' &&
              request.headers.get('sec-fetch-site') === 'same-origin' &&
              response.ok &&
              !tracedRequests.has('renderer-bridge-ready')
            ) {
              tracedRequests.add('renderer-bridge-ready')
              shellLog(
                `desktop shell: startup renderer-bridge-ready ${Math.round(performance.now())}ms`
              )
            }
            // After a successful upgrade Bun discards any response; a 101
            // Response is only the fallthrough for a failed upgrade.
            return response
          }
          // The client's cloud traffic rides the same-origin proxy; the cloud's
          // desktop lane sees the trusted shell origin on every forwarded call.
          if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
            if (agentOwner === 'roam')
              return Response.json({ code: 'roam_qualification_local_only' }, { status: 503 })
            bunServer.timeout(request, proxyIdleTimeoutSeconds(request))
            const cloud = (forwarded: Request) =>
              proxyCloudRequest(forwarded, CLOUD_ORIGIN, SHELL_ORIGIN)
            // The switch of this machine's Pi host is answered here, never by the cloud.
            const localContext = {
              host: () => piDevice?.localHost(),
              control: piHostControl,
              signingPublicKey: () => piDevice?.signingPublicKey(),
              session: loadDesktopSession,
              cloud,
            }
            // Launch decisions are resolved by this machine's Control Plane, also never the cloud.
            const local =
              (await handlePiHostSwitchRequest(request, localContext)) ??
              (await handlePiDeviceDecisionRequest(request, localContext))
            return local ?? cloud(request)
          }
          // The qualification app has no App Library or remote catalog.
          if (
            agentOwner === 'roam' &&
            (url.pathname.startsWith(APP_ICON_ROUTE_PREFIX) ||
              url.pathname.startsWith(APP_ROUTE_PREFIX))
          )
            return Response.json({ code: 'roam_qualification_local_only' }, { status: 503 })
          // Catalog icons the App Library shows, checked against the hash their catalog pins.
          if (url.pathname.startsWith(APP_ICON_ROUTE_PREFIX))
            return await appPackages.serveIcon(url.pathname)
          // Installed App Library modules, verified file by file before they are served.
          if (url.pathname.startsWith(APP_ROUTE_PREFIX))
            return allowOpaqueFrame(request, appPackages.serve(url.pathname, SHELL_ORIGIN))
          // An app's frame never loads one of Adea's own pages.
          if (isFramedPageRequest(request, url.pathname)) return new Response(null, { status: 404 })
          // Home's looping backgrounds, which a release build downloads when one is first shown.
          if (!CLIENT_DEV_ORIGIN && request.method === 'GET' && homeScenes.handles(url.pathname)) {
            if (agentOwner === 'roam')
              return Response.json({ code: 'roam_qualification_local_only' }, { status: 503 })
            bunServer.timeout(request, HOME_SCENE_TIMEOUT_MS / 1000 + 30)
            return await homeScenes.serve(url.pathname)
          }
          // Adea's modules, styles and fonts, which an app's frame (opaque origin) may also load.
          const client = async () => {
            if (CLIENT_DEV_ORIGIN) {
              // Vite compiles on first request, which can outlast the default idle timeout.
              bunServer.timeout(request, 120)
              return proxyClientDevRequest(request, CLIENT_DEV_ORIGIN, injectBridge)
            }
            return serveDesktopClient(request, CLIENT_ROOT, injectBridge)
          }
          return allowOpaqueFrame(request, await client())
        } catch {
          return new Response(null, { status: 500 })
        }
      },
      websocket: {
        open: (socket) => gateway.websockets.open(socket),
        message: (socket, message) => gateway.websockets.message(socket, message),
        close: (socket) => gateway.websockets.close(socket),
      },
    })
  } catch {
    // The port was still held; the loop retries.
  }
}
startupMark('server-bound')
// Window Opacity layers the page on Windows: WebView2 must create its view without a background.
if (desktopRendererFor(process.platform) === 'native') prepareSeeThroughWebView(process.platform)
// A relaunch right after a quit must wait for the previous WebView2 to let go of the profile, or
// the window stays blank (webview2-profile-lock.ts).
if (process.platform === 'win32' && desktopRendererFor(process.platform) === 'native') {
  const ready = await waitForWebView2WindowReady({
    report: (profile) => {
      if (profile.waitedMs > 0)
        shellLog(
          `desktop shell: waited ${profile.waitedMs} ms for the previous WebView2 (${profile.outcome})`
        )
    },
    confirmRetry: showWebView2ProfileRetry,
  })
  if (!ready) {
    shellLog('desktop shell: cancelled launch while the previous WebView2 profile was busy')
    server.stop(true)
    process.exit(0)
  }
}
// Electrobun registers the window as a constructor side effect. Keep the
// reference only to observe native focus; this signal suppresses presentation
// notifications and never grants session input ownership.
// Electrobun's BrowserWindow does not forward `partition` to its view, so the
// acceptance profile's partition is applied while the window is constructed.
// Linux CEF (`SetAsChild`): forward outer X11 FocusIn to CEF's child window so Hyprland hover focus works.
const linuxCefFocus = createLinuxCefFocusForwarder(
  typeof Reflect.get(BrowserWindow.prototype, 'setTitle') === 'function' &&
    typeof Reflect.get(BrowserWindow.prototype, 'show') === 'function'
    ? linuxX11FocusBackend({ renderer: desktopRendererFor(process.platform), log: shellLog })
    : undefined
)
const nativeWindow = constructPartitionedWindow({
  BrowserView,
  partition: nativeAcceptanceProfile?.partition,
  construct: () =>
    linuxCefFocus.construct(
      'main',
      'ADEA',
      (windowIdentity) =>
        new BrowserWindow({
          ...createWindowOptions({
            title: 'ADEA',
            url: `http://127.0.0.1:${PORT}/`,
            platform: process.platform,
            renderer: desktopRendererFor(process.platform),
            frame: mainWindowFrame(electrobunDisplays(electrobunBun)),
          }),
          ...nativeWindowProfileOptions(nativeAcceptanceProfile),
          ...rendererStorageCarryOverWindowOptions({
            stateDir: join(DATA_DIR, 'desktop-state'),
            renderer: desktopRendererFor(process.platform),
          }),
          ...windowIdentity,
        })
    ),
})
if (nativeAcceptanceProfile) {
  const view = nativeWindow.webview
  const sdkEvidence = nativeSdkPartitionEvidence({
    mode: nativeAcceptanceProfile,
    renderer: view.renderer,
    viewId: view.id,
    partition: view.partition,
  })
  console.info(`adea-installed-acceptance-sdk-partition-evidence ${JSON.stringify(sdkEvidence)}`)
  if (agentOwner === 'roam')
    shellLog('desktop shell: Roam qualification native browser partition acknowledged')
}
// Appearance › Window Opacity: the window fades (Linux) or the page is layered (macOS, Windows),
// at the person's pick or the desktop's own choice (Omarchy). Hyprland fades focused and unfocused
// windows itself; a layered page hears the window's focus below. A change is published once the
// gateway exists.
const windowOpacity = createWindowOpacityHost({
  platform: process.platform,
  env: process.env,
  home: homedir(),
  preferencesFile: join(DATA_DIR, 'desktop-state', 'preferences.json'),
  applier: windowOpacityApplierFor({
    platform: process.platform,
    env: process.env,
    pids: [process.pid],
    native:
      process.platform === 'linux'
        ? undefined
        : createNativeWindowOpacity(process.platform, (line) =>
            console.error(`desktop shell: ${line}`)
          ),
    log: (line) => console.error(`desktop shell: ${line}`),
  }),
  publish: (event, payload) => gateway.publish(event, payload),
  log: (line) => console.error(`desktop shell: ${line}`),
})
void windowOpacity.refresh()
// Linux and Windows: poll for events less often while no Adea window has the focus.
const windowEventRate = createWindowEventRate(electrobunWindowEventTimer(shellLog))
windowEventRate.setFocused(false)
nativeWindow.on('focus', () => {
  if (linuxCefFocus.shouldIgnoreFocus('main')) return
  linuxCefFocus.onWindowFocus('main')
  lastFocusedAppWindow = 'main'
  appFocus.focused('main')
})
nativeWindow.on('blur', () => {
  if (linuxCefFocus.shouldIgnoreBlur('main')) return
  appFocus.blurred('main')
})
// Expose the window to the deep-link receiver so a callback surfaces it.
desktopShellWindow = nativeWindow
// The main window closing ends the app's windows: pop-outs close too and reopen at the next start.
nativeWindow.on('close', () => {
  windowEventRate.dispose()
  linuxCefFocus.dispose()
  if (folderProblem) process.exit(0)
  if (agentOwner === 'roam') requestQualificationQuit()
  appWindows.closeAllForQuit()
})
startupMark('window-created')
if (folderProblem) {
  shellLog(`desktop shell: waiting for the data folder (${folderProblem.kind})`)
  while (folderProblem) {
    await Bun.sleep(2_000)
    folderProblem = dataFolderProblem(DATA_DIR)
  }
}
// The developer app's launcher keeps its progress window up until this line reaches its log.
if (process.env.ADEA_CLIENT_DEV_URL) console.error(DEVELOPER_WINDOW_UP_LINE)
// This shell owns the port now: later launches show this window instead of starting again.
const instanceActivation = instanceSocket
  ? serveInstanceActivation(instanceSocket, {
      activate: presentDesktopShellWindow,
      openUrl: (url) => linuxOpenUrls.emit(url),
      log: shellLog,
    })
  : undefined
if (launchOpenUrl) linuxOpenUrls.emit(launchOpenUrl)
if (process.platform === 'linux' && !instanceSocket) {
  shellLog('desktop shell: no instance socket for this data directory; sign-in cannot return here')
}
// Linux and Windows: make this app the desktop's handler for its sign-in callback scheme, so a
// browser that finishes sign-in returns to the app (Electrobun registers schemes on macOS only).
// A Flatpak's own menu entry is the handler: it starts Adea with the link, which hands it over above.
if (instanceSocket && agentOwner !== 'roam' && !inFlatpak()) {
  try {
    const launcher = join(
      dirname(process.execPath),
      process.platform === 'win32' ? 'launcher.exe' : 'launcher'
    )
    const registration =
      process.platform === 'win32'
        ? registerWindowsUrlScheme({
            scheme: AUTH_CALLBACK_SCHEME,
            name: 'ADEA',
            dataDir: DATA_DIR,
            socketPath: instanceSocket,
            bunPath: process.execPath,
            ...(existsSync(launcher) ? { launcher } : {}),
          })
        : registerLinuxUrlScheme({
            scheme: AUTH_CALLBACK_SCHEME,
            identifier: `dev.adea.desktop.${AUTH_CALLBACK_SCHEME}-${createHash('sha256').update(DATA_DIR).digest('hex').slice(0, 8)}`,
            name: 'ADEA',
            dataDir: DATA_DIR,
            socketPath: instanceSocket,
            bunPath: process.execPath,
            ...(existsSync(launcher) ? { launcher } : {}),
          })
    if (registration.changed) {
      shellLog(`desktop shell: registered the ${AUTH_CALLBACK_SCHEME}:// sign-in handler`)
    }
  } catch (error) {
    shellLog(
      `desktop shell: could not register the ${AUTH_CALLBACK_SCHEME}:// sign-in handler (${
        error instanceof Error && 'code' in error ? String(error.code) : 'write failed'
      })`
    )
  }
}

// The installer's retained payload tar is only for Electrobun's own delta
// updater, which Adea does not use (installer-archive.ts; updates go through
// the framework's desktop updater). Retire the one the
// installer wrote for this build; archives left by earlier installs are not
// this build's and stay put. Best effort and silent on skip.
if (agentOwner !== 'roam')
  retireInstallerArchive({
    resourcesDir: join(dirname(process.execPath), '..', 'Resources'),
    applicationSupportDir: join(process.env.HOME ?? '.', 'Library/Application Support'),
  })

// The packaged component manifest (M10 #185): when this process runs from the
// bundled .app layout, the packaging lane's strict install-location resolution
// loads the component manifest and the composition below constructs and holds
// the one supervision engine over it. A dev run (repo checkout) has no bundle,
// and a bundle whose manifest fails to load is degraded, not faked: the shell
// boots exactly as before — truthful-empty resource listings and typed
// `capability_unavailable` stops — never fabricated supervision state.
const packagedManifest = loadPackagedManifestForEntry(import.meta.dir)
// The cloud origin the loopback `/api` proxy forwards to: the one the client
// was built for, from the target record next to it (see cloud-proxy.ts).
const CLOUD_ORIGIN = resolveCloudOrigin(CLIENT_ROOT)
const homeScenes = createHomeScenes({
  clientRoot: CLIENT_ROOT,
  directory: join(DATA_DIR, 'home-scenes'),
  origin: CLOUD_ORIGIN,
})
// The sign-in callback this app receives. The developer app registers `adea-dev://`
// (electrobun.config.ts), so its sign-in never lands in an installed Adea. A release
// build always uses `adea://`.
const AUTH_CALLBACK_URL = desktopAuthCallbackUrl(
  isDeveloperApp() && !isReleaseDesktopBuild(CLIENT_ROOT)
)
if (!packagedManifest.ok && packagedManifest.appBundle) {
  console.error(
    `desktop shell: the packaged component manifest failed to load (${packagedManifest.reason}); the local stack runs without supervision`
  )
}

// The packaged supervision engine's process adapter, over the commands the
// bundle resolves; a repo dev run has no bundle and so no engine adapter.
let supervisionAdapter: SupervisionAdapter | undefined
if (packagedManifest.ok) {
  try {
    const packaged = resolvePackagedComponents(packagedManifest.appBundle)
    supervisionAdapter = createProcessAdapter(packaged.commands(DATA_DIR))
  } catch (error) {
    console.error(
      `desktop shell: the packaged components could not be resolved (${error instanceof Error ? error.message : String(error)}); the local stack runs without supervision`
    )
  }
}

// Herdr Core is the only terminal execution backend. The host connects to the
// app's own Core session (starting it when none runs), keeps a live mirror of
// its terminals, and reconnects when the connection drops; the terminals
// themselves live in Core and outlive this process.
const coreHost = clientOnly
  ? undefined
  : createAppCoreHost({
      entryDir: import.meta.dir,
      env: process.env,
      // The developer app is built again at each start, over the folder it runs from.
      ...(process.platform === 'win32' && isDeveloperApp() && !isReleaseDesktopBuild(CLIENT_ROOT)
        ? { copyRoot: join(DATA_DIR, 'herdr-core') }
        : {}),
    })
coreHost?.onState((state) => {
  if (state.status === 'unavailable')
    console.error(`desktop shell: Herdr Core is unavailable (${state.kind}: ${state.message})`)
})

// The durable, single-use owner-approval authority. Constructed first so the
// composition cannot exist without it: vault, root, and grant authorities
// refuse to build when the verifier is missing (fail-open remediation).
const approvalVerifier = createOwnerApprovalVerifier({ dataDir: DATA_DIR })

const APP_SECRETS_SERVICE = isolatedCredentialServiceName(
  APP_SECRET_SERVICE,
  ACTIVE_DESKTOP_PROFILE
)
// Resolve the vault key once at application startup. The async Bun.secrets
// probe returns the existing synchronous key-store contract to the composition
// graph; unsupported packaged Bun versions retain the legacy `security` path.
// Migration never deletes the legacy slot and fails closed on any ambiguous
// native-store result, so a runtime upgrade cannot fabricate a replacement key.
// The boot-time credential store. When the OS credential store cannot answer
// — no default keychain, a locked keychain, an authorization the operator has
// not granted — the application still boots, with a store that fails closed:
// the vault refuses every operation instead of the shell dying with an
// unhandled rejection before its window exists. The reason is fixed and
// secret-free (see boot-credential-store.ts).
const bootCredentialStore =
  agentOwner === 'roam'
    ? {
        store: createUnavailableVaultKeyStore(),
        degraded: true,
        reason: UNAVAILABLE_CREDENTIAL_STORE_REASON,
        problem: null,
      }
    : await resolveBootCredentialStore({
        runtimeVersion: Bun.version,
        namedSecretServices: [APP_SECRETS_SERVICE, APP_SOURCE_TOKEN_SERVICE],
      })
startupMark('credential-store')
const credentialStore = bootCredentialStore.store
if (bootCredentialStore.degraded) {
  console.error(
    `desktop shell: the OS credential store is unavailable (${bootCredentialStore.reason}${bootCredentialStore.problem ? `: ${bootCredentialStore.problem}` : ''}); the Dev Runtime vault fails closed`
  )
}

let host: Partial<DevRuntimeHost> | undefined
// Set when the host could not read its own stores; the window names it.
let runtimeDataProblem: LocalDataProblem | undefined
const fullDiskRetry = createFullDiskRetry({
  directory: join(DATA_DIR, 'dev-runtime'),
  compose: () => {
    recomposeHost()
    if (host) queueBootSteps()
  },
})
let workspaceCleanup: WorkspaceCleanup | undefined
let notificationPublisher: RunNotificationPublisher | undefined

// The authenticated scope authority: the verified (account, workspace,
// runtime node) binding plus bounded-TTL runtime-node eligibility.
const identityVerifier =
  agentOwner === 'roam'
    ? {
        verifySession: async () => refuseRoamQualificationCredential(),
        verifyNodeEligibility: async () => refuseRoamQualificationCredential(),
      }
    : createCloudIdentityVerifier({
        cloudOrigin: CLOUD_ORIGIN,
        shellOrigin: SHELL_ORIGIN,
      })
// The one auth store: the client saves its signed-in session through the command surface into the
// Keychain, and every identity consumer reads it back through this same loader. No session is local
// mode; a Keychain failure fails closed.
// macOS keeps it in the Keychain; Linux and Windows in the Secret Service / Credential Manager.
// Keyring problems go to the shell log: a sign-in that silently fell back to a guest workspace
// left no trace on Windows, where the console is not captured.
// The accountless qualification never even queries the operator's native credential
// store. Its deliberately empty port cannot be used for sign-in or credential mutation.
function refuseRoamQualificationCredential(): never {
  throw new Error('credential access unavailable in Roam qualification')
}
const accountlessQualificationKeychain = (): DesktopAuthKeychainPort & { problem: null } => ({
  get: () => undefined,
  set: refuseRoamQualificationCredential,
  delete: refuseRoamQualificationCredential,
  problem: null,
})
// Chat-app bot tokens: one Keychain item per binding on macOS; on Linux one Secret Service item
// holding them all (token-store.ts), since Bun.secrets reads only accounts declared at boot. Windows
// stays off: Credential Manager caps an item at 2.5 KB, which eight Slack bindings can pass. Without
// a store the gateway is off and the Channels rows say this computer is not supported.
const messagingService = isolatedCredentialServiceName(
  'com.adea.desktop.messaging',
  ACTIVE_DESKTOP_PROFILE
)
async function createLegacyMessagingSecrets() {
  return process.platform === 'darwin'
    ? createSystemKeychainPort({ service: messagingService })
    : process.platform === 'linux'
      ? await createPlatformKeychainPort({
          service: messagingService,
          accounts: [MESSAGING_TOKENS_ACCOUNT],
          keyringProblem: bootCredentialStore.problem,
          onWriteFailure: (problem) =>
            shellLog(`desktop shell: the OS keyring refused a messaging token write (${problem})`),
        }).then((port) => {
          if (port.problem === null) return createMessagingTokenStore(port)
          shellLog(
            `desktop shell: messaging is off, the OS keyring is unavailable (${port.problem})`
          )
          return undefined
        })
      : undefined
}
function openUsageLimitKeys() {
  return createPlatformKeychainPort({
    service: isolatedCredentialServiceName('com.adea.usage-limits', ACTIVE_DESKTOP_PROFILE),
    // The retired ones only so their leftover secrets can be deleted below.
    accounts: [...USAGE_LIMIT_PROVIDERS, ...RETIRED_USAGE_KEYS],
    keyringProblem: bootCredentialStore.problem,
    onWriteFailure: (problem) =>
      shellLog(`desktop shell: the OS keyring refused a usage key write (${problem})`),
  })
}
// Opened here, beside the sign-in store below, so the OS keyring answers for all of them at the same
// time; each is awaited where it is used.
const openingUsageLimitKeys = agentOwner === 'roam' ? undefined : openUsageLimitKeys()
const openingMessagingSecrets = agentOwner === 'roam' ? undefined : createLegacyMessagingSecrets()
// The keys of links to agents that live with a provider (a Grok Bot, an OpenAI dot).
const openingExternalAgentSecrets =
  agentOwner === 'roam'
    ? undefined
    : createExternalAgentSecrets(
        isolatedCredentialServiceName('com.adea.desktop.external-agents', ACTIVE_DESKTOP_PROFILE),
        shellLog,
        bootCredentialStore.problem
      )
const authKeychain =
  agentOwner === 'roam'
    ? accountlessQualificationKeychain()
    : await createPlatformKeychainPort({
        keyringProblem: bootCredentialStore.problem,
        onWriteFailure: (problem) =>
          shellLog(`desktop shell: the OS keyring refused a sign-in write (${problem})`),
      })
if (authKeychain.problem) {
  shellLog(`desktop shell: the OS keyring is unavailable for sign-in (${authKeychain.problem})`)
}
// Set once the Pi device manager exists: a saved, refreshed or cleared sign-in reaches its relay.
let onUserSessionWritten: (write: UserSessionWrite) => void = () => undefined
const authStore = observeUserSessionWrites(
  createDesktopAuthStore({
    dataDir: DATA_DIR,
    port: authKeychain,
  }),
  (write) => onUserSessionWritten(write)
)
// Complete legacy migration before identity and Pi startup.
await prepareDesktopAuthStore(authStore)
shellLog(`desktop shell: ${describeSavedSignIn(() => authStore.loadUserSession())}`)
const loadDesktopSession = createDesktopSessionLoader(authStore)
// Every window's sign-in refresh runs here, so a page reload or a second window cannot lose the
// rotated credential and sign the app out on the next start.
const sessionRefresher =
  agentOwner === 'roam'
    ? undefined
    : createDesktopSessionRefresher({
        cloudOrigin: CLOUD_ORIGIN,
        shellOrigin: SHELL_ORIGIN,
        load: loadDesktopSession,
        save: (session) => authStore.saveUserSession(session),
        flushed: authStore.flushed,
        retryKey: (session) => deriveRefreshRetryKey(loadPiDeviceSeed(credentialStore), session),
      })
const identity = createDesktopIdentityAuthority({
  dataDir: DATA_DIR,
  verifier: identityVerifier,
  readSession: loadDesktopSession,
  carryWaits: (signedOut) =>
    !clientOnly && identity.personalWorkspaceId() !== undefined && carryOver.pending(signedOut),
})
shellLog(`desktop shell: starting with the ${identity.identityKind()} identity`)
const roamHost = roamQualification
  ? createDesktopRoamHost({ release: roamQualification.release, identity, clientOnly: false })
  : undefined
if (agentOwner === 'roam' && !roamHost)
  throw new Error('Roam qualification selected host unavailable')
const roamLifecycle = roamHost ? createRoamShellLifecycle(roamHost) : undefined
let roamReadPilot: Awaited<ReturnType<typeof openDesktopRoamReadPilot>>
let roamCompositionOpening: Promise<void> | undefined
let roamStopping = false
const presentedRuntimeSession = createPresentedRuntimeSession({
  currentScope: () => identity.currentScope(),
  resolveSession: (id) => host?.projectSession?.getSession(id),
})
// ADR 0012 workspace memory: ONE store serves the legacy `memory_*`
// commands and the Dev Runtime launch/proposal path, and both admit only the
// workspace the shell's own scope authority currently holds.
const memoryStore = createMemoryStore({
  contentDir: join(DATA_DIR, 'local-content'),
  key: () => loadDeviceKey(join(DATA_DIR, 'desktop-state', 'device.key')),
})
// Every sealed local store (workspace memory, follow-up queues) encrypts under this one device key.
// A Mac with no account has used none of them yet, so the key is minted at start: otherwise the
// first follow-up message would find no key and be refused.
try {
  mkdirSync(join(DATA_DIR, 'desktop-state'), { recursive: true, mode: 0o700 })
  loadDeviceKey(join(DATA_DIR, 'desktop-state', 'device.key'))
} catch (error) {
  console.error('desktop shell: the device key could not be prepared', error)
}
// The Dock icon colourway (Settings > Appearance). Electrobun has no setter for
// the icon image, so the shell sets it through AppKit itself (dock-icon-native.ts);
// a pick changes the Dock at once and is re-applied here at every start.
const applyAppIcon = createAppIconApplier({
  iconsDir: existsSync(join(import.meta.dir, '../app-icons'))
    ? join(import.meta.dir, '../app-icons')
    : join(import.meta.dir, '../../resources/app-icons'),
  platform: process.platform,
  native: createNativeDockIcon(),
})
const startAppIcon = appIconToApplyAtStart(DATA_DIR)
if (startAppIcon) void applyAppIcon(startAppIcon)
// The version Electrobun recorded in the bundle: the release version for a
// release build, the package version otherwise.
let APP_VERSION = process.env.ADEA_APP_VERSION ?? desktopPackage.version
if (!process.env.ADEA_APP_VERSION) {
  try {
    APP_VERSION = readPackagedVersion(import.meta.dir).version
  } catch {
    /* not running from a packaged bundle */
  }
}
/**
 * The installed changelog: the repository's release history, which
 * electrobun.config.ts copies next to the bundled main process. A missing or
 * unreadable file degrades to an empty changelog.
 */
function installedChangelog(entryDirectory: string): string {
  const path = join(entryDirectory, '..', 'CHANGELOG.md')
  try {
    return existsSync(path) ? readFileSync(path, 'utf8') : ''
  } catch {
    return ''
  }
}

// A choice of the retired dev channel moves to Daily before the updater reads it.
if (agentOwner !== 'roam') migrateRetiredUpdateChannel(join(DATA_DIR, 'desktop-state'))
const releasesUrl = 'https://github.com/AndrewM-F/adea/releases'
// An updater that cannot start must not stop the shell: it reports updates as
// unavailable for this run instead.
async function createShippingUpdater() {
  return await createDesktopUpdater({
    release: releaseConfig,
    repository: ADEA_REPOSITORY,
    releasesUrl,
    renderer: desktopRendererFor(process.platform),
    entryDirectory: import.meta.dir,
    dataDirectory: DATA_DIR,
    // The channel lives with the shell's other file-backed state (commands.ts).
    stateDirectory: join(DATA_DIR, 'desktop-state'),
    currentVersion: APP_VERSION,
    changelog: installedChangelog(import.meta.dir),
    // Where electrobun.config.ts ships the framework's update helper, under `Resources/app`.
    helperScript: 'update-helper.js',
    // Startup asks the release feed nothing: the idle check is opt-in (../network-policy.ts), and the
    // version dialog still checks when it is opened.
    checkWhenIdle: idleUpdateCheckAllowed(),
    quit: () => Utils.quit(),
    log: (line) => shellLog(`desktop shell: ${line}`),
  }).catch((error: unknown) => {
    shellLog(`desktop shell: updates unavailable: ${String(error)}`)
    return createUpdater({
      appName: releaseConfig.appName,
      repository: ADEA_REPOSITORY,
      releasesUrl,
      currentVersion: APP_VERSION,
      manager: null,
      restart: async () => {},
    })
  })
}
const updates =
  agentOwner === 'roam'
    ? createUpdater({
        appName: releaseConfig.appName,
        repository: ADEA_REPOSITORY,
        releasesUrl,
        currentVersion: APP_VERSION,
        manager: null,
        restart: async () => {},
      })
    : await createShippingUpdater()
// Members' sessions waiting for this machine's approval; the app window lists and answers them.
startupMark('updater')
const relayApprovals = createRelayApprovalQueue()
// A session approved before the window pinned the main machine is recognised from the keyring.
const selfRelaySessions = createSelfRelaySessions({
  approvedOwnSession: (sessionFingerprint) =>
    piDevice?.approvedOwnSession(sessionFingerprint) ?? Promise.resolve(null),
})
// The native open panel: directory-only, single selection. On macOS it runs outside the bun event
// loop so the shell keeps serving while it is open (#243).
const pickFolder = createFolderPicker({
  platform: process.platform,
  native: (request) =>
    Utils.openFileDialog({
      startingFolder: request.startingFolder ?? '~',
      canChooseFiles: false,
      canChooseDirectory: true,
      allowsMultipleSelection: false,
    }),
})
// Files for the terminal's agent toolbar: files only, several at once.
const pickFiles = createFilePicker({
  platform: process.platform,
  native: (request) =>
    Utils.openFileDialog({
      startingFolder: request.startingFolder ?? '~',
      canChooseFiles: true,
      canChooseDirectory: false,
      allowsMultipleSelection: true,
    }),
})
// Settings › Notifications › Completion sound: the chime for a turn that finished while the person
// was elsewhere, and the custom clip they can add from a file.
const completionSoundPlayer = createCompletionSoundPlayer({
  dataDir: DATA_DIR,
  pickFile: () => pickFiles({}),
})
// Background updates (adea#439): one persistent record per event and destination, so a replay
// after a reconnect or restart notifies nothing new. Opened on first use; a record that cannot open
// falls back to one kept in memory for this run, so notifications never stop the app.
let activityLedgerOpened: ActivityLedger | undefined
const activityLedger = new Proxy({} as ActivityLedger, {
  get(_target, key) {
    if (!activityLedgerOpened) {
      try {
        activityLedgerOpened = openActivityLedger(
          join(DATA_DIR, 'desktop-state', 'activity-deliveries.sqlite')
        )
      } catch {
        activityLedgerOpened = openActivityLedger(':memory:')
      }
    }
    return Reflect.get(activityLedgerOpened, key, activityLedgerOpened)
  },
})
// A click on a system notice opens the session or conversation it is about, held until the page
// takes it. On Linux `notify-send` runs for as long as its notice is up, for an hour at most.
const noticeOpens = createNoticeOpens({
  announce: () => gateway.publish(DESKTOP_NOTICE_OPEN_EVENT, null),
  present: () => presentDesktopShellWindow(),
  current: (target) => {
    if (target.kind === 'machines') return true
    if (!activityScopes().includes(target.scopeKey)) return false
    if (target.kind === 'conversation') return true
    const session = host?.projectSession?.getSession(target.runtimeSessionId)
    return session !== undefined && !session.archived
  },
})
const noticeCommands = new Set<Readonly<{ kill(): void }>>()
const desktopNotices = createDesktopNotices({
  platform: process.platform,
  api: Utils,
  run: createHostCommandRunner({ timeoutMs: 60 * 60_000, running: noticeCommands }),
  open: (target) => noticeOpens.open(target),
})
const nativeActivity = createNativeActivityDestination({
  api: () => desktopNotices,
  settings: () => readNotificationPreferences(DATA_DIR),
  playCompletion: (sound) => completionSoundPlayer.play(sound),
  permission: async () => (await notificationPermission.status()).state,
})
/** Adea as the signed-in person, or nothing while signed out. */
function signedInCloud() {
  const session = loadDesktopSession()
  if (!session) return undefined
  return async (method: string, path: string, body?: unknown, requestKey?: string) => {
    const response = await fetch(`${CLOUD_ORIGIN}${path}`, {
      method,
      headers: {
        accept: 'application/json',
        authorization: `Desktop ${session.credential}`,
        origin: SHELL_ORIGIN,
        'x-adea-client': 'desktop',
        'x-adea-desktop-session': session.sessionId,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(requestKey === undefined ? {} : { 'idempotency-key': requestKey }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    })
    return { status: response.status, body: await response.json().catch(() => null) }
  }
}
/** Authenticated push WebSocket to octy.ink for one external agent link, or undefined signed out. */
function signedInExternalAgentStream(connectionId: string) {
  const session = loadDesktopSession()
  if (!session) return undefined
  const wsOrigin = CLOUD_ORIGIN.replace(/^http/i, 'ws')
  const url = `${wsOrigin}/api/v1/account/external-agents/${encodeURIComponent(connectionId)}/replies/stream`
  // Bun's WebSocket constructor accepts custom headers as a second argument.
  return new (WebSocket as unknown as new (
    url: string,
    init: Readonly<{ headers: Record<string, string> }>
  ) => import('../local-agent/external-agents').ExternalAgentStreamSocket)(url, {
    headers: {
      authorization: `Desktop ${session.credential}`,
      origin: SHELL_ORIGIN,
      'x-adea-client': 'desktop',
      'x-adea-desktop-session': session.sessionId,
    },
  })
}
const phoneActivity = createPhoneActivityDestination({
  session: () => loadDesktopSession()?.sessionId,
  cloud: () => {
    const cloud = signedInCloud()
    return cloud && ((path, body) => cloud('POST', path, body))
  },
})
/** The accounts and workspaces this shell serves now. */
function activityScopes(): readonly string[] {
  const scopes = [runtimeScopeKey(identity.currentScope())]
  try {
    if (localAgent) scopes.push(localActivityScopeKey(localAgent.localWorkspaceId()))
  } catch {
    // The device identity is not readable yet: only the runtime scope is served.
  }
  return scopes
}
const activityDelivery = createActivityDelivery({
  ledger: activityLedger,
  destinations: () => [nativeActivity, phoneActivity],
  preferences: () => readNotificationPreferenceValues(DATA_DIR),
  scopes: activityScopes,
  // A conversation run was already checked against what is on screen; an agent's task or turn is
  // in front whenever ADEA is, where its message in the conversation already tells the person. A
  // question of a conversation that is not on screen is held before it comes here (held-waits.ts).
  foreground: (event) => event.source !== 'run' && appFocus.isFocused(),
  attended: appFocus.isFocused,
})
// Quiet hours end and the coalescing window passes on the clock: look once a minute, and at the
// OS permission too. Settled records older than 30 days are forgotten daily.
const ACTIVITY_RETENTION_MS = 30 * 24 * 60 * 60_000
let activityTicks = 0
setInterval(() => {
  try {
    void nativeActivity.minute()
    if (activityTicks % 1440 === 0) activityLedger.prune(Date.now() - ACTIVITY_RETENTION_MS)
    activityTicks++
    activityDelivery.flush()
  } catch {
    // Presentation never affects the shell.
  }
}, 60_000).unref?.()
// Settings › Cloud sync: the persisted switches (off by default) that the Pi device manager reads
// on every reconcile; `piDevice` is declared below and only reached once a command or reconcile
// runs.
const deviceSyncSettings = createDeviceSyncSettings({
  stateDir: join(DATA_DIR, 'desktop-state'),
  running: () => piDevice?.deviceSync(),
  signedIn: () => loadDesktopSession() !== null,
  reconcile: () => piDevice?.reconcile() ?? Promise.resolve('disabled' as const),
  erase: () => piDevice?.eraseDeviceSync() ?? Promise.resolve('not_running' as const),
})
// The opt-in Cortana App Library add-on (cortana-add-on/host.ts). Nothing runs unless the owner
// installed and activated it; an add-on left active resumes here, supervised as an optional
// component.
const cortanaAddOn = createCortanaAddOnHost({
  dataDir: DATA_DIR,
  appVersion: APP_VERSION,
  port: CORTANA_ADD_ON_DEFAULT_PORT,
})
// App Library installs (app-packages/host.ts): catalogs are read only when the Library opens or an
// action needs one; installed modules are served at /__apps/ below; sidecars stop on quit.
const appPackages = createAppPackagesHost({
  root: join(DATA_DIR, 'apps'),
  releaseBase: releaseConfig.releaseFeed.base,
  vault: credentialStore,
  secretService: APP_SECRETS_SERVICE,
  adeaVersion: APP_VERSION,
  envReady: loginShellPathImport,
  resolveProjectRoot: (projectId) => {
    try {
      return host?.roots?.validate({ scope: identity.currentScope(), bookmarkId: projectId })
        .canonicalRoot
    } catch {
      return undefined
    }
  },
  // Apps the owner or their agent writes in ~/.adea/apps install as their own and reload live.
  personalRoot: clientOnly ? null : defaultPersonalAppsRoot(),
  // `--safe-mode` (or ADEA_SAFE_MODE=1) starts with every app but ADEA's own off.
  safeMode: process.argv.includes('--safe-mode') || process.env.ADEA_SAFE_MODE === '1',
  publish: (event, payload) => gateway.publish(event, payload),
})
const stopPersonalAppsWatch = clientOnly ? () => undefined : appPackages.watchPersonal()
// Agents get installed apps' MCP servers without the apps being opened: those sidecars start a
// little after boot, unless background network is off (../network-policy.ts); then the first
// harness launch that asks starts them.
if (!clientOnly && !nonessentialTrafficDisabled())
  setTimeout(() => void appPackages.startMcpSidecars().catch(() => undefined), 5_000).unref?.()
// This machine's own conversations (local-agent/): the personal workspace's Agent view needs no
// account. `piDevice` is declared below; the host is only read once a command runs.
// Settings names why the Pi host is not serving.
// Before the first reconcile answers, the host is on its way up (it starts at boot, below).
// Settings › Machines › Octy turns the host off (and on again): off stops it and keeps it stopped,
// across restarts too, until the person turns it on.
const piHostSwitch = createPiHostSwitch(piHostSwitchPath(DATA_DIR))
// Settings › Octy › Who pays: each workspace's spend cap. The next reconcile restarts the host
// with it (pi-device/spend-cap.ts).
const piHostSpendCaps = createPiHostSpendCaps(piHostSpendCapPath(DATA_DIR))
const piHostControl = {
  status: () => (piDevice ? (piDevice.status() ?? 'host_starting') : 'disabled'),
  enabled: () => agentOwner === 'legacy' && piHostSwitch.enabled(),
  setEnabled: async (enabled: boolean) => {
    if (!piDevice) return 'disabled' as const
    piHostSwitch.setEnabled(enabled)
    return enabled ? piDevice.start() : piDevice.reconcile()
  },
  spendCapUsd: (workspaceId: string) => piHostSpendCaps.capUsd(workspaceId),
  setSpendCapUsd: async (workspaceId: string, capUsd: OctySpendCapUsd) => {
    if (!piDevice) return 'disabled' as const
    piHostSpendCaps.setCapUsd(workspaceId, capUsd)
    roamOwner?.limitChanged()
    return piDevice.reconcile()
  },
}
/** This computer's Pi Roam runs every agent of ADEA. The host above goes on with what Roam does not
 * do: automations, standing rules and phones. */
function createDesktopRoamOwner() {
  mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 })
  const dataDir = realpathSync(DATA_DIR)
  return createRoamOwner({
    dataDir,
    profile: ACTIVE_DESKTOP_PROFILE,
    runtime: createRoamRuntime({ dataDir }),
    bridge: (release) =>
      placeRoamBridge({ source: shippedRoamBridge(import.meta.dir), dataDir, release }),
    host: (release) => createDesktopRoamHost({ release, identity, clientOnly: false }),
    ...roamRight(identity, roamBegun(dataDir, shellLog)),
    // Groups of a workspace shared with others, by agents that only answer (roam-relay.ts).
    closed: () => {
      const home = identity.sharedWorkspace() ? identity.personalWorkspaceId() : undefined
      return home ? { scope: identity.currentScope(), home } : undefined
    },
    capUsd: (workspaceId) => spendCapAmount(piHostSpendCaps.capUsd(workspaceId)),
    // A shared workspace pays only while Adea's server gives a ticket for it.
    // How Roam reads the ticket has not been checked on Windows.
    paid:
      process.platform === 'win32'
        ? undefined
        : createRoamWorkspaceLaunch({
            dataDir,
            scope: () => (identity.sharedWorkspace() ? identity.currentScope() : undefined),
            cloud: signedInCloud,
            changed: () => void roamOwner?.apply(),
          }),
    log: shellLog,
  })
}
// Client-only, this computer runs no agents.
const roamOwner = agentOwner === 'legacy' && !clientOnly ? createDesktopRoamOwner() : undefined
/** The open account workspace's chats and groups on Pi Roam (roam-relay.ts). */
let signedInRoam: Readonly<{ workspaceId: string; relay: RoamRelay }> | undefined
const roamMemory = createRoamMemory({
  cortana: (workspaceId) => cortanaAddOn.access(workspaceId),
  // The computer's own workspace has its own memory, which an account's workspace never reads. There
  // the window tells ADEA's agents what they know, and what they propose goes back with the turn.
  device(workspaceId) {
    if (identity.currentScope().workspaceId !== workspaceId) return undefined
    if (identity.identityKind() === 'guest') return localAgent?.roamMemory
    if (signedInRoam?.workspaceId !== workspaceId) return undefined
    const { relay } = signedInRoam
    return {
      recall: () => Promise.reject(new Error('ROAM_MEMORY_TOLD_ALREADY')),
      async propose({ chatId, text, key }) {
        const conversation = roamChats?.conversationOf(chatId)
        const kept = conversation && (await relay.propose(conversation, { key, text }))
        return { status: kept ? 201 : 409 }
      },
    }
  },
  log: (code) => shellLog(`desktop shell: Pi Roam memory (${code})`),
})
const roamToolQuestions = createRoamToolQuestions({
  cloud: signedInCloud,
  workspace: () => (identity.sharedWorkspace() ? identity.currentScope().workspaceId : undefined),
})
/** The turns that this computer runs in Roam, in any workspace: a chat's own is where its agent's
 * tools ask the person. */
let deviceTurns: RoamTurns | undefined
let signedInTurns: Readonly<{ workspaceId: string; turns: RoamTurns }> | undefined
const roamMachines = createRoamMachines({
  machines: (workspaceId) => piDevice?.octyMachines(workspaceId),
  turn: (workspaceId, chatId) =>
    (signedInTurns?.workspaceId === workspaceId ? signedInTurns.turns.turnIn(chatId) : undefined) ??
    deviceTurns?.turnIn(chatId),
  conversationOf: (chatId) => roamChats?.conversationOf(chatId),
  rules: (workspaceId, profileId) => standingRules.call(workspaceId, 'list', { profileId }),
})
/** Every caller of Roam goes through here, so no chat starts without its memory. */
const roamChats = roamOwner
  ? createRoamChats({
      file: join(DATA_DIR, 'roam-chats.json'),
      session: roamOwner.session,
      current: () => identity.currentScope().workspaceId,
      memory: roamMemory,
      machines: roamMachines,
      log: (code) => shellLog(`desktop shell: Pi Roam chats (${code})`),
    })
  : undefined
const workspacePaused = (workspaceId: string) =>
  Boolean(workspaceCleanup?.isPaused({ ...identity.currentScope(), workspaceId }))
/** How long the boot waits on the Cortana add-on before starting the Pi host without its lane. */
const PI_HOST_BOOT_FALLBACK_MS = 15_000
// Machines paired directly (`adea serve --listen`): one store, shared by Settings › Machines and
// the local agent, which runs turns on the one the person chose.
// A two-way link offers the other machine a code from this machine's own `adea serve --listen`,
// when one runs here (adea#313).
const directMachines = createDeviceDirectMachines(
  DATA_DIR,
  credentialStore,
  clientOnly ? undefined : { reverseInvite: () => requestLocalServeInvite(cliDataDir()) }
)
const messagingSecrets = await openingMessagingSecrets
const externalAgentSecrets = await openingExternalAgentSecrets
function createLegacyLocalAgent() {
  return createDeviceLocalAgent({
    dataDir: DATA_DIR,
    credentialStore,
    trustedTaskWorkspaceId: () =>
      identity.identityKind() === 'cloud' ? undefined : identity.currentScope().workspaceId,
    ...(messagingSecrets ? { messagingSecrets } : {}),
    authorizeMessaging: (workspaceId) =>
      identity.currentScope().workspaceId === workspaceId &&
      !workspaceCleanup?.isPaused({ ...identity.currentScope(), workspaceId }),
    // The signed-in workspace this window is in. A credential store that fails throws, and then no
    // chat connection runs rather than another account's.
    signedInMessaging: () => {
      if (identity.identityKind() === 'guest') return undefined
      const session = loadDesktopSession()
      return session
        ? { workspaceId: identity.currentScope().workspaceId, sessionId: session.sessionId }
        : undefined
    },
    host: () => piDevice?.localHost(),
    hostControl: piHostControl,
    ...(roamOwner && roamChats
      ? {
          roam: createRoamRoutes({
            session: roamChats.session,
            host: roamOwner.control,
            here: true,
          }),
          roamHistory: () => roamChats.history,
        }
      : {}),
    // Client-only, no agent runs here: the turns go to a paired machine.
    roamTurns: {
      ...(deviceTurns = createRoamTurns({
        dir: join(DATA_DIR, 'roam-turns'),
        session: (id, given) => roamChats?.session(id, given),
        current: () => identity.currentScope().workspaceId,
        toolQuestions: roamToolQuestions,
        log: shellLog,
      })),
      available: () => {
        const now = roamOwner?.status()
        return now?.on === true && now.state === 'ready'
      },
      begin: () => void roamOwner?.control('begin'),
      paired: createPairedRoamTurns({
        machines: directMachines,
        dir: join(DATA_DIR, 'roam-turns-paired'),
        log: shellLog,
      }),
    },
    direct: directMachines,
    boundProjects: () => {
      const projects = host?.projectSession?.workspaceDeletionProjects() ?? []
      for (const project of projects) identity.assertCommandScope(project.scope)
      return projects
    },
    deviceHomeHistory: (scope) => {
      identity.assertCommandScope(scope)
      return {
        projects: host?.projectSession?.workspaceDeletionProjects() ?? [],
        sessions: host?.projectSession?.workspaceDeletionSessions() ?? [],
        events: host?.harness?.events.events() ?? [],
      }
    },
    authorizeProjectConversations: createProjectConversationAuthorization(
      identity,
      workspacePaused
    ),
    authorizeProjects: createLocalProjectAuthorization(identity, workspacePaused),
    // Agents that live with a provider (#387) reach Adea's relay as the signed-in person.
    externalAgentCloud: signedInCloud,
    externalAgentStream: signedInExternalAgentStream,
    externalAgentRepliesWaiting: (workspaceId) =>
      gateway.publish(EXTERNAL_AGENT_REPLIES_WAITING_EVENT, { workspaceId }),
    ...(externalAgentSecrets ? { externalAgentSecrets } : {}),
    log: shellLog,
    activity: (event, waiting) =>
      announceAgentUpdate(event, waiting, {
        held: heldWaits,
        windowFocused: appFocus.isFocused,
        conversationOnScreen: () => conversationsOnScreen.get(lastFocusedAppWindow),
        deliver: (update) => activityDelivery.deliver(update),
      }),
    conversationChanged: (channelId) =>
      gateway.publish(LOCAL_CONVERSATION_CHANGED_EVENT, { channelId }),
  })
}
const localAgent: ReturnType<typeof createDeviceLocalAgent> | undefined =
  agentOwner === 'roam' ? undefined : createLegacyLocalAgent()
/** Projects and sessions made signed out move to the account's own workspace at sign-in. */
const carryOver = createCarryOver({
  dataDir: DATA_DIR,
  log: (line) => shellLog(`desktop shell: ${line}`),
  ...(localAgent ? { home: localAgent.homeProjects } : {}),
})
// Restart the connector from durable opt-ins. A locked vault cannot block desktop startup.
try {
  localAgent?.messaging?.start()
} catch {
  shellLog('desktop shell: messaging connections unavailable')
}
// Home's Usage left: each subscription's plan usage, read from the sign-ins already on this Mac.
// Pasted keys (OpenCode, a Cursor cookie) live in the OS credential store, never in a file. An
// isolated run (a named profile or its own data directory) keeps them under its own service, so it
// never reads, replaces or deletes a key the default install saved.
const usageLimitKeys = (await openingUsageLimitKeys) ?? accountlessQualificationKeychain()
for (const retired of RETIRED_USAGE_KEYS) {
  try {
    if (usageLimitKeys.get(retired) !== undefined) usageLimitKeys.delete(retired)
  } catch {
    // A keyring that is locked now is tried again at the next start.
  }
}
// Separate provider sign-ins a harness can run under (adea#403): each a config home ADEA owns, signed
// in by the tool's own browser flow. Never the machine's own sign-in, which stays the default.
const providerProfiles = createProviderProfiles({
  root: join(DATA_DIR, 'provider-profiles'),
  findCli: findProviderCli,
  runCli: runProviderCli,
  runAcpSignIn: runGeminiSignIn,
  keychainHas: defaultKeychainHas,
  activeRuns: (profileId) =>
    (host?.harness?.history.list() ?? []).filter(
      (run) => run.providerProfileId === profileId && RUN_ACTIVE_STATES.includes(run.state)
    ).length,
  systemIdentity: (family) =>
    family === 'gemini'
      ? geminiAccountIdentity(geminiOauthCredsPath(process.env.GEMINI_CLI_HOME || homedir()))
      : usageLimits.systemIdentity(family === 'codex' ? 'codex' : 'claude'),
})
const usageLimits = createUsageLimitsHost({
  stateDir: join(DATA_DIR, 'usage'),
  // Gemini CLI reports no usage windows Adea reads, so only Claude Code and Codex accounts are read.
  profiles: () =>
    providerProfiles
      .sources()
      .flatMap((profile) =>
        profile.family === 'gemini' ? [] : [{ ...profile, family: profile.family }]
      ),
  // An isolated profile (a named profile or its own data directory) never reads the real install's
  // Claude Code, Codex, Grok Build or OpenCode sign-ins; only keys pasted into it. The Adea (Dev)
  // developer app is the developer's own app, so it reads them like the default install.
  hostSignIns: readsHostSignIns(ACTIVE_DESKTOP_PROFILE),
  signedIn: async (harnessId) => host?.harness?.signedIn(harnessId),
  keys: {
    get: (provider) => usageLimitKeys.get(provider),
    set: (provider, value) => usageLimitKeys.set(provider, value),
    delete: (provider) => usageLimitKeys.delete(provider),
    flushed: () => usageLimitKeys.flushed?.() ?? Promise.resolve(),
  },
})
const peerUsageSnapshots = createPeerUsageSnapshots((options) => usageLimits.read(options))
const shellVoice = createShellVoice({
  bundleDir: import.meta.dir,
  log: (message) => console.error(`desktop shell: ${message}`),
})
// Pop-out windows (adea#404): the same origin and chrome as the main window, with a Dev deep link.
const appWindows = createAppWindows({
  shellOrigin: SHELL_ORIGIN,
  stateFile: join(DATA_DIR, 'desktop-state', 'app-windows.json'),
  displays: () => electrobunDisplays(electrobunBun),
  workspaceId: () => identity.currentScope().workspaceId,
  log: shellLog,
  onClosed: (id) => {
    const streams = gateway.closeWindowStreams(id)
    const channels = authority.revokeWindowChannels(id)
    // A device run reads this to tell a close that never arrived from one that ended nothing.
    shellLog(
      `desktop shell: pop-out window ${id} closed; ended ${streams} stream(s), revoked ${channels} channel(s)`
    )
    if (lastFocusedAppWindow === id) lastFocusedAppWindow = 'main'
    presentedRuntimeSession.set(undefined, id)
    conversationsOnScreen.delete(id)
  },
  construct: ({ id, url, title, frame }) => {
    const window = constructPartitionedWindow({
      BrowserView,
      partition: nativeAcceptanceProfile?.partition,
      construct: () =>
        linuxCefFocus.construct(
          id,
          title,
          (windowIdentity) =>
            new BrowserWindow({
              ...createWindowOptions({
                title,
                url,
                frame,
                platform: process.platform,
                renderer: desktopRendererFor(process.platform),
              }),
              ...nativeWindowProfileOptions(nativeAcceptanceProfile),
              ...windowIdentity,
            })
        ),
    })
    // Appearance › Window Opacity reaches only the windows present when it was applied: give
    // this new native window the current level too (adea#404).
    void windowOpacity.windowOpened()
    // Any ADEA window in front counts as the app being in front (notification suppression).
    window.on('focus', () => {
      if (linuxCefFocus.shouldIgnoreFocus(id)) return
      linuxCefFocus.onWindowFocus(id)
      lastFocusedAppWindow = id
      appFocus.focused(id)
    })
    window.on('blur', () => {
      if (linuxCefFocus.shouldIgnoreBlur(id)) return
      appFocus.blurred(id)
    })
    window.on('close', () => {
      linuxCefFocus.windowClosed(id)
      appFocus.closed(id)
      appWindows.closed(id)
    })
    // Electrobun reports moves and resizes with the new frame where it can; a shell that does not
    // keeps the frame the window opened with.
    const observable = window as unknown as {
      on(event: 'resize' | 'move', handler: (event: unknown) => void): unknown
    }
    for (const event of ['resize', 'move'] as const) {
      try {
        observable.on(event, (payload) => {
          const data = (payload as { data?: Partial<AppWindowFrame> } | undefined)?.data
          if (data && typeof data.x === 'number' && typeof data.y === 'number')
            appWindows.recordFrame(id, {
              x: data.x,
              y: data.y,
              width: typeof data.width === 'number' ? data.width : frame.width,
              height: typeof data.height === 'number' ? data.height : frame.height,
            })
        })
      } catch {
        // No such event in this Electrobun.
      }
    }
    return {
      activate: () => window.activate(),
      close: () => window.close(),
      reload: (next) => window.webview.loadURL(next),
    }
  },
})
// Settings › Permissions and window capture share one probe of this app's macOS grants.
const macPermissions = createMacPermissionService({})
// Settings › Notifications: the OS permission and Send test, which posts the way every other
// notification does. An answer the row reads applies to the next update.
const notificationPermission = createNotificationPermission({
  macPermissions,
  api: desktopNotices,
  sound: () => readNotificationPreferences(DATA_DIR).sound,
  presentInForeground: () => installForegroundNotificationPresenter(),
  onState: (state) => nativeActivity.permissionRead(state),
})
const windowCapture = createWindowCaptureHost({
  platform: process.platform,
  env: process.env,
  which: (command) =>
    Bun.which(command, { PATH: envPath(process.env, process.platform) }) ?? undefined,
  run: createPickerRunner(),
  tempDir: join(DATA_DIR, 'desktop-state', 'window-capture'),
  settingsFile: join(DATA_DIR, 'desktop-state', 'window-capture.json'),
  screenRecording: async () => {
    const report = await macPermissions.probe('screen_recording')
    return report.state === 'unavailable' ? 'unknown' : report.state
  },
  workspaceId: () => identity.currentScope().workspaceId,
  targetWindow: () => lastFocusedAppWindow,
  publish: (event, payload) => gateway.publish(event, payload),
  shortcuts: agentOwner === 'roam' ? undefined : electrobunGlobalShortcuts(electrobunBun),
})
// Prompt links (adea#398): held until the page takes them; announced once the gateway exists.
let announcePromptLink: () => void = () => undefined
const promptLinkInbox = createPromptLinkInbox({
  schemes: [AUTH_CALLBACK_SCHEME],
  announce: () => announcePromptLink(),
  present: () => presentDesktopShellWindow(),
})
// Automations (adea#400, adea#445), answered by this machine's Pi host, never the cloud. The step
// worker runs an automation's agent steps as Dev sessions here, once a checkout is chosen.
type AutomationsHost = ReturnType<typeof createAutomationsHost>
type AutomationWorker = ReturnType<typeof createAutomationStepWorker>
const automations: AutomationsHost | undefined =
  agentOwner === 'roam'
    ? undefined
    : createAutomationsHost({
        host: () => piDevice?.localHost(),
        worker: () => automationStepWorker?.control,
      })
const automationStepWorker: AutomationWorker | undefined = automations
  ? createAutomationStepWorker({
      lane: automations,
      host: () => piDevice?.localHost(),
      // A step that could not start says why here: the report carries only its code.
      log: shellLog,
      // Named workflow-step-worker.json before adea#445: read once from there, then moved.
      settings: automationStepWorkerFile(
        join(DATA_DIR, 'desktop-state', 'automation-step-worker.json'),
        join(DATA_DIR, 'desktop-state', 'workflow-step-worker.json')
      ),
      dev: {
        scope: () => {
          try {
            return identity.currentScope()
          } catch {
            return undefined
          }
        },
        // `authority` exists once the shell has started; the worker's first pass comes after that.
        dispatch: (command) => authority.dispatchLocal(INTERNAL_DISPATCH_MARKER, command),
      },
      turnStopped: (harnessRunId) => host?.harness?.turnStopped(harnessRunId) ?? false,
      promptUnsent: (harnessRunId) => host?.harness?.firstPromptUnsent(harnessRunId) ?? false,
    })
  : undefined
automationStepWorker?.start()
// An agent's standing rules (#448), kept by this machine's Pi host under its tool policy.
const standingRules = createStandingRulesHost({ host: () => piDevice?.localHost() })
const systemTheme = createSystemThemeHost({
  platform: process.platform,
  env: process.env,
  home: homedir(),
  publish: (event, payload) => gateway.publish(event, payload),
  log: (line) => console.error(`desktop shell: ${line}`),
})
const baseInvoke = createCommandSurface(DATA_DIR, {
  // Lines worth keeping after the fact, such as why a sign-in did not finish.
  log: shellLog,
  promptLinks: agentOwner === 'roam' ? undefined : { take: () => promptLinkInbox.take() },
  noticeOpens,
  macPermissions,
  appWindows,
  windowCapture,
  ...(agentOwner === 'roam' ? {} : { usageLimits, providerProfiles }),
  automations,
  ...(agentOwner === 'roam' ? {} : { standingRules }),
  authStore,
  sessionRefresher,
  appVersion: APP_VERSION,
  localAgent,
  keyringProblem: bootCredentialStore.problem,
  ...(agentOwner === 'roam'
    ? {
        exclusiveLocalAgentRequest: (request) =>
          roamStopping ? undefined : roamReadPilot?.request(request),
      }
    : {}),
  relayApprovals: {
    list: relayApprovals.list,
    answer: relayApprovals.answer,
    pendingEnrollment: (workspaceId) => piDevice?.pendingEnrollment(workspaceId),
    thisDevice: (workspaceId) => piDevice?.thisDevice(workspaceId),
    retryEnrollment: (workspaceId) =>
      piDevice?.retryEnrollment(workspaceId) ?? Promise.resolve(false),
    setDeviceManager: async (workspaceId, deviceId, manage) => {
      const result =
        (await piDevice?.setDeviceManager(workspaceId, deviceId, manage)) ?? 'not_running'
      return typeof result === 'string' ? result : 'done'
    },
    revokeDevice: async (workspaceId, deviceId) => {
      const result = (await piDevice?.revokeDevice(workspaceId, deviceId)) ?? 'not_running'
      return typeof result === 'string' ? result : 'done'
    },
    managerChoice: (workspaceId) => piDevice?.managerChoice(workspaceId) ?? Promise.resolve(null),
    chooseManagers: async (workspaceId, deviceIds) => {
      const result = (await piDevice?.chooseManagers(workspaceId, deviceIds)) ?? 'not_running'
      return typeof result === 'string' ? result : 'done'
    },
    recoveryKeyStatus: (workspaceId) =>
      piDevice?.recoveryKeyStatus(workspaceId) ?? Promise.resolve(null),
    createRecoveryKey: (workspaceId) =>
      piDevice?.createRecoveryKey(workspaceId) ?? Promise.resolve('not_running' as const),
    useRecoveryKey: (workspaceId, code) =>
      piDevice?.useRecoveryKey(workspaceId, code) ?? Promise.resolve('not_running' as const),
  },
  selfRelaySessions,
  piSpend: { alert: () => piDevice?.spendAlert() },
  keptChats: () => localAgent?.takeKeptStore(),
  spendCapStandIn: () => piHostSpendCaps.standIn(),
  ...(agentOwner === 'roam' ? {} : { cortana: cortanaAddOn }),
  appPackages: agentOwner === 'roam' ? undefined : appPackages,
  updates,
  cloudOrigin: agentOwner === 'roam' ? undefined : CLOUD_ORIGIN,
  onChatPresentation: (candidate, windowId) => {
    presentedRuntimeSession.set(candidate, windowId)
    if (candidate) heldWaits.seen(candidate)
  },
  onConversationPresentation: (channelId, windowId) => {
    if (channelId) {
      conversationsOnScreen.set(windowId, channelId)
      heldWaits.seen(channelId)
    } else conversationsOnScreen.delete(windowId)
  },
  memory: memoryStore,
  authorizedWorkspaceId: () => identity.currentScope().workspaceId,
  authorizedAccountId: () => identity.currentScope().accountId,
  assertWorkspaceActive: (workspaceId) => {
    if (workspaceCleanup?.isPaused({ ...identity.currentScope(), workspaceId }))
      throw new Error('workspace_cleanup_pending')
  },
  // The add-project surface's native folder picker: directory-only, single
  // selection, default start folder. The picked path is only a suggestion —
  // the Dev Runtime still proves it through `dev.project.authorizeRoot`.
  setAppIcon: applyAppIcon,
  // Appearance › Follow system theme: the Omarchy theme or the GNOME dark/light key, on Linux. A
  // change is published once the gateway exists; nothing listens before the window loads.
  // Appearance › Window Opacity: the snapshot for the row, and a re-read after each save.
  windowOpacity,
  // Sandbox as the default: its warm sandbox is made at once, not at the first session.
  onPreferencesSaved: () => host?.prewarmSandbox?.(),
  systemTheme,
  loginItem:
    agentOwner === 'roam'
      ? undefined
      : createLoginItem({
          platform: process.platform,
          home: homedir(),
          appBundle: appBundleFromExecutable(process.execPath),
        }),
  // The pinned Voice helpers, staged by `build.copy` as `Resources/app/voice-helpers`. A build
  // without them (a development build that could not stage, a non-macOS host) reports voice as
  // unavailable with its reason; nothing falls back to other speech code.
  voice: shellVoice,
  // Permissions › Screen Recording › Relaunch: macOS applies a new capture grant on next launch.
  relaunchApp: createAppRelaunch({
    quit: () => Utils.quit(),
    ...(process.env.ADEA_CLIENT_DEV_URL
      ? { restartShell: () => exitForRunnerRestart('shell') }
      : {}),
  }),
  // Adea (Dev) control plane: routes renderer replies back to pending UDS requests.
  onDevControlReply: (reply) => devControlUiBridge?.handleReply(reply) ?? false,
  pullDevApp: () => devControlServer?.call('dev.pull', { windowReloads: true }),
  notificationPermission,
  pickFolder,
  pickFiles,
  completionSound: completionSoundPlayer,
  deviceSync: agentOwner === 'roam' ? undefined : deviceSyncSettings,
})
// The M10 channel authority binds the trusted window and gates every command.
// Scope admission runs before capability checks and provider dispatch: a
// command whose scope differs from the verified identity binding is refused
// as `channel_unauthorized` before the registry capability set is compared.
const authority = createChannelAuthority({
  assertCommandAllowed: (command) => {
    if (agentOwner === 'roam') throw new Error('roam_qualification_local_only')
    identity.assertCommandScope(command.scope)
    if (workspaceCleanup?.isPaused(command.scope)) throw new Error('workspace_cleanup_pending')
  },
  shellHost: `127.0.0.1:${PORT}`,
  shellOrigin: SHELL_ORIGIN,
  authorizeCommand: async (command) => {
    if (agentOwner === 'roam') throw new Error('roam_qualification_local_only')
    identity.assertCommandScope(command.scope)
    if (workspaceCleanup?.isPaused(command.scope)) throw new Error('workspace_cleanup_pending')
    // Eligibility is re-proven on a bounded TTL: a revoked or unpaired
    // runtime node fails every privileged operation, not just the first.
    await identity.ensureNodeEligible()
    if (workspaceCleanup?.isPaused(command.scope)) throw new Error('workspace_cleanup_pending')
  },
})

// The signed identity family (bind/scope/select/unbind) rides the guarded
// legacy invoke path (the trusted window's channel), so the renderer can never
// assert a scope directly: the shell verifies the presented credential against
// the cloud before any binding or device selection exists. A scope change
// hands the bridge a fresh launch bootstrap so it can re-handshake after its
// own channel was revoked (see identity-commands.ts).
const identityCommands = createIdentityCommandSurface({
  identity,
  carryOver,
  issueRehandshake: () => gateway.bootstrapToken(),
  workspaceCleanup: () => {
    if (!workspaceCleanup) throw new Error('workspace_cleanup_unavailable')
    return workspaceCleanup
  },
  // A host that could not compose says so with a fixed reason; the renderer shows a typed
  // unavailable state instead of a runtime that looks ready and refuses every command.
  runtimeStatus: (): DevRuntimeStatus => {
    fullDiskRetry.retry()
    return agentOwner !== 'roam' && host
      ? { status: 'ready' }
      : runtimeDataProblem
        ? {
            status: 'unavailable',
            reason: runtimeDataProblem,
            ...(fullDiskRetry.waiting() ? { retrying: true } : {}),
          }
        : {
            status: 'unavailable',
            reason: 'credential_store_unavailable',
            ...(bootCredentialStore.problem ? { keyringProblem: bootCredentialStore.problem } : {}),
          }
  },
})
async function invoke(
  cmd: string,
  args?: Record<string, unknown>,
  caller?: ChannelIdentity
): Promise<BridgeResult> {
  if (agentOwner === 'roam' && !roamQualificationAllowsInvoke(cmd))
    return { ok: false, error: 'roam_qualification_local_only' }
  if (identityCommands.handles(cmd)) {
    return invokeIdentityCommand(
      {
        commands: identityCommands,
        windowOf: authority.channelWindowId,
        popOutBootstrap: gateway.windowBootstrapToken,
        reloadMainWindow: () => {
          try {
            nativeWindow.webview.loadURL(`${SHELL_ORIGIN}/`)
          } catch {
            shellLog('desktop shell: could not reload the main window after a scope change')
          }
        },
      },
      cmd,
      args,
      caller
    )
  }
  const relayHandler = streamRelayCommands[cmd]
  if (relayHandler) {
    try {
      return { ok: true, value: (await relayHandler(args)) ?? null }
    } catch {
      return { ok: false, error: 'stream relay command failed' }
    }
  }
  const input = args?.input as { workspaceId?: string } | undefined
  const workspaceId = input?.workspaceId ?? args?.workspaceId
  if (
    (cmd.startsWith('local_content_') || cmd.startsWith('memory_')) &&
    typeof workspaceId === 'string' &&
    workspaceCleanup?.isPaused({ ...identity.currentScope(), workspaceId })
  ) {
    baseInvoke.clearLocalContentSearchCache()
    return { ok: false, error: 'workspace_cleanup_pending' }
  }
  return baseInvoke(cmd, args, caller && authority.channelWindowId(caller.channelId))
}

const gateway = createChannelGateway({
  authority,
  invoke,
  shellOrigin: SHELL_ORIGIN,
})
gatewayComplete()

announcePromptLink = () => gateway.publish(DESKTOP_PROMPT_LINK_EVENT, null)

// The receiver half of the packaged deep link: validate the callback strictly,
// bind it to the pending PKCE attempt, then queue it into the existing handoff
// — `desktop-state/auth-callback.json`, read once by
// `desktop_auth_take_callback` — and publish `desktop-auth-callback-ready` so
// the renderer takes it. The attempt is loaded through the same command
// surface the renderer uses; the receiver never consumes it.
const authCallbackInstanceId = crypto.randomUUID()
const authCallbackReceiver = createDesktopAuthCallbackReceiver({
  callbackUrl: AUTH_CALLBACK_URL,
  instanceId: authCallbackInstanceId,
  loadAttempt: async () => {
    const loaded = await baseInvoke('desktop_auth_attempt_load')
    return loaded.ok ? (loaded.value as DesktopAuthorizationAttempt | null) : null
  },
  deliver: (callback) => {
    try {
      // Owner-only atomic write; a throw here proves nothing landed in the
      // handoff, so a later delivery may retry safely.
      writeDesktopAuthCallback(DATA_DIR, callback)
    } catch (error) {
      shellLog(desktopAuthCallbackQueueFailureLine(AUTH_CALLBACK_URL, error))
      return 'failed'
    }
    try {
      gateway.publish(DESKTOP_AUTH_CALLBACK_READY_EVENT, null)
    } catch {
      // The handoff file is written; the renderer still takes it on mount, so
      // a retry could double-queue. Report the uncertain outcome.
      return 'unknown'
    }
    presentDesktopShellWindow()
    return 'delivered'
  },
  onReceipt: (receipt) => {
    // The typed reason only, under this app's own scheme (`adea-dev://` in the developer app).
    const line = desktopAuthCallbackReceiptLine(AUTH_CALLBACK_URL, receipt)
    if (line) shellLog(line)
    if (receipt.status === 'rejected') {
      try {
        gateway.publish(DESKTOP_AUTH_CALLBACK_REFUSED_EVENT, { reason: receipt.reason })
      } catch {
        // The renderer's wait times out on its own.
      }
    }
  },
})
authCallbackChannel?.attach((rawUrl) => {
  // A prompt link (adea#398) shares the scheme and channel; it never reaches the sign-in receiver.
  const prompt = promptLinkInbox.receive(rawUrl)
  if (prompt !== 'not_prompt') {
    shellLog(`desktop shell: ${prompt === 'delivered' ? 'held' : 'refused'} a prompt link`)
    return
  }
  void authCallbackReceiver.receive({
    rawUrl,
    targetInstanceId: authCallbackInstanceId,
  })
})

// The renderer's bulk-stream attach relay (#399 residue): provider
// byte-halves register through this view so the relay can drive them over an
// in-memory session on the page's own channel. The bridge cannot bind a
// second WebSocket — the launch bootstrap is consumed once per page, grants
// are caller-channel-bound, and every handshake mints a new channel — so the
// attach rides the real `attachStream` + provider contract through the relay,
// with frames crossing on the signed event/invoke paths.
const hostStreamProviders = new Map<
  string,
  Parameters<ChannelGateway['registerStreamHandler']>[1]
>()
const gatewayView: ChannelGateway = {
  ...gateway,
  registerStreamHandler: (protocol, provider) => {
    hostStreamProviders.set(protocol, provider)
    gateway.registerStreamHandler(protocol, provider)
  },
  unregisterStreamHandler: (protocol, provider) => {
    if (hostStreamProviders.get(protocol) === provider) hostStreamProviders.delete(protocol)
    gateway.unregisterStreamHandler(protocol, provider)
  },
}
// Owns what each Dev Runtime host composition registers on the long-lived
// authority and gateway, so a recomposition (or a failed one) never leaves the
// previous runtime's providers callable.
const runtimeRegistrar = createRuntimeRegistrar({
  authority,
  gateway: gatewayView,
})
const fileStreamRelay = createFileStreamRelay({
  authority,
  providerFor: (protocol) => hostStreamProviders.get(protocol),
  publish: (event, payload, json) => gateway.publish(event, payload, json),
  listening: (channelIdentity) =>
    gateway.isListening(FILE_STREAM_RELAY_EVENT, channelIdentity.channelId),
})
// The relay arms its own sweep for the next stream expiry, so an idle shell keeps no timer for it.

/** Relay commands present the channel identity the bridge holds (public
 *  binding values); every relay operation re-proves it against the session
 *  and the attach proof under the channel secret. */
function relayIdentity(args?: Record<string, unknown>) {
  return {
    channelId: String(args?.channelId ?? ''),
    clientCredentialId: String(args?.clientCredentialId ?? ''),
  }
}
const streamRelayCommands: Record<string, (args?: Record<string, unknown>) => unknown> = {
  desktop_file_stream_open: (args) =>
    fileStreamRelay.open({
      identity: relayIdentity(args),
      attach: args?.attach,
    }),
  desktop_file_stream_frame: (args) =>
    fileStreamRelay.frame({
      identity: relayIdentity(args),
      streamId: String(args?.streamId ?? ''),
      frame: args?.frame,
    }),
  desktop_file_stream_close: (args) =>
    fileStreamRelay.dispose({
      identity: relayIdentity(args),
      streamId: String(args?.streamId ?? ''),
    }),
}

// macOS drops the banner of a notification ADEA posts while it is in front unless the center's
// delegate asks for it; whether to notify at all stays the publishers' call below.
installForegroundNotificationPresenter()

// The Dev Runtime host composition: registers every production provider
// (grant authorities, project/session projection, browser/device lanes,
// worktrees, terminal over Herdr Core) and typed-unavailable
// providers for everything else. Re-binding under a different scope
// recomposes after the composition revoked the old binding's channels.
function composeHost(scope = identity.currentScope()): {
  host: Partial<DevRuntimeHost> | undefined
  notifications: RunNotificationPublisher
} {
  let composedHost: Partial<DevRuntimeHost> | undefined
  const scopeKey = runtimeScopeKey(scope)
  const notifications = createHarnessRunNotificationPublisher({
    readRuns: () => composedHost?.harness?.presentedRuns() ?? [],
    focusedSessionId: () => presentedRuntimeSession.current(lastFocusedAppWindow),
    windowFocused: appFocus.isFocused,
    hold: (intent) =>
      heldWaits.hold(
        intent.runtimeSessionId,
        heldRun(intent, {
          scopeKey,
          // The host in use when ADEA is left: this one may have been replaced by then.
          current: () => ({
            runs: host?.harness?.presentedRuns(),
            scopeKey: runtimeScopeKey(identity.currentScope()),
          }),
          deliver: (event) => activityDelivery.deliver(event),
        })
      ),
    release: (sessionId) => heldWaits.seen(sessionId),
    request: (intent) => {
      const settings = readNotificationPreferences(DATA_DIR)
      const outcomes = activityDelivery.deliver(harnessRunActivityEvent(intent, scopeKey))
      // With Turn finished off, or ADEA muted by the system, the completion chime still plays;
      // quiet hours and replays keep it silent too.
      const { quietHours } = readNotificationPreferenceValues(DATA_DIR)
      if (chimesWithoutNotification(intent.kind, outcomes, quietHours))
        deliverRunNotification(
          intent,
          { ...settings, enabledKinds: new Set() },
          {
            notify: () => undefined,
            playCompletion: (sound) => completionSoundPlayer.play(sound),
          }
        )
    },
  })
  let nextHost: Partial<DevRuntimeHost>
  runtimeDataProblem = undefined
  try {
    nextHost = runtimeRegistrar.compose((registered) => {
      // Qualification is not a remote-machine or Dev Runtime session. Register no providers.
      if (agentOwner === 'roam') return {}
      if (clientOnly)
        return createClientOnlyDevRuntime({
          authority: registered.authority,
          dataDir: DATA_DIR,
          scope,
          identity,
          direct: directMachines,
        })
      // The host of the scope before is retired by now, so nothing else writes these records.
      const personal = identity.personalWorkspaceId()
      const signedOut = identity.signedOutScope()
      carryOver.run(signedOut, personal ? { ...signedOut, workspaceId: personal } : undefined)
      return createDevRuntimeHost({
        carried: carryOver.sessions(),
        authority: registered.authority,
        gateway: registered.gateway,
        // Launch, input ownership and foreground lines a device run reads (adea#402, adea#404).
        log: shellLog,
        dataDir: DATA_DIR,
        credentialStore,
        directMachines,
        // Phones, browsers and other machines use the chats the window uses, so theirs get memory too.
        ...(roamChats ? { roam: () => roamChats.session(scope.workspaceId) } : {}),
        serveDataDir: cliDataDir(),
        scope,
        identity,
        ccusageShippedDir: shippedCcusageDir(import.meta.dir),
        appMcpServers: (cwd) => appPackages.mcpServers(cwd),
        appProjectsReleased: (ids) => appPackages.releaseProjects(ids),
        // A new session's harness opens on the session, not on its folder trust prompt.
        trustHarnessFolders: true,
        providerProfileEnv: (profileId, family) => providerProfiles.launchEnv(profileId, family),
        usageAccountHomes: () => providerProfiles.sources(),
        // One provider account on two of the person's machines shows once there (adea#403).
        usageLimitsSnapshot: peerUsageSnapshots,
        askpassNotification: {
          windowFocused: appFocus.isFocused,
          enabled: () => readNotificationPreferences(DATA_DIR).enabledKinds.has('awaiting_input'),
          request: () =>
            void requestNativeAskpassNotification(desktopNotices, {
              sound: readNotificationPreferences(DATA_DIR).sound,
            }),
        },
        readRemoteChild: createRemoteChildReader({
          cloudOrigin: CLOUD_ORIGIN,
          shellOrigin: SHELL_ORIGIN,
          scope,
          loadSession: async () => {
            const result = await baseInvoke('desktop_user_session_load')
            if (!result.ok || !result.value || typeof result.value !== 'object') return null
            const value = result.value as {
              credential?: unknown
              sessionId?: unknown
              expiresAt?: unknown
            }
            if (
              typeof value.credential !== 'string' ||
              typeof value.sessionId !== 'string' ||
              typeof value.expiresAt !== 'string'
            )
              return null
            return {
              credential: value.credential,
              sessionId: value.sessionId,
              expiresAt: value.expiresAt,
            }
          },
        }),
        // Pi lead and child sessions, read-only, from this workspace's own Pi host.
        piHost: () => piDevice?.localHost(),
        // Harnesses with a structured stream (OpenCode over ACP, Claude Code over stream-json) run as
        // their own process and stream their replies.
        acpDriver: createFamilyDriver(
          { 'claude-code': createClaudeStreamDriver({ log: shellLog }) },
          createStdioAcpDriver()
        ),
        approvalVerifier,
        memory: memoryStore,
        runtimeRoot: join(DATA_DIR, 'dev-runtime', 'runtime'),
        // #185: the packaged manifest feeds the one supervision engine; absent
        // (dev run) or failed load keeps the truthful no-supervision composition.
        ...(packagedManifest.ok ? { componentManifest: packagedManifest.manifest } : {}),
        // #185: the engine spawns packaged components through the real bundled
        // layout (dev runs have no adapter — the engine itself never starts).
        ...(supervisionAdapter ? { supervisionAdapter } : {}),
        // The terminal lane runs on Herdr Core.
        ...(coreHost ? { core: coreHost } : {}),
        // M10 #30: the harness selector's explicit rescan probes this machine's
        // installed harness executables (fixed-argv version probes, no shell).
        discoverySources: [
          createLocalExecutableDiscoverySource({
            specs: harnessFamilySpecs,
            env: process.env,
            ready: () => loginShellPathImport,
          }),
        ],
        // A browser lane page's file input opens the same files dialog as the agent toolbar.
        pickFiles: filePickerForPages(pickFiles, () =>
          gateway.publish(FILE_PICKER_BUSY_EVENT, null)
        ),
        runLsof: async () => {
          const lsof = withLinuxProcAnswers(createCappedCommandRunner())
          const result = await lsof(['lsof', '-iTCP', '-sTCP:LISTEN', '-P', '-n', '-F', 'pcn'])
          if (result.spawnFailed) throw new Error('lsof unavailable')
          return result.stdout
        },
        resolveDns: async (hostname) => {
          try {
            const [a, aaaa] = await Promise.all([
              dns.resolve4(hostname).catch(() => [] as string[]),
              dns.resolve6(hostname).catch(() => [] as string[]),
            ])
            if (a.length > 0 || aaaa.length > 0)
              return [
                ...a.map((address) => ({ address, family: 4 as const })),
                ...aaaa.map((address) => ({ address, family: 6 as const })),
              ]
            // The DNS servers in resolv.conf can answer nothing (a VPN's resolver) while the
            // system resolver, the one the browser connects with, still resolves the name.
            const looked = await dns.lookup(hostname, { all: true })
            return looked.flatMap((entry) =>
              entry.family === 4 || entry.family === 6
                ? [{ address: entry.address, family: entry.family as 4 | 6 }]
                : []
            )
          } catch {
            return []
          }
        },
        publish: (event, payload) => {
          try {
            gateway.publish(event, payload)
          } finally {
            notifications.onPublishedEvent(event, payload)
          }
        },
      })
    })
  } catch (error) {
    // The Dev Runtime host opens the credential vault during its composition.
    // When the OS credential store is unavailable, that composition cannot
    // succeed — and the shell's own contract is that an unavailable
    // boot-time subsystem degrades the application, it never takes the
    // application down with it. The Dev Runtime's own surfaces stay typed
    // unavailable (no host, no fabricated state); the rest of the desktop
    // application — the window, the client, the cloud surfaces — keeps
    // working. A damaged or newer local store is the same: it is kept unread
    // and the window says so. Any other composition failure is a real fault
    // and still fails loudly.
    runtimeDataProblem = localDataProblem(error)
    fullDiskRetry.ended(error)
    if (runtimeDataProblem) {
      shellLog(
        `desktop shell: the Dev Runtime host is unavailable (${error instanceof Error ? error.message : runtimeDataProblem})`
      )
      return { host: undefined, notifications }
    }
    if (!isUnavailableCredentialStoreError(error)) throw error
    console.error(
      'desktop shell: the Dev Runtime host is unavailable (the OS credential store is unavailable); its surfaces stay typed unavailable'
    )
    return { host: undefined, notifications }
  }
  fullDiskRetry.ended()
  composedHost = nextHost
  notifications.seed()
  return { host: nextHost, notifications }
}

// #185 follow-up: the supervision engine's exit/unhealthy observations ride
// the shell event bus like `git.statusInvalidated`. The engine is composed
// inside the Dev Runtime host, so the composition attaches the sink to the
// held engine right after every recomposition — strictly before the queued
// boot steps run any engine action, so no observation is missed. Each payload
// is the engine's typed, secret-free `SupervisionEvent` (exit / start /
// crash_loop / unhealthy) with the crash-storm coalescing counter; consumers
// reconcile `suppressed > 0` from the snapshot and the durable journal.
const SUPERVISION_EVENT_NAME = 'supervision.componentEvent'
function attachSupervisionEventSink(target: Pick<DevRuntimeHost, 'supervision'> | undefined): void {
  target?.supervision?.setEventSink((event: SupervisionEvent) => {
    gateway.publish(SUPERVISION_EVENT_NAME, event)
  })
}
function recomposeHost(scope = identity.currentScope()): void {
  notificationPublisher?.dispose()
  const composition = composeHost(scope)
  host = composition.host
  notificationPublisher = composition.notifications
  presentedRuntimeSession.revalidateAfterComposition()
  attachSupervisionEventSink(host)
}
// Composing the host keeps this thread busy for a while: answer the window's waiting requests first.
await new Promise<void>((resolve) => setImmediate(resolve))
recomposeHost()

async function assertWorkspaceIdle(scope: ReturnType<typeof identity.currentScope>) {
  if (clientOnly) throw new Error('Restart Adea in full mode to remove the local workspace.')
  if (authority.inFlightCommands(scope)) throw new Error('workspace_cleanup_running_work')
  if (host?.projectSession?.workspaceDeletionBlockers().length)
    throw new Error('workspace_cleanup_running_work')
  if (
    host?.harness?.history
      .list()
      .some((run) => !['completed', 'failed', 'cancelled', 'disconnected'].includes(run.state))
  )
    throw new Error('workspace_cleanup_running_work')
  if ((await host?.terminal?.census())?.some((entry) => entry.state !== 'exited'))
    throw new Error('workspace_cleanup_running_work')
  let cursor: string | undefined
  do {
    const page = host?.browserDevices?.lanes.list(
      { scope },
      { limit: 500, ...(cursor ? { cursor } : {}) }
    )
    if (page?.items.some((lane) => !['closed', 'crashed'].includes(lane.state)))
      throw new Error('workspace_cleanup_running_work')
    cursor = page?.nextCursor
  } while (cursor)
  if (host?.browserDevices?.deviceSessions.list().some((session) => session.state !== 'stopped'))
    throw new Error('workspace_cleanup_running_work')
  for (const project of host?.projectSession?.workspaceDeletionProjects() ?? []) {
    for (const repo of project.repos ?? []) {
      if (
        repo.layout === 'bare_managed' &&
        host?.worktreeService
          ?.listWorktrees({ scope, repoId: repo.repoId })
          .some((worktree) => worktree.lifecycle !== 'cleaned')
      )
        throw new Error('workspace_cleanup_managed_worktrees_pending')
    }
  }
}

workspaceCleanup = createWorkspaceCleanup({
  dataDir: DATA_DIR,
  currentScope: () => identity.currentScope(),
  verify: (workspaceId, credential) =>
    identityVerifier.workspaceDeletionState!({ workspaceId, credential }),
  assertIdle: assertWorkspaceIdle,
  onFence: () => baseInvoke.clearLocalContentSearchCache(),
  async activateScope(scope) {
    await assertWorkspaceIdle(identity.currentScope())
    recomposeHost(scope)
    return () => recomposeHost()
  },
  planData(scope) {
    workspaceLocalData({
      dataDir: DATA_DIR,
      scope,
      memory: memoryStore,
    }).plan()
  },
  archiveSessions() {
    host?.projectSession?.archiveWorkspaceForDeletion(false)
  },
  async purgeData(scope) {
    const sessions = host?.projectSession?.workspaceDeletionSessions() ?? []
    const localData = workspaceLocalData({
      dataDir: DATA_DIR,
      scope,
      memory: memoryStore,
    })
    localData.plan()
    for (const project of host?.projectSession?.workspaceDeletionProjects() ?? []) {
      if (!project.repos?.some((repo) => repo.layout === 'bare_managed')) continue
      const provider = host?.projectSession?.providers['dev.project.unbind']
      if (!provider) throw new Error('workspace_cleanup_managed_repositories_pending')
      const now = Date.now()
      await provider({
        schemaVersion: 1,
        operation: 'dev.project.unbind',
        scope,
        requestId: crypto.randomUUID(),
        nonce: crypto.randomUUID(),
        issuedAt: new Date(now).toISOString(),
        expiresAt: new Date(now + 60_000).toISOString(),
        capabilities: [...devOperationDefinitions['dev.project.unbind'].capabilities],
        resource: { kind: 'project', id: project.id, generation: 1 },
        body: { projectId: project.id, expectedVersion: project.version },
      } as DevCommand)
    }
    host?.projectSession?.archiveWorkspaceForDeletion()
    for (const session of sessions) {
      host?.computerUse?.closeForSession(session.id)
      for (const kind of ['human_embedded', 'task_owned', 'user_context'] as const) {
        const path = browserLaneProfileDirectory(
          { profileDirectory: deriveLaneProfileId(scope, session.id, kind) },
          DATA_DIR
        )
        assertWorkspaceDataPath(DATA_DIR, path)
        const stat = lstatSync(path, { throwIfNoEntry: false })
        if (stat?.isSymbolicLink()) throw new Error('workspace_cleanup_ambiguous_data')
        if (stat) rmSync(path, { recursive: true, force: true })
      }
    }
    localData.purge()
  },
  forgetWorkspace: (workspaceId) => identity.forgetWorkspace(workspaceId),
})

// Boot supervision step (#185), serialized across recompositions: the persisted
// launch journal is reconciled, so a component launch persisted by a previous
// app run is adopted (ownership re-proven against the live OS) or journaled as
// an unadoptable expected exit — never left dangling.
startupMark('runtime-host')
let bootSteps: Promise<void> = Promise.resolve()
async function runBootSteps(): Promise<void> {
  if (!host) return
  const reconcile = await reconcileSupervisionAtBoot(host)
  if (reconcile.attempted) {
    if (reconcile.error) {
      console.error(`desktop shell: supervision reconcile failed: ${reconcile.error}`)
    }
    for (const entry of reconcile.adopted) {
      console.log(
        `desktop shell: adopted the persisted ${entry.componentId} launch (pid ${entry.pid}, generation ${entry.generation})`
      )
    }
    for (const entry of reconcile.unadoptable) {
      console.log(
        `desktop shell: the persisted ${entry.componentId} launch (generation ${entry.generation}) is unadoptable; journaled as an expected exit`
      )
    }
  }
}
function queueBootSteps(): void {
  bootSteps = bootSteps.then(runBootSteps, runBootSteps)
}
// The machine's own durable Pi agent (pi-device/index.ts). It runs its Pi host on loopback with no
// account and no network, on a device-local pairing. While signed in to a cloud workspace it pairs
// to it instead and also holds the relay Adea routes that workspace's Pi turns through. Provider
// keys and turns stay on the machine.
let lastPiHostStatus: string | undefined
let piRoute: string | undefined
let lastApprovalRound: string | undefined
const logPiRoute = (route: string, line: string) => {
  if (route === piRoute) return
  piRoute = route
  lastApprovalRound = undefined
  shellLog(line)
}
function createLegacyPiDevice() {
  return createPiDeviceManager({
    dataDir: DATA_DIR,
    cloudOrigin: CLOUD_ORIGIN,
    shellOrigin: SHELL_ORIGIN,
    credentialStore,
    bundle: resolvePiHostBundle(
      process.env,
      packagedPiHostBundlePath(
        process.execPath,
        packagedManifest.appBundle !== null || isReleaseDesktopBuild(CLIENT_ROOT)
      ) ??
        developerPiHostBundlePath(
          process.env,
          isDeveloperApp() && !isReleaseDesktopBuild(CLIENT_ROOT)
        ),
      isReleaseDesktopBuild(CLIENT_ROOT)
    ),
    readSession: loadDesktopSession,
    sessionSettled: () => authStore.flushed?.() ?? Promise.resolve(),
    onHostedPairingFailed: (code) => {
      piRoute = undefined
      shellLog(
        `desktop shell: this machine could not join the signed-in workspace (${code}); it serves locally meanwhile`
      )
    },
    // Which workspace this machine serves, and why it serves only locally, each written once per change.
    onHostedPaired: (workspaceId) =>
      logPiRoute(
        `hosted:${workspaceId}`,
        `desktop shell: this machine joined the signed-in workspace ${workspaceId}`
      ),
    onServingLocally: (reason) =>
      logPiRoute(
        `local:${reason}`,
        reason === 'signed_out'
          ? 'desktop shell: nobody is signed in; this machine serves its own workspace'
          : `desktop shell: signed in, but the shell's identity is the ${identity.identityKind()} one with no signed-in workspace selected; this machine serves locally until the window opens the signed-in workspace`
      ),
    onApprovalRound: (outcome, step) => {
      // A refusal names its step (relay-keyring.ts), and a new step is logged again (adea#454).
      const said = step ? `${outcome} (${step})` : outcome
      if (said === lastApprovalRound) return
      lastApprovalRound = said
      if (outcome === 'not_manager')
        shellLog(
          "desktop shell: this machine does not manage the workspace's keyring, so it cannot approve sessions, this window's included"
        )
      else if (outcome === 'refused' || outcome === 'failed')
        shellLog(`desktop shell: the workspace's approval round was ${said}`)
      else shellLog("desktop shell: this machine answers the workspace's session approvals")
    },
    currentWorkspaceId: () =>
      identity.identityKind() === 'guest' ? undefined : identity.currentScope().workspaceId,
    localWorkspaceId: () => identity.currentScope().workspaceId,
    displayName: machineName(),
    enabled: () => piHostSwitch.enabled(),
    spendCapUsd: (workspaceId: string) => piHostSpendCaps.capUsd(workspaceId),
    platform: `${process.platform}-${process.arch}`,
    softwareVersion: APP_VERSION,
    // Kept in the shell's on-disk log too (shell-log.ts): a packaged app's stderr goes nowhere, and
    // the Pi host's state is the first thing to read when models or provider keys are missing.
    onStatus: (status) => {
      if (status === lastPiHostStatus) return
      lastPiHostStatus = status
      if (status === 'host_not_ready')
        shellLog(
          "desktop shell: this machine's Pi host is up but not ready; its requests are refused until it is"
        )
      else if (status === 'pairing_update_required')
        shellLog(
          "desktop shell: this machine's Adea version is too old for the workspace; update the app to connect it"
        )
      else if (status === 'running') shellLog("desktop shell: this machine's Pi host is running")
      else if (status !== 'idle' && status !== 'host_starting')
        shellLog(`desktop shell: this machine's Pi host is not running (${status})`)
    },
    onEnrollment: (enrollment) => {
      if (enrollment.state === 'waiting')
        shellLog(
          `desktop shell: waiting for approval of this machine; match the code there. ${piRelayApproversLine(enrollment.approvers, { recovery: 'Or use your recovery key in Settings › Machines.' })}`
        )
    },
    // A member's browser or phone session asks for this workspace's keys. On a machine that manages
    // the workspace, approving adds its key to the keyring this machine signs, so the person compares
    // both fingerprints in the app; every manager shows the request and the first answer counts.
    // This app window's own session (self-relay-sessions.ts) is approved without asking. A device or
    // session the keyring lists that first sends this machine a command asks here too (`control`).
    confirmRelaySession: (prompt, withdrawn) =>
      selfRelaySessions.accepts(prompt)
        ? Promise.resolve(true)
        : relayApprovals.confirm(prompt, withdrawn),
    // This window already runs this machine, so it is not asked about before it controls it.
    isOwnWindow: (sessionFingerprint) => selfRelaySessions.isOwnWindow(sessionFingerprint),
    // The person answers those prompts in the app window, so idle rounds wait longer while it is in
    // the background, and run at once when it is focused again (see the window's focus handler).
    relayAttended: appFocus.isFocused,
    // This window asked to be approved: rounds keep the active pace until it is.
    relayEager: () => selfRelaySessions.waiting(),
    // Encrypted cloud sync: what the person turned on in Settings › Sync, if anything.
    deviceSync: () => deviceSyncSettings.target(),
    onSyncedCopyDeleted: (found) => deviceSyncSettings.copyDeleted(found),
    // Its harness sessions (Claude Code, Codex) join the synced session history too.
    harnessSessions: () => host?.harness,
    ...(roamChats ? { roamHistory: () => roamChats.history } : {}),
    // Dev work the person's other machines ask of this one through the relay (adea#315).
    peerDevHost: () => host?.accountPeerDev,
    ...(roamOwner && roamChats
      ? {
          signedInRoam: {
            begin: () => void roamOwner.control('begin'),
            starting: () => ['installing', 'starting'].includes(roamOwner.status().state),
            shared: () => !identity.personalWorkspace(),
            paid: (workspaceId) => roamOwner.session(workspaceId)?.paid === true,
            started: (workspaceId, relay) => {
              signedInRoam = { workspaceId, relay }
            },
            turns: (workspaceId) => {
              const turns = createRoamTurns({
                dir: join(DATA_DIR, 'roam-relay', 'runs', workspaceId),
                // Past the list of chats: a shared workspace must not be told the personal one's.
                session: (id, given) =>
                  roamChats.session(id, given) ??
                  (given?.memory === false ? roamOwner.session(id, { closed: true }) : undefined),
                current: () => workspaceId,
                members: true,
                toolQuestions: roamToolQuestions,
                log: shellLog,
              })
              signedInTurns = { workspaceId, turns }
              return turns
            },
          },
        }
      : {}),
  })
}
const piDevice = agentOwner === 'legacy' ? createLegacyPiDevice() : undefined
wakeRelayApprovals = () => piDevice?.wakeRelayApprovals()
// A refresh rotates the credential and Adea refuses the old one at once, so the running relay
// rounds take the new one now, not at the next relaunch. A new sign-in is written down, and every
// clear with its reason.
let loggedSessionId: string | null | undefined
try {
  loggedSessionId = loadDesktopSession()?.sessionId ?? null
} catch {
  loggedSessionId = undefined
}
/** Which account this computer's terminals belong to, so only another account's sign-in ends them. */
const terminalAccount = createTerminalAccount(identity.personalWorkspaceId())
/**
 * Ends every Adea terminal in a scope other than the active one. A workspace switch keeps those
 * shells alive for the return to that workspace; signing out, switching accounts, or an ended or
 * removed account leaves them unreachable, so they are stopped instead.
 */
function endOtherScopeTerminals(reason: string): void {
  const terminal = host?.terminal
  if (!terminal) return
  void terminal.endOtherScopeTerminals(reason).then(
    (ended) => {
      if (ended > 0)
        shellLog(
          `desktop shell: ended ${ended} terminal${ended === 1 ? '' : 's'} from other accounts or workspaces (${reason})`
        )
    },
    () => undefined
  )
}
/** Whether the shell has returned to its signed-out device-local identity. */
function signedOutDeviceLocal(): boolean {
  if (identity.identityKind() !== 'guest') return false
  try {
    return loadDesktopSession() === null
  } catch {
    // A credential store that cannot be read is not proof of a sign-out.
    return false
  }
}
onUserSessionWritten = (write) => {
  let sessionId: string | null | undefined = null
  if (write.change === 'saved') {
    try {
      sessionId = loadDesktopSession()?.sessionId ?? null
    } catch {
      sessionId = undefined
    }
  }
  const line = userSessionWriteLine(write, loggedSessionId, sessionId, identity.identityKind())
  if (line) shellLog(line)
  if (write.change === 'cleared') loggedSessionId = null
  else if (sessionId) loggedSessionId = sessionId
  // Signing out stops that account's chat connections now, not at the next check.
  localAgent?.messaging?.refresh()
  if (piDevice) void piDevice.reconcile()
  if (write.change === 'cleared') {
    void roamOwner?.apply()
    terminalAccount.signedOut()
    endOtherScopeTerminals('sign-out')
  }
}
// A quit by signal (logout, Activity Monitor, `kill`) reaches the packaged shell as `before-quit`:
// Electrobun hears SIGINT and SIGTERM natively, and `quitOnHangup` passes SIGHUP on. The signal
// handlers of shell-exit.ts run only where the shell is not in Electrobun's worker.
let devControlUiBridge: DevControlUiBridge | undefined
let devControlServer: DevControlServer | undefined
/** Developer app only: exit so `desktop:live` starts a new shell (or the whole app) again. */
function exitForRunnerRestart(target: 'shell' | 'full'): never {
  devControlServer?.close()
  devControlUiBridge?.close()
  instanceActivation?.close()
  process.exit(
    target === 'full' ? DEV_CONTROL_FULL_RESTART_EXIT_CODE : DEV_CONTROL_SHELL_RESTART_EXIT_CODE
  )
}
if (process.env.ADEA_CLIENT_DEV_URL) {
  const controlSocket = devControlSocketPath(DATA_DIR)
  const devCheckout = process.env.ADEA_DEV_WORKTREE_PATH ?? process.cwd()
  process.env[DEV_CONTROL_SOCKET_ENV] = controlSocket
  const shimPath = ensureDevControlShim({
    checkout: devCheckout,
    socketPath: controlSocket,
    log: shellLog,
  })
  if (shimPath) process.env[DEV_CONTROL_CLI_ENV] = shimPath
  devControlUiBridge = createDevControlUiBridge({
    publish: (event, payload) => gateway.publish(event, payload),
  })
  devControlServer = serveDevControl(
    controlSocket,
    createDevControlHandlers({
      appVersion: APP_VERSION,
      pid: process.pid,
      dataDir: DATA_DIR,
      socketPath: controlSocket,
      ...(shimPath ? { shimPath } : {}),
      checkout: devCheckout,
      viteUrl: process.env.ADEA_CLIENT_DEV_URL,
      shellPort: PORT,
      isWindowFocused: appFocus.isFocused,
      focusWindow: () => presentDesktopShellWindow(),
      herdrState: () => ({
        status: coreHost?.state().status ?? 'disabled',
        terminals: coreHost?.terminals().size ?? 0,
      }),
      requestRestart: (target) => {
        if (target === 'vite') {
          const runnerPid = Number.parseInt(process.env.ADEA_LIVE_RUNNER_PID ?? '', 10)
          if (Number.isFinite(runnerPid) && runnerPid > 0) {
            try {
              process.kill(runnerPid, 'SIGUSR1')
            } catch {
              // Runner already gone.
            }
          }
          return
        }
        exitForRunnerRestart(target)
      },
      runtimeScope: () => {
        try {
          return identity.currentScope()
        } catch {
          return undefined
        }
      },
      dispatchRuntime: (command) => authority.dispatchLocal(INTERNAL_DISPATCH_MARKER, command),
      invokeShell: (cmd, args) => Promise.resolve(baseInvoke(cmd, args)),
      terminals: {
        list: () =>
          [...(coreHost?.terminals().values() ?? [])].map((record) => ({
            id: record.name?.startsWith('adea-') ? record.name.slice(5) : record.address,
            ...(record.name ? { name: record.name } : {}),
            address: record.address,
            state: record.state,
            ...(record.cwd ? { cwd: record.cwd } : {}),
            ...(record.pid != null ? { pid: record.pid } : {}),
            ...(record.labels?.['adea.session']
              ? { sessionId: record.labels['adea.session'] }
              : {}),
            ...(record.labels?.['adea.worktree']
              ? { worktreeId: record.labels['adea.worktree'] }
              : {}),
            ...(record.status?.state ? { agentStatus: record.status.state } : {}),
          })),
        send: async (terminalAddressOrId, text) => {
          const terminal = host?.terminal
          if (!terminal) throw new Error('Dev Runtime is not bound to an active workspace yet.')
          const record = [...(coreHost?.terminals().values() ?? [])].find(
            (candidate) =>
              candidate.address === terminalAddressOrId || candidate.name === terminalAddressOrId
          )
          const terminalId = (record?.name ?? terminalAddressOrId).replace(/^adea-/, '')
          const sent = await terminal.sendText({ terminalId, text })
          if (!sent.ok) throw new Error(sent.message)
          return sent.bytes
        },
        read: async (terminalAddressOrId, lines = 120) => {
          if (!coreHost) throw new Error('Local terminals are disabled in client-only mode.')
          const match = [...coreHost.terminals().values()].find(
            (record) =>
              record.address === terminalAddressOrId ||
              record.name === terminalAddressOrId ||
              record.name === `adea-${terminalAddressOrId}`
          )
          const address = match?.address ?? terminalAddressOrId
          const result = await coreHost
            .connection()
            .request<{ text: string }>('terminal.read', { terminal: address, lines })
          return result.text
        },
      },
      uiBridge: devControlUiBridge,
    }),
    { log: shellLog }
  )
}
let cortanaPid: number | undefined
const exitShell = installShellExit({
  stopOwned: () => {
    roamStopping = true
    // One at a time: a window that is closed already must not keep the rest from stopping.
    for (const stop of [
      // Pop-outs are remembered for the next start; the capture shortcut is released.
      () => appWindows.closeAllForQuit(),
      () => windowEventRate.dispose(),
      () => windowOpacity.dispose(),
      () => linuxCefFocus.dispose(),
      () => fileStreamRelay.stop(),
      () => stopPersonalAppsWatch(),
      () => windowCapture.dispose(),
      // Its `gsettings monitor` child would outlive the shell.
      () => systemTheme.dispose(),
      // So would the player of a long completion sound.
      () => completionSoundPlayer.stop(),
      // And every `notify-send` whose notice is still up.
      ...[...noticeCommands].map((command) => () => command.kill()),
      // An agent this quit ends is not an agent the person stopped: its step is handed back.
      () => automationStepWorker?.stop(),
      // A quitting shell stops answering later launches first, so an update's relaunch waits for
      // the port instead of exiting on this window.
      () => devControlServer?.close(),
      () => devControlUiBridge?.close(),
      () => instanceActivation?.close(),
      () => localAgent?.messaging?.close(),
    ]) {
      try {
        stop()
      } catch {
        // A closed window or another owned helper cannot abandon the agent drain.
        shellLog('desktop shell: UI cleanup unavailable during owned process drain')
      }
    }
    // App sidecars are asked to stop, and ended if they don't; the quit waits for them.
    const sidecarsStopped = appPackages.terminateOnExit().catch(() => undefined)
    return stopDesktopOwnedProcesses(
      () => {
        cortanaPid = cortanaAddOn.terminateOnExit()
      },
      async () => {
        if (roamLifecycle) {
          // Opening may have the selected owner in its exclusive refresh slot.
          // Wait for that exact opening to settle before asking the same owner to quit.
          await roamCompositionOpening
          try {
            roamReadPilot?.dispose()
            roamReadPilot = undefined
          } catch {
            shellLog('desktop shell: Roam read composition disposal unavailable')
          }
          const confirmed = await roamLifecycle.drain()
          shellLog(`desktop shell: Roam owned drain ${confirmed ? 'confirmed' : 'unconfirmed'}`)
        } else
          await Promise.all([
            piDevice?.stop(),
            roamOwner?.close(),
            roamMemory.stop(),
            roamMachines.stop(),
          ])
        await sidecarsStopped
      },
      async () => Promise.all([host?.stopActions?.(), shellVoice.dispose()])
    )
  },
  execPath: process.execPath,
  parentPid: () => process.ppid,
  // The app sidecars that haven't stopped yet, and later what ignores the signal it was sent.
  stopNow: () => {
    void appPackages.terminateOnExit(true).catch(() => undefined)
    killAfterQuit([cortanaPid, piDevice?.hostPid()])
  },
  // The framework's types leave Electrobun's own emitter out.
  app: (electrobunBun as unknown as { default: { events: QuitEvents } }).default.events,
})
quitOnHangup()
if (agentOwner === 'roam') {
  // Defer the canonical signal exit path until after the window callback returns.
  // This does not claim cancellation of every native menu quit path.
  requestQualificationQuit = () => {
    qualificationQuitRequested = true
    setTimeout(() => void exitShell(), 0)
  }
  if (qualificationQuitRequested) requestQualificationQuit()
}
// The Pi host runs by default: it starts now unless an active Cortana add-on is about to hand it a
// lane, and is reconciled again once the add-on has resumed or failed to. A resume that throws or
// never settles must not leave the machine without its Pi host (and so without models).
if (piDevice) {
  let cortanaAvailability: string
  try {
    cortanaAvailability = cortanaAddOn.availability()
  } catch {
    cortanaAvailability = 'corrupt'
  }
  if (cortanaAvailability !== 'active') void piDevice.reconcile()
  void cortanaAddOn
    .resume()
    .then(
      (resumed) => {
        if (resumed && !resumed.ok)
          shellLog(`desktop shell: the Cortana add-on did not resume (${resumed.code})`)
      },
      () => shellLog('desktop shell: the Cortana add-on did not resume (threw)')
    )
    .finally(() => void piDevice.reconcile())
  // Cortana activation can take a while; the Pi host does not wait on it for longer than this.
  setTimeout(() => void piDevice.reconcile(), PI_HOST_BOOT_FALLBACK_MS).unref?.()
} else if (roamLifecycle && roamHost && roamQualification && !qualificationQuitRequested) {
  // The same canonical shell exit handler is already installed. Do not start another owner.
  void roamLifecycle.start().then((started) => {
    shellLog(`desktop shell: Roam qualification start ${started ? 'confirmed' : 'unavailable'}`)
    if (!started || qualificationQuitRequested || roamStopping) return
    // Even the real read composition uses the qualification's no-credential port.
    // There is no trusted handoff or workspace mapping in this accountless lane.
    // Register only the opening, not the initial start: a quit before start must fence launch.
    roamCompositionOpening = openDesktopRoamReadPilot(
      {
        enabled: true,
        host: roamHost,
        identity,
        release: roamQualification.release,
        companion: roamQualification.companion,
      },
      async () => accountlessQualificationKeychain()
    )
      .then((candidate) => {
        if (qualificationQuitRequested || roamStopping) {
          candidate?.dispose()
          return
        }
        roamReadPilot = candidate
        const status = candidate ? 'ready' : 'unavailable'
        shellLog(`desktop shell: Roam qualification read composition ${status}`)
      })
      .catch(() => shellLog('desktop shell: Roam qualification read composition unavailable'))
  })
}
identity.onBindingChanged((reason) => {
  shellLog(`desktop shell: the identity is now the ${identity.identityKind()} one (${reason})`)
  // Every channel was revoked: each pop-out loads again and handshakes under the new scope.
  appWindows.reloadAll()
  recomposeHost()
  queueBootSteps()
  localAgent?.messaging?.refresh()
  if (piDevice) void piDevice.reconcile()
  void roamOwner?.apply()
  // A workspace switch keeps other scopes' shells (they return when that workspace is opened
  // again). Signing out, switching accounts, or an ended/removed account does not: end them on
  // the recomposed host, whose scope is the one that stays.
  if (reason === 'unbound' || signedOutDeviceLocal()) {
    terminalAccount.signedOut()
    endOtherScopeTerminals(reason === 'unbound' ? 'sign-out' : 'signed out')
  } else if (terminalAccount.became(identity.personalWorkspaceId()))
    endOtherScopeTerminals('account switch')
})
queueBootSteps()
void roamOwner?.apply()
void host
if (signedOutDeviceLocal()) endOtherScopeTerminals('signed out')

/**
 * The one-time launch bootstrap rides only the app window's own document
 * load: a browser-context request carries fetch metadata (`Sec-Fetch-Dest:
 * document` with a trusted site value). A header-less local process — curl,
 * a script, any non-browser client — receives HTML without the credential,
 * so the launch bootstrap cannot be retrieved by omitting Origin/Sec-Fetch
 * headers, and using it still requires passing the trusted-origin gate at
 * the handshake.
 */
function shouldInjectBootstrap(request: Request): boolean {
  const secFetchSite = request.headers.get('sec-fetch-site')
  const secFetchDest = request.headers.get('sec-fetch-dest')
  return (secFetchSite === 'none' || secFetchSite === 'same-origin') && secFetchDest === 'document'
}

/** What the page must know before the bridge script runs. */
function launchScript(bootstrap: string | undefined, windowId?: string): string {
  const values = {
    ...(bootstrap ? { __ADEA_LAUNCH_BOOTSTRAP__: bootstrap } : {}),
    ...(bootstrap && windowId ? { __ADEA_APP_WINDOW__: windowId } : {}),
    // The page starts sign-in with this app's own callback (see AUTH_CALLBACK_URL).
    ...(agentOwner === 'roam' ? {} : { __ADEA_DESKTOP_AUTH_CALLBACK__: AUTH_CALLBACK_URL }),
  }
  return Object.entries(values)
    .map(([name, value]) => `window.${name}=${JSON.stringify(value)}`)
    .join(';')
}

function injectBridge(html: string, request: Request): string {
  if (html.includes('/__adea/bridge.js')) return html
  // The one-time launch bootstrap rides only this injected script tag: it is
  // the trusted window's handshake capability (the bridge script itself
  // carries no secrets).
  // A pop-out's document load earns that window's own bootstrap, and tells the page its window.
  const popOut = appWindowIdOf(request.url)
  const windowId = popOut !== undefined && appWindows.isOpen(popOut) ? popOut : undefined
  const bootstrap = shouldInjectBootstrap(request)
    ? windowId
      ? gateway.windowBootstrapToken(windowId)
      : gateway.bootstrapToken()
    : undefined
  return insertHeadScripts(
    html,
    `<script>${launchScript(bootstrap, windowId)}</script><script src="/__adea/bridge.js"></script>`
  )
}

booted = true
bootComplete()
startupMark('boot-ready')
// The pop-outs open at the last quit, in this workspace, come back beside the main window.
if (appWindows.restore() > 0) shellLog('desktop shell: reopened the windows from the last session')
