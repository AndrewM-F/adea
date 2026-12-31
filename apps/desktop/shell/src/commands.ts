// Desktop command surface (the shell side of `apps/web/src/lib/desktop-bridge`).
// File-backed state under the app data directory. The auth vault entries
// (pending attempt, user session, temporary workspace credential) live in the
// OS credential store via `desktop-auth-store.ts`; local content and memory are
// still AES-GCM under the device key. The observable command contract is
// unchanged — see docs/specs/desktop-auth.md and docs/specs/local-content.md for
// the behaviours these implement and the documented replacements.
//
// This registry sits behind the M10 channel gate (issue #33): the loopback
// server refuses any request that has not authenticated to the shell channel
// (see src/dev-runtime/channel/), so a handler here runs only for the app's
// own window. Privileged `dev.*` operations do NOT register here — they belong
// to the authenticated Dev Runtime channel under src/dev-runtime/.
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { version as packagedVersion } from '../../package.json'
import {
  createDesktopAuthStore,
  createSystemKeychainPort,
  readSettledCredential,
  type DesktopAuthKeychainPort,
  type DesktopAuthStore,
} from './desktop-auth-store'
import { desktopSignInFailureLine } from './auth-callback'
import { userSessionClearReason } from './desktop-session-writes'
import { isAppIconVariant, type AppIconVariant } from './app-icon'
import { NO_SYSTEM_THEME, type SystemThemeHost } from './system-theme'
import type { WindowOpacityHost } from './window-opacity'
import {
  installedExternalEditors,
  MAX_FILE_OPENERS,
  normalizeFileExtension,
  type ExternalEditor,
} from './external-editors'
import { installedServiceClis, type ServiceCli } from './service-clis'
import { installedExternalTerminals, type ExternalTerminal } from './external-terminals'
import type { VoiceHost } from '@adea-ai/app-framework/voice-host'
import { runVoiceCommand } from './voice'
import { FileChooserMissingError, FilePickerBusyError } from './folder-picker'
import type { LoginItem } from './login-item'
import { loadDeviceKey } from './device-key'
import { ModelMetadataUnavailable } from '@adea-ai/api-client/model-projections'
import { normalizeContentSynchronizationPolicy } from '@adea-ai/types'
import { HomeBackupError } from './local-agent/home-backup-format'
import { createFileAtomicSync, prepareFileAtomicSync, writeFileAtomicSync } from './atomic-file'
import {
  CONTENT_ID_PATTERN,
  dropDeletedRecords,
  copyContentIndex,
  keptContentRecords,
} from './content-index-recovery'
import { removeDeadTemporaries } from './dead-temporaries'
import { damagedSettings } from './damaged-settings'
import { readJsonStateForUpdate } from './json-state-file'
import { readStateFile } from './state-file'
import { createDesktopPreferencesStore } from './desktop-preferences-store'
import { desktopRendererFor } from './desktop-renderer'
import { saveRendererStorageSnapshot } from './renderer-storage-carryover'
import { createMacPermissionService, type MacPermissionService } from './desktop-permissions'
import { installForegroundNotificationPresenter } from './mac-permissions-native'
import {
  createNotificationPermission,
  type NotificationPermission,
} from './notifications/notification-permission'
import type { NoticeTarget } from './notifications/desktop-notices'
import type { NativeNotificationApi } from './notifications/harness-run-notifications'
import { readNotificationPreferences } from './notifications/notification-preferences'
import type { CompletionSoundPlayer } from './notifications/completion-sound'
import { isCompletionSound } from '@adea-ai/types/notification-preferences'
import { defaultRunAsync, devPullStatusAsync } from './dev-pull'
import type { UiBridgeReply } from './dev-control/ui-bridge'
import { withCortanaRelease, type CortanaReleaseFeed } from './cortana-add-on/download'
import {
  cortanaWorkspaceLane,
  isCortanaProjectId,
  type CortanaAddOnHost,
  type CortanaWorkspaceLane,
} from './cortana-add-on/host'
import { credentialStoreRefusal } from './bun/boot-credential-store'
import type { KeyringProblem } from './dev-runtime/vault'
import type { LocalAgent, LocalAgentRequest, LocalAgentResponse } from './local-agent/service'
import type { KeptStore } from './store-good-copy'
import { roamPilotUnavailable } from './local-agent/roam-pilot'
import { ExternalAgentRefusal } from './local-agent/external-agents'

/** What the window may ask of the signed-in workspace's external agent links. */
const SIGNED_IN_EXTERNAL_METHODS = new Set([
  'list',
  'view',
  'connect',
  'connector',
  'renewConnector',
  'saveWebhook',
  'fileSharing',
  'setFileSharing',
  'ping',
  'unlink',
  'deliver',
  'deliverToGroup',
  'deliveries',
  'workingStatus',
  'retry',
  'held',
  'acknowledge',
  'discard',
])
import {
  USAGE_LIMIT_PROVIDERS,
  type UsageLimitProvider,
  type UsageLimitsHost,
} from './usage-limits'
import type { ProviderProfilesHost } from './provider-profiles'
import { AutomationRefusal, type AutomationsHost } from './pi-device/local-automations'
import { StandingRuleRefusal, type StandingRulesHost } from './pi-device/local-standing-rules'
import type { RelayApprovalPrompt } from './pi-device/relay-approval-queue'
import {
  isTerminalAppearance,
  setTerminalAppearance,
} from './dev-runtime/terminal/terminal-appearance'
import {
  MemoryStoreError,
  assertMemoryWorkspaceId,
  createMemoryStore,
  type MemoryStore,
} from './memory/store'
import {
  createUpdater,
  parseUpdateChannel,
  parseUpdateInstall,
  type DesktopUpdater,
} from '@adea-ai/app-framework/desktop-updater'
import { rendererStartupLines } from './startup-marks'
import { appPackagesCommands, type AppPackagesHost } from './app-packages/host'
import type { AppWindows } from './app-windows'
import { WINDOW_CAPTURE_SHORTCUTS, type WindowCaptureHost } from './window-capture'

// The version this shell reports; the packaged entry passes the version
// Electrobun recorded in the bundle (bun/index.ts).
/** Where Adea's signed desktop releases are published. */
export const ADEA_REPOSITORY = 'adea-ai/adea'
const PACKAGE_VERSION = process.env.ADEA_APP_VERSION ?? packagedVersion

// Local content identifiers are identities, never paths: the spec pins
// canonical UUIDs (docs/specs/local-content.md) and the transitional store
// already mints 128-bit hex ids, so the guard accepts exactly those two
// shapes. Every handler that turns an id into a filename re-checks the shape
// first, so a hostile id cannot escape the content directory.
/** A picker that found no chooser answers `chooserMissing`; any other failure stays a failure. */
function chooserMissing(error: unknown): { paths: readonly string[]; chooserMissing: true } {
  if (error instanceof FileChooserMissingError) return { paths: [], chooserMissing: true }
  throw error
}

function contentId(value: unknown): string {
  const id = String(value ?? '')
  if (!CONTENT_ID_PATTERN.test(id)) throw new Error('invalid content id')
  return id
}

/** The identity of a local-content file, so a cached read is reused only while it is unchanged. */
function localContentFileIdentity(path: string): string | undefined {
  try {
    const stat = statSync(path, { bigint: true })
    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`
  } catch {
    return undefined
  }
}

const searchCacheKey = (workspaceId: string, id: string) => `${workspaceId}\0${id}`

/**
 * Shell-side defense in depth for `desktop_auth_start`: the client validates
 * the full authorization URL (docs/specs/desktop-auth.md); the shell refuses
 * to open anything that is not a credential-free authorize URL on the one
 * canonical cloud origin.
 */
/** Results a local-content search returns when the caller names no smaller page. */
const LOCAL_CONTENT_SEARCH_MAX_RESULTS = 100

export function localContentSearchLimit(value: unknown): number {
  const requested = typeof value === 'number' ? Math.floor(value) : Number.NaN
  return Number.isFinite(requested) && requested > 0
    ? Math.min(requested, LOCAL_CONTENT_SEARCH_MAX_RESULTS)
    : LOCAL_CONTENT_SEARCH_MAX_RESULTS
}

export function isAuthorizationUrlOn(url: string, cloudOrigin: string): boolean {
  try {
    const parsed = new URL(url)
    const cloud = new URL(cloudOrigin)
    return (
      parsed.origin === cloud.origin &&
      parsed.pathname === '/api/auth/desktop/authorize' &&
      parsed.username === '' &&
      parsed.password === '' &&
      parsed.hash === ''
    )
  } catch {
    return false
  }
}

const MAIL_LINK_FIELDS: ReadonlySet<string> = new Set(['to', 'cc', 'bcc', 'subject', 'body'])

/**
 * A mail link that only fills in a message: no other field (some mail programs attach a file one
 * names), no control character that could add a header, and nothing raw that could end the argument
 * a mail program is started with.
 */
function isPlainMailLink(link: URL): boolean {
  if (/[\s"\\<>|^`]/.test(link.href)) return false
  if (/\p{Cc}/u.test(decodeURIComponent(link.pathname))) return false
  return [...link.searchParams].every(([field, value]) => {
    const name = field.toLowerCase()
    const text = name === 'body' ? value.replace(/[\r\n\t]/g, '') : value
    return MAIL_LINK_FIELDS.has(name) && !/\p{Cc}/u.test(text)
  })
}

/**
 * External-link handoff guard: the window's window.open cannot leave the
 * app, so feedback, help, and source links route through the shell. Only
 * plain credential-free web links and mail links are openable — other scheme
 * handlers (file:, javascript:, custom app schemes) are refused.
 */
export function isExternalOpenableUrl(url: string): boolean {
  try {
    const parsed = new URL(url)
    if (parsed.protocol === 'mailto:') return isPlainMailLink(parsed)
    return (
      (parsed.protocol === 'https:' || parsed.protocol === 'http:') &&
      parsed.username === '' &&
      parsed.password === ''
    )
  } catch {
    return false
  }
}

/** Whether the system browser took a link. A failure names how, never the link itself. */
export type SystemBrowserOpenResult =
  | { opened: true }
  | { opened: false; command: string; exitCode?: number; error?: string }

/** How long an opener may run before it counts as having handed the link over. */
const SYSTEM_BROWSER_OPEN_WAIT_MS = 10_000

type SystemBrowserSpawn = (command: string[]) => { exited: Promise<number> }

/**
 * Hands a link to the system browser and reports whether that worked. `open`, `xdg-open` and
 * `rundll32` exit 0 once the link is handed over, and non-zero when there is no browser or handler
 * for it; an opener still running after a while (some `xdg-open` handlers wait) counts as opened.
 * A failure is logged with the command and its exit code only: the URL carries the sign-in state.
 */
export async function openInSystemBrowser(
  url: string,
  options: {
    platform?: NodeJS.Platform
    spawn?: SystemBrowserSpawn
    waitMs?: number
    log?: (line: string) => void
  } = {}
): Promise<SystemBrowserOpenResult> {
  const platform = options.platform ?? process.platform
  const command =
    platform === 'darwin'
      ? ['open', url]
      : platform === 'linux'
        ? ['xdg-open', url]
        : ['rundll32', 'url.dll,FileProtocolHandler', url]
  const spawn =
    options.spawn ?? ((argv: string[]) => Bun.spawn(argv, { stdout: 'ignore', stderr: 'ignore' }))
  const log = options.log ?? ((line: string) => console.warn(line))
  const name = command[0]!
  let exitCode: number | 'running'
  try {
    const child = spawn(command)
    let timer: ReturnType<typeof setTimeout> | undefined
    exitCode = await Promise.race([
      child.exited,
      new Promise<'running'>((resolve) => {
        timer = setTimeout(() => resolve('running'), options.waitMs ?? SYSTEM_BROWSER_OPEN_WAIT_MS)
      }),
    ]).finally(() => clearTimeout(timer))
  } catch (error) {
    const reason =
      error instanceof Error ? ((error as NodeJS.ErrnoException).code ?? error.name) : 'error'
    log(`[system-browser] ${name} could not start: ${reason}`)
    return { opened: false, command: name, error: reason }
  }
  if (exitCode === 'running' || exitCode === 0) return { opened: true }
  log(`[system-browser] ${name} exited with code ${exitCode}; the browser did not open`)
  return { opened: false, command: name, exitCode }
}

/**
 * `rehandshake` is set only by the shell entry's identity family when the call
 * changed the active Dev scope and so revoked every channel, including the
 * caller's: it is a fresh single-use launch bootstrap, delivered only in the
 * reply to an authenticated trusted-window request, which the injected bridge
 * consumes in its closure to re-handshake (it never reaches the renderer).
 */
export type BridgeResult =
  | { ok: true; value: unknown; rehandshake?: string }
  | { ok: false; error: string }

/** Runs a memory command; any failure that is not a typed store refusal or
 *  the workspace gate reads as `memory_unavailable`, so no filesystem or
 *  crypto detail ever reaches the renderer. */
function memoryCommand<T>(run: () => T): T {
  try {
    return run()
  } catch (error) {
    if (error instanceof MemoryStoreError) throw error
    if (
      error instanceof Error &&
      (error.message === 'memory_workspace_unauthorized' ||
        error.message === 'workspace_cleanup_pending')
    )
      throw error
    throw new Error('memory_unavailable', { cause: error })
  }
}

const DEVICE_SYNC_COMMANDS = [
  'device_sync_status',
  'device_sync_set_kind',
  'device_sync_now',
  'device_sync_delete_copy',
  'device_sync_synced_refresh',
  'device_sync_synced_open',
  'device_sync_synced_download',
] as const

/** The cloud sync commands: the injected ones, or refusals where this shell has none. */
function deviceSyncHandlers(
  injected: Readonly<Record<string, (args?: Record<string, unknown>) => unknown>> | undefined
): Record<string, (args?: Record<string, unknown>) => unknown> {
  return Object.fromEntries(
    DEVICE_SYNC_COMMANDS.map((command) => [
      command,
      injected?.[command] ?? (() => Promise.reject(new Error('device_sync_unavailable'))),
    ])
  )
}

function refuseCortana(result: { ok: false; code: string }): never {
  throw new Error(result.code)
}

/**
 * The window names only the Cortana project for its own workspace. Everything else in the lane
 * (workspace, scope digest, approving principal) comes from the shell's own identity, so a window
 * can never bind another workspace or present a scope it made up. The other workspaces this
 * machine already mapped keep their lanes.
 */
function cortanaActivationLanes(
  args: Record<string, unknown> | undefined,
  owner: Readonly<{ workspaceId: string; accountId: string | undefined }>,
  mapped: readonly CortanaWorkspaceLane[]
): CortanaWorkspaceLane[] {
  const projectId = args?.projectId
  if (!isCortanaProjectId(projectId) || !owner.accountId || !UUID_SHAPE.test(owner.accountId))
    throw new Error('lane_invalid')
  return [
    ...mapped.filter((lane) => lane.workspaceId !== owner.workspaceId),
    cortanaWorkspaceLane({
      workspaceId: owner.workspaceId,
      projectId,
      accountId: owner.accountId,
    }),
  ]
}

const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * The project a new mapping starts from: Cortana's own default project, where its sources land
 * unless the owner names another. A made-up per-workspace id mapped an empty project.
 */
const SUGGESTED_CORTANA_PROJECT = 'default'

/** A new file for Cortana's memory export in the folder the owner picked. */
function cortanaExportFile(folder: unknown, at: Date): string {
  if (typeof folder !== 'string' || !isAbsolute(folder))
    throw new Error('export_destination_invalid')
  const stamp = at
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}Z$/, 'Z')
  return join(folder, `cortana-memory-${stamp}.json`)
}

function isStringRecord(value: unknown): value is Record<string, string> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Object.values(value).every((entry) => typeof entry === 'string')
  )
}

// The renderer gets the host's own sentence for a refusal, never a path or a token.
async function profileCall<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (error) {
    throw new Error(
      error instanceof Error && typeof (error as { code?: unknown }).code === 'string'
        ? error.message
        : 'That account change did not finish.',
      { cause: error }
    )
  }
}

export function createCommandSurface(
  dataDir: string,
  options?: {
    /**
     * The shell's lasting log (shell-log.ts). `desktop_auth_note_failure` writes there, so a
     * sign-in that did not finish can be diagnosed afterwards. Defaults to the console.
     */
    log?: (line: string) => void
    macPermissions?: MacPermissionService
    /**
     * Settings › Notifications (`notifications_status`, `notifications_open_settings`,
     * `notifications_send_test`, notification-permission.ts). Defaults to one over
     * `macPermissions` and `notificationApi`.
     */
    notificationPermission?: NotificationPermission
    /**
     * The native notification API Send test posts through (Electrobun's `Utils`). Absent, a test
     * reports that it could not be sent.
     */
    notificationApi?: NativeNotificationApi
    onChatPresentation?: (focusedSessionId: string | undefined, windowId: string) => void
    /** The Agent conversation a window shows, or none; a hint like `onChatPresentation`. */
    onConversationPresentation?: (channelId: string | undefined, windowId: string) => void
    /** The workspace memory store; production shares one instance with the
     *  Dev Runtime launch path. Defaults to a store over this data dir. */
    memory?: MemoryStore
    /**
     * The shell-owned authorized workspace (the active Dev scope's
     * workspace). Memory commands refuse any other workspace id; absent, every
     * memory command fails closed.
     */
    authorizedWorkspaceId?: () => string | undefined
    /** Production deletion fence checks the stored content owner as well as renderer input. */
    assertWorkspaceActive?: (workspaceId: string) => void
    /**
     * The native folder picker behind `desktop_folder_pick`; production wires
     * Electrobun's `Utils.openFileDialog` (directory-only, single selection).
     * Absent, the command refuses with `folder_picker_unavailable` — the
     * renderer's typed path input stays the fallback.
     */
    pickFolder?: (request: Readonly<{ startingFolder?: string }>) => Promise<readonly string[]>
    /**
     * Settings › Notifications › Completion sound (`completion_sound_preview`,
     * `completion_sound_status`, `completion_sound_choose`). Absent, preview plays nothing and
     * choosing a file refuses with `completion_sound_unavailable`.
     */
    completionSound?: CompletionSoundPlayer
    /** The native file picker behind `desktop_file_pick` (files only, several at once). */
    pickFiles?: (request: Readonly<{ startingFolder?: string }>) => Promise<readonly string[]>
    /**
     * Changes the Dock icon while the app runs (`desktop_app_icon_apply`).
     * Resolves whether the icon actually changed; absent, the command answers
     * `applied: false` and the persisted choice waits for a shell that can.
     */
    setAppIcon?: (variant: AppIconVariant) => Promise<boolean>
    /**
     * The one cloud origin this run targets (resolved once at boot, see
     * cloud-proxy.ts). Sign-in only opens authorize URLs on this origin; absent,
     * `desktop_auth_start` refuses every URL rather than guessing an origin.
     */
    cloudOrigin?: string
    /** Hands a link to the system browser; tests inject one. Defaults to `openInSystemBrowser`. */
    openBrowser?: (url: string) => Promise<SystemBrowserOpenResult>
    /**
     * The OS credential store behind the auth vault entries
     * (`desktop_auth_attempt_*`, `desktop_user_session_*`,
     * `desktop_temporary_workspace_*`). Production uses the macOS system
     * keychain; tests inject an in-memory port. Absent, the system keychain is
     * used and an unavailable store fails closed (never a file fallback).
     */
    authKeychain?: DesktopAuthKeychainPort
    /**
     * The shell's one auth store, shared with the identity consumers that read
     * the signed-in session (see `createDesktopSessionLoader`). Absent, one is
     * built over `authKeychain`.
     */
    authStore?: DesktopAuthStore
    /**
     * Refreshes the signed-in session for a window (`desktop_user_session_refresh`,
     * desktop-session-refresh.ts), so the rotated credential is saved by the shell and shared by
     * every window. Absent, the command is refused and the window refreshes on its own.
     */
    sessionRefresher?: Readonly<{
      refresh(presented: unknown, refused?: boolean): Promise<unknown>
    }>
    /** The running app version (`adea_app_version`); defaults to the package version. */
    appVersion?: string
    /**
     * Signed updates (`desktop_update_*`, the framework's desktop updater). Absent, the
     * update commands report that updates are unavailable for this build.
     */
    updates?: DesktopUpdater
    /**
     * Requests waiting for this machine's approval (`relay_approvals_list`,
     * `relay_approval_answer`), whatever their kind.
     * Absent, nothing is waiting and every answer is refused.
     */
    relayApprovals?: Readonly<{
      list(): readonly RelayApprovalPrompt[]
      answer(requestId: string, approved: boolean): boolean
      pendingEnrollment?(workspaceId: string):
        | Readonly<{
            code: string
            expiresAt: string
            denied?: true
            deviceId?: string
            approvers?: readonly Readonly<{
              deviceId: string
              name: string
              online?: boolean
              lastSeenAt?: string
            }>[]
          }>
        | undefined
      retryEnrollment?(workspaceId: string): Promise<boolean>
      /** This machine's runtime node and relay device ids for the workspace (`relay_this_device`). */
      thisDevice?(
        workspaceId: string
      ): Readonly<{ runtimeNodeId: string; deviceId: string }> | undefined
      /** On a manager machine: who manages the workspace's devices (`relay_device_set_manager`). */
      setDeviceManager?(workspaceId: string, deviceId: string, manage: boolean): Promise<string>
      /** On a manager machine: revokes another machine's key (`relay_device_revoke`). */
      revokeDevice?(workspaceId: string, deviceId: string): Promise<string>
      /**
       * On the genesis machine, once: which of the owner's machines may manage beside it
       * (`relay_manager_choice`); null when there is nothing to ask.
       */
      managerChoice?(workspaceId: string): Promise<unknown>
      /** The answer to that question (`relay_choose_managers`): `done` or why it was not. */
      chooseManagers?(workspaceId: string, deviceIds: readonly string[]): Promise<string>
      /** Whether the workspace has a recovery key (`relay_recovery_key_status`). */
      recoveryKeyStatus?(workspaceId: string): Promise<unknown>
      /** On a manager machine: a new recovery key, `{ code }` or why not (`relay_recovery_key_create`). */
      createRecoveryKey?(workspaceId: string): Promise<unknown>
      /** On a waiting machine: approves it with a recovery key (`relay_recovery_key_use`). */
      useRecoveryKey?(workspaceId: string, code: string): Promise<string>
    }>
    /**
     * This app window's own relay session (`relay_self_session`): a machine that manages the
     * workspace approves the key the window registered without asking, and answers the workspace
     * key's fingerprint for the window to pin. Absent, the command is refused.
     */
    selfRelaySessions?: Readonly<{
      register(sessionFingerprint: string): Promise<Readonly<{ primaryFingerprint: string | null }>>
    }>
    /**
     * The latest spend alert from this machine's Pi host (`pi_spend_alert`). Absent, or before the
     * host has reported one, the command answers null.
     */
    piSpend?: Readonly<{ alert(): unknown }>
    /**
     * Where the damaged chats store was kept, when this start replaced it (`local_agent_kept_store`).
     * With `copyFrom`, the time of the good copy the chats were brought back from. Told once. Absent, or when nothing was replaced, the command answers null.
     */
    keptChats?: () => KeptStore | undefined
    /**
     * What stands in for a spend cap file that cannot be used (`pi_spend_cap_stand_in`): the last
     * caps set, or the default. Absent, or when the file is fine, the command answers null.
     */
    spendCapStandIn?: () => 'last' | 'default' | undefined
    /**
     * Settings › Open at login (`login_item_status`, `login_item_set`, login-item.ts). Absent,
     * status answers unsupported and a change is refused with `login_item_unavailable`.
     */
    loginItem?: LoginItem
    /** The prompt link the OS opened (adea#398, prompt-link-inbox.ts), taken once by the page. */
    promptLinks?: Readonly<{ take(): string | null }>
    /** Where the clicked system notice opens (notifications/desktop-notices.ts), taken once. */
    noticeOpens?: Readonly<{ take(): NoticeTarget | null }>
    /**
     * Appearance › Follow system theme (`system_theme_snapshot`, system-theme.ts): the desktop's
     * theme on Linux. Absent, the command answers that there is none to follow.
     */
    systemTheme?: SystemThemeHost
    /**
     * Appearance › Window Opacity (`window_opacity_snapshot`, window-opacity.ts): the desktop's
     * choice, the pick stored as `windowOpacity` in the preferences, and whether this shell can fade
     * its window. Absent, the row is not offered. Each preferences save re-reads the pick.
     */
    windowOpacity?: WindowOpacityHost
    /**
     * Runs after each preferences save: the Dev runtime makes the warm sandbox when Sandbox just
     * became the default (Settings › Machines › Execution).
     */
    onPreferencesSaved?: () => void
    /**
     * Dictation and read aloud (`voice`, voice.ts): the framework voice host over the pinned
     * Voice helpers. Absent, every voice service answers `unavailable`.
     */
    voice?: VoiceHost
    /**
     * Quits and reopens the app (app-relaunch.ts), which macOS needs before a new Screen
     * Recording grant applies. Absent (tests, a shell run from source), relaunch is refused.
     */
    relaunchApp?: () => void
    /** Receives renderer replies for Adea (Dev) control plane `ui.*` requests. */
    onDevControlReply?: (reply: UiBridgeReply) => boolean
    /** Adea (Dev) only: updates the managed checkout and restarts what changed (dev-control). */
    pullDevApp?: () => unknown
    /**
     * The editors this machine can open a worktree in (`default_editor_*`, external-editors.ts).
     * Defaults to the apps found in `/Applications`; tests inject a list.
     */
    externalEditors?: () => readonly ExternalEditor[]
    /**
     * The terminal apps this machine can open a worktree in (`default_terminal_*`,
     * external-terminals.ts). Defaults to the apps found in the applications folders.
     */
    externalTerminals?: () => readonly ExternalTerminal[]
    /** The service command-line tools on this machine (`service_clis_scan`, service-clis.ts). */
    serviceClis?: () => readonly ServiceCli[]
    /**
     * Settings › Device sync (`device_sync_*`, device-sync-settings.ts). Absent, every
     * `device_sync_*` command refuses with `device_sync_unavailable`.
     */
    deviceSync?: Readonly<{
      handlers: Readonly<Record<string, (args?: Record<string, unknown>) => unknown>>
    }>
    /**
     * The Cortana App Library add-on: its lifecycle (`cortana_add_on_*`) and Agent HQ's memory
     * proposals (`cortana_memory_proposal*`), always for the authorized workspace. Absent, the
     * state is unavailable and every lifecycle and proposal command is refused.
     */
    cortana?: Pick<
      CortanaAddOnHost,
      | 'access'
      | 'proposals'
      | 'availability'
      | 'releaseKeyPublished'
      | 'review'
      | 'install'
      | 'update'
      | 'reinstall'
      | 'installedVersion'
      | 'activate'
      | 'mappedLanes'
      | 'deactivate'
      | 'uninstall'
    >
    /**
     * The local account at this machine (the identity's `accountId`): it approves this
     * workspace's Cortana mapping. Absent, activation is refused.
     */
    authorizedAccountId?: () => string | undefined
    /** The Cortana release feed seam; production downloads from adea.dev. */
    cortanaFeed?: CortanaReleaseFeed
    /**
     * App Library installs (`app_packages_*`, app-packages/host.ts). Absent, those commands are
     * unknown and the window shows built-in apps only.
     */
    appPackages?: AppPackagesHost
    /**
     * This machine's own conversations (`local_agent_*`, local-agent/service.ts): the personal
     * workspace's Agent view reads and writes them here, with no account. Absent, every
     * `local_agent_*` command reports the local agent as unavailable.
     */
    localAgent?: LocalAgent
    /** Which piece of this computer's keyring the boot found missing (Linux). */
    keyringProblem?: KeyringProblem | null
    /** Exclusive nonshipping local read owner. Requests outside its read contract refuse. */
    exclusiveLocalAgentRequest?: (
      request: LocalAgentRequest
    ) => Promise<LocalAgentResponse> | undefined
    /**
     * Plan usage left per subscription (`usage_limits_*`, usage-limits.ts): Home's Usage left
     * and Settings › Providers. Absent, the read answers an empty list and changes are refused.
     */
    usageLimits?: UsageLimitsHost
    /**
     * Pop-out windows (`desktop_window_open`, app-windows.ts). Absent (tests, a shell that cannot
     * make windows), opening one is refused with `app_window_unavailable`.
     */
    appWindows?: Pick<AppWindows, 'open'>
    /**
     * Window capture (`desktop_window_capture_*`, window-capture.ts). Absent, the status answers
     * unsupported and every capture is refused.
     */
    windowCapture?: WindowCaptureHost
    /**
     * Isolated provider accounts (`provider_profiles_*`, provider-profiles.ts): Settings ›
     * Machines › Providers › Accounts. Absent, the list is empty and changes are refused.
     */
    providerProfiles?: ProviderProfilesHost
    /**
     * Automations on this machine's Pi host (`automations`, local-automations.ts): Settings ›
     * Machines › Octy › Automations. Absent, the host is reported without the capability.
     */
    automations?: AutomationsHost
    /**
     * Standing rules on this machine's Pi host (`standing_rules`, local-standing-rules.ts): an
     * agent's Rules and Always allow (#448). Absent, the host is reported without the capability.
     */
    standingRules?: StandingRulesHost
  }
) {
  const APP_VERSION = options?.appVersion ?? PACKAGE_VERSION
  // An exclusive read owner cannot accidentally expose legacy writes through another command.
  const localAgent = options?.exclusiveLocalAgentRequest ? undefined : options?.localAgent

  const automationsCommand = async (
    args: Record<string, unknown> | undefined,
    caller: 'current' | 'legacy'
  ) => {
    const operation = String(args?.operation ?? '')
    const refuse = (code: string, cause?: unknown) =>
      new Error(caller === 'legacy' ? code.replace(/^automations_/, 'user_workflows_') : code, {
        cause,
      })
    if (!options?.automations) {
      if (operation === 'available') return { available: false }
      throw refuse('automations_unsupported')
    }
    try {
      return await options.automations.call(
        String(args?.workspaceId ?? ''),
        operation,
        args?.input ?? {}
      )
    } catch (error) {
      if (operation === 'available') return { available: false }
      throw refuse(error instanceof AutomationRefusal ? error.code : 'pi_device_unavailable', error)
    }
  }
  const standingRulesCommand = async (args: Record<string, unknown> | undefined) => {
    const operation = String(args?.operation ?? '')
    if (!options?.standingRules) {
      if (operation === 'available') return { available: false }
      throw new Error('standing_rules_unsupported')
    }
    try {
      return await options.standingRules.call(
        String(args?.workspaceId ?? ''),
        operation,
        args?.input ?? {}
      )
    } catch (error) {
      if (operation === 'available') return { available: false }
      throw new Error(error instanceof StandingRuleRefusal ? error.code : 'pi_device_unavailable', {
        cause: error,
      })
    }
  }
  const providerProfilesOrThrow = () => {
    if (!options?.providerProfiles) throw new Error('Provider accounts are unavailable here.')
    return options.providerProfiles
  }
  const isAcceptableAuthorizationUrl = (url: string): boolean =>
    options?.cloudOrigin !== undefined && isAuthorizationUrlOn(url, options.cloudOrigin)
  const stateDir = join(dataDir, 'desktop-state')
  const contentDir = join(dataDir, 'local-content')
  mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  mkdirSync(contentDir, { recursive: true, mode: 0o700 })
  removeDeadTemporaries(dataDir)

  const desktopPreferences = createDesktopPreferencesStore(stateDir)

  const openBrowser = options?.openBrowser ?? ((url: string) => openInSystemBrowser(url))
  // The three auth vault entries live in the OS credential store; a legacy
  // `*.sealed` value is migrated on first read (see desktop-auth-store.ts).
  const authStore =
    options?.authStore ??
    createDesktopAuthStore({
      dataDir,
      port: options?.authKeychain ?? createSystemKeychainPort(),
    })

  const updates =
    options?.updates ??
    createUpdater({
      appName: 'Adea',
      repository: ADEA_REPOSITORY,
      currentVersion: APP_VERSION,
      manager: null,
      restart: async () => {},
    })

  // macOS permission probes (issue #471). Injected in tests; production
  // measures the real host through fixed-argv commands (see
  // desktop-permissions.ts).
  const macPermissions = options?.macPermissions ?? createMacPermissionService({})
  const notificationPermission =
    options?.notificationPermission ??
    createNotificationPermission({
      macPermissions,
      ...(options?.notificationApi ? { api: options.notificationApi } : {}),
      sound: () => readNotificationPreferences(dataDir).sound,
      presentInForeground: () => installForegroundNotificationPresenter(),
    })

  const keyFile = join(stateDir, 'device.key')
  function deviceKey(): Buffer {
    return loadDeviceKey(keyFile)
  }

  function seal(plaintext: string): string {
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', deviceKey(), iv)
    const sealed = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
    return Buffer.concat([iv, cipher.getAuthTag(), sealed]).toString('base64')
  }

  function open(sealedBase64: string): string {
    const raw = Buffer.from(sealedBase64, 'base64')
    const iv = raw.subarray(0, 12)
    const tag = raw.subarray(12, 28)
    const body = raw.subarray(28)
    const decipher = createDecipheriv('aes-256-gcm', deviceKey(), iv, {
      authTagLength: 16,
    })
    decipher.setAuthTag(tag)
    return Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8')
  }

  const editorsInstalled = (): readonly ExternalEditor[] =>
    (options?.externalEditors ?? installedExternalEditors)()
  /**
   * The installed editors, the chosen default, and the per-file-type overrides. A choice that is no
   * longer installed reads as none, and comes back if the app is reinstalled.
   */
  function defaultEditorReply(): {
    installed: readonly ExternalEditor[]
    selected: string | null
    byExtension: Record<string, string>
  } {
    const installed = editorsInstalled()
    const known = (id: unknown): id is string =>
      typeof id === 'string' && installed.some((editor) => editor.id === id)
    const stored = readJson('default-editor.json') as {
      id?: unknown
      byExtension?: unknown
    } | null
    const byExtension: Record<string, string> = {}
    if (stored?.byExtension && typeof stored.byExtension === 'object')
      for (const [extension, id] of Object.entries(stored.byExtension))
        if (normalizeFileExtension(extension) === extension && known(id))
          byExtension[extension] = id
    return {
      installed,
      selected: known(stored?.id) ? stored.id : null,
      byExtension,
    }
  }
  const terminalsInstalled = (): readonly ExternalTerminal[] =>
    (options?.externalTerminals ?? installedExternalTerminals)()
  /** The installed terminals and the chosen one; a choice no longer installed reads as none. */
  function defaultTerminalReply(): {
    installed: readonly ExternalTerminal[]
    selected: string | null
  } {
    const installed = terminalsInstalled()
    const stored = readJson('default-terminal.json') as { id?: unknown } | null
    const id = stored?.id
    return {
      installed,
      selected:
        typeof id === 'string' && installed.some((terminal) => terminal.id === id) ? id : null,
    }
  }
  /** What is on disk, for a change that keeps the rest of it. */
  function storedEditorChoice(): {
    id: string | null
    byExtension: Record<string, string>
  } {
    const stored = readJsonStateForUpdate(join(stateDir, 'default-editor.json'))
    const byExtension: Record<string, string> = {}
    if (stored?.byExtension && typeof stored.byExtension === 'object')
      for (const [extension, id] of Object.entries(stored.byExtension))
        if (normalizeFileExtension(extension) === extension && typeof id === 'string')
          byExtension[extension] = id
    return {
      id: typeof stored?.id === 'string' ? stored.id : null,
      byExtension,
    }
  }
  function readJson(name: string): unknown {
    return readStateFile(join(stateDir, name), null)
  }
  function writeJson(name: string, value: unknown): void {
    writeFileAtomicSync(join(stateDir, name), JSON.stringify(value ?? null))
  }
  function clear(name: string): void {
    try {
      rmSync(join(stateDir, name))
    } catch {
      /* absent */
    }
  }

  const contentIndexFile = join(contentDir, 'index.json')
  type ContentRef = Record<string, unknown> & {
    id: string
    workspaceId: string
  }
  /** Parsed and normalized index, reused while index.json is the same file. */
  let indexSnapshot: Readonly<{ identity: string; index: Record<string, ContentRef> }> | undefined
  /**
   * Folded text and snippet prefix of sealed records, reused across palette searches while their
   * index revision and sealed file identity stay the same. Bounded so a large private store cannot
   * grow shell memory without limit, and only held in memory (never written beside the index).
   */
  const SEARCH_CACHE_MAX_ENTRIES = 4096
  const SEARCH_CACHE_MAX_CHARS = 4_000_000
  type SearchCacheEntry = Readonly<{
    id: string
    workspaceId: string
    revision: unknown
    identity: string
    folded: string
    snippet: string
  }>
  const searchCache = new Map<string, SearchCacheEntry>()
  let searchCacheChars = 0
  let searchCacheKeyIdentity: string | undefined
  function forgetSearchEntry(workspaceId: string, id: string): void {
    const key = searchCacheKey(workspaceId, id)
    const entry = searchCache.get(key)
    if (!entry) return
    searchCache.delete(key)
    searchCacheChars -= entry.folded.length + entry.snippet.length
  }
  function clearSearchCache(): void {
    searchCache.clear()
    searchCacheChars = 0
    searchCacheKeyIdentity = undefined
  }
  function refreshSearchCacheKeyIdentity(): void {
    const identity = localContentFileIdentity(keyFile)
    if (identity === searchCacheKeyIdentity) return
    searchCache.clear()
    searchCacheChars = 0
    searchCacheKeyIdentity = identity
  }
  function pruneSearchCache(index: Record<string, ContentRef>): void {
    for (const [key, entry] of searchCache) {
      const ref = index[entry.id]
      if (!ref || ref.workspaceId !== entry.workspaceId || ref.revision !== entry.revision) {
        searchCache.delete(key)
        searchCacheChars -= entry.folded.length + entry.snippet.length
      }
    }
  }
  function rememberSearchEntry(entry: SearchCacheEntry): void {
    const chars = entry.folded.length + entry.snippet.length
    if (chars > SEARCH_CACHE_MAX_CHARS) return
    searchCache.set(searchCacheKey(entry.workspaceId, entry.id), entry)
    searchCacheChars += chars
    for (const [key, oldest] of searchCache) {
      if (
        searchCache.size <= SEARCH_CACHE_MAX_ENTRIES &&
        searchCacheChars <= SEARCH_CACHE_MAX_CHARS
      )
        break
      searchCache.delete(key)
      searchCacheChars -= oldest.folded.length + oldest.snippet.length
    }
  }
  function contentIndex(): Record<string, ContentRef> {
    // An index that cannot be read throws: read as empty, the next write would drop every record.
    // A damaged one is kept aside, and the records still whole in it are used.
    const index = (readJsonStateForUpdate(contentIndexFile) ??
      keptContentRecords(contentDir)) as Record<string, ContentRef>
    // Refs written before the rename say `agent_hq_e2ee_sync`; they read as `adea_e2ee_sync`.
    for (const ref of Object.values(index)) {
      const policy = normalizeContentSynchronizationPolicy(ref?.synchronizationPolicy)
      if (policy) ref.synchronizationPolicy = policy
    }
    return index
  }
  function cachedContentIndex(): Record<string, ContentRef> {
    const identity = localContentFileIdentity(contentIndexFile)
    if (identity !== undefined && indexSnapshot?.identity === identity) return indexSnapshot.index
    const index = contentIndex()
    indexSnapshot = identity === undefined ? undefined : { identity, index }
    pruneSearchCache(index)
    return index
  }
  function sealedSearchText(
    ref: ContentRef,
    sealedPath: string
  ): Readonly<{ folded: string; snippet: string }> {
    const key = searchCacheKey(ref.workspaceId, ref.id)
    const identity = localContentFileIdentity(sealedPath)
    if (identity !== undefined) {
      const cached = searchCache.get(key)
      if (cached && cached.identity === identity && cached.revision === ref.revision) return cached
    }
    forgetSearchEntry(ref.workspaceId, ref.id)
    const plaintext = open(readFileSync(sealedPath, 'utf8'))
    const entry: SearchCacheEntry = {
      id: ref.id,
      workspaceId: ref.workspaceId,
      revision: ref.revision,
      identity: identity ?? '',
      folded: plaintext.toLowerCase(),
      snippet: plaintext.slice(0, 160),
    }
    if (identity !== undefined) rememberSearchEntry(entry)
    return entry
  }
  function writeContentIndex(index: Record<string, ContentRef>): void {
    writeFileAtomicSync(contentIndexFile, JSON.stringify(index))
    copyContentIndex(contentDir, index)
    indexSnapshot = undefined
  }
  // The app can be stopped between a delete's two writes. Finish it, or the record fails every read.
  try {
    const index = contentIndex()
    if (dropDeletedRecords(contentDir, index)) writeContentIndex(index)
  } catch (error) {
    console.warn(
      `[local-content] unfinished deletes stay until the next start: ${error instanceof Error ? error.message : 'unreadable'}`
    )
  }

  // Workspace memory (docs/specs/local-content.md "Workspace memory"): the
  // renderer names the workspace, and the shell admits only the workspace its
  // own scope authority currently holds. Refusals carry a stable code only.
  const memory =
    options?.memory ??
    createMemoryStore({
      contentDir,
      key: () => loadDeviceKey(join(stateDir, 'device.key')),
    })
  // The Cortana add-on is one per machine, but a window acts on it only while its workspace is
  // authorized, like the memory commands.
  function cortanaOwner(refusal: string) {
    const workspaceId = options?.authorizedWorkspaceId?.()
    const cortana = options?.cortana
    if (!workspaceId || !cortana) throw new Error(refusal)
    options?.assertWorkspaceActive?.(workspaceId)
    return { cortana, workspaceId }
  }

  function cortanaWorkspace() {
    const owner = cortanaOwner('cortana_add_on_inactive')
    if (!owner.cortana.access(owner.workspaceId)) throw new Error('cortana_add_on_inactive')
    return owner
  }

  // Reads only the signed manifest: the version and the permissions the owner is asked for. With
  // no tag, the newest release on the channel this app updates on.
  async function reviewCortanaRelease(args?: Record<string, unknown>) {
    const { cortana } = cortanaOwner('cortana_add_on_unavailable')
    if (args?.tag !== undefined && typeof args.tag !== 'string')
      throw new Error('release_unavailable')
    const release =
      typeof args?.tag === 'string' ? { tag: args.tag } : { channel: await updates.channel() }
    const reviewed = await withCortanaRelease(
      { release, artifact: false },
      options?.cortanaFeed ?? {},
      ({ tag, signedManifest }) => {
        const result = cortana.review(signedManifest)
        return result.ok ? { tag, ...result.value } : refuseCortana(result)
      }
    )
    return reviewed.ok ? reviewed.value : refuseCortana(reviewed)
  }

  // Installs exactly the reviewed tag, with the permissions the owner approved.
  async function installCortanaRelease(args?: Record<string, unknown>) {
    const { cortana } = cortanaOwner('cortana_add_on_unavailable')
    const approved = args?.approvedPermissions
    if (typeof args?.tag !== 'string' || !Array.isArray(approved))
      throw new Error('permissions_not_approved')
    const approvedPermissions = approved.filter((item): item is string => typeof item === 'string')
    const installed = await withCortanaRelease(
      { release: { tag: args.tag }, artifact: true },
      options?.cortanaFeed ?? {},
      ({ signedManifest, artifactPath }) => {
        const result = cortana.install({
          signedManifest,
          artifactPath: artifactPath as string,
          approvedPermissions,
        })
        return result.ok ? { version: result.value.version } : refuseCortana(result)
      }
    )
    return installed.ok ? installed.value : refuseCortana(installed)
  }

  // Updates the installed add-on in place to exactly the reviewed tag, with the permissions the
  // owner approved for it. Cortana's memory, sources and mappings stay; a failed update leaves the
  // previous release installed (and running, if it was).
  async function updateCortanaRelease(args?: Record<string, unknown>) {
    const { cortana } = cortanaOwner('cortana_add_on_unavailable')
    const approved = args?.approvedPermissions
    if (typeof args?.tag !== 'string' || !Array.isArray(approved))
      throw new Error('permissions_not_approved')
    const approvedPermissions = approved.filter((item): item is string => typeof item === 'string')
    const updated = await withCortanaRelease(
      { release: { tag: args.tag }, artifact: true },
      options?.cortanaFeed ?? {},
      async ({ signedManifest, artifactPath }) => {
        const result = await cortana.update({
          signedManifest,
          artifactPath: artifactPath as string,
          approvedPermissions,
        })
        return result.ok ? { version: result.value.version } : refuseCortana(result)
      }
    )
    return updated.ok ? updated.value : refuseCortana(updated)
  }

  // Replaces a damaged add-on with exactly the reviewed tag. What was there, memory included, is
  // moved to the dated folder this answers with; a release that fails puts it back.
  async function reinstallCortanaRelease(args?: Record<string, unknown>) {
    const { cortana } = cortanaOwner('cortana_add_on_unavailable')
    const approved = args?.approvedPermissions
    if (typeof args?.tag !== 'string' || !Array.isArray(approved))
      throw new Error('permissions_not_approved')
    const approvedPermissions = approved.filter((item): item is string => typeof item === 'string')
    const reinstalled = await withCortanaRelease(
      { release: { tag: args.tag }, artifact: true },
      options?.cortanaFeed ?? {},
      async ({ signedManifest, artifactPath }) => {
        const result = await cortana.reinstall({
          signedManifest,
          artifactPath: artifactPath as string,
          approvedPermissions,
        })
        return result.ok ? result.value : refuseCortana(result)
      }
    )
    return reinstalled.ok ? reinstalled.value : refuseCortana(reinstalled)
  }

  // With `offerMemoryExport`, Cortana's memories go to a new file in the folder the owner picked
  // before anything is removed; a failed export removes nothing.
  async function uninstallCortana(args?: Record<string, unknown>) {
    const { cortana } = cortanaOwner('cortana_add_on_unavailable')
    const destination =
      args?.offerMemoryExport === true
        ? cortanaExportFile(args.exportDestination, new Date())
        : null
    const result = await cortana.uninstall(
      destination === null ? {} : { offerMemoryExport: async () => destination }
    )
    if (!result.ok) refuseCortana(result)
    return {
      exportedTo: result.value.exportedTo,
      residue: result.value.residue,
    }
  }

  function memoryWorkspace(args?: Record<string, unknown>): string {
    const authorized = options?.authorizedWorkspaceId?.()
    const requested = assertMemoryWorkspaceId(args?.workspaceId)
    if (!authorized || authorized !== requested) {
      throw new Error('memory_workspace_unauthorized')
    }
    // A workspace whose device cleanup has been prepared accepts no memory
    // read or write, exactly like its local content; the shell's invoke
    // wrapper applies the same fence ahead of this one.
    options?.assertWorkspaceActive?.(requested)
    return requested
  }
  function localContentWorkspace(value: unknown): string {
    const authorized = options?.authorizedWorkspaceId?.()
    if (typeof value !== 'string' || !value || !authorized || value !== authorized)
      throw new Error('local_content_unavailable')
    try {
      options?.assertWorkspaceActive?.(value)
    } catch (error) {
      // A cleanup fence must not leave decrypted search text reachable in shell memory.
      clearSearchCache()
      throw error
    }
    return value
  }

  function localContentRefInWorkspace(ref: ContentRef, workspaceId: string): void {
    if (ref.workspaceId !== workspaceId) throw new Error('local_content_unavailable')
  }

  function requireContentRevision(ref: ContentRef, expected: unknown): void {
    if (!Number.isSafeInteger(expected) || (expected as number) < 1 || ref.revision !== expected)
      throw new Error('local_content_revision_conflict')
  }

  const finishAuth = (value: unknown) =>
    authStore.flushed ? authStore.flushed().then(() => value) : value
  const readAuth = (read: () => unknown) =>
    authStore.flushed ? readSettledCredential(authStore.flushed, read).then(finishAuth) : read()
  /** `windowId` is the window that asked, from its channel: `main`, or a pop-out's id. */
  const handlers: Record<
    string,
    (args: Record<string, unknown> | undefined, windowId: string) => unknown
  > = {
    // The renderer's own startup milestones; written only when the opt-in startup trace is on.
    desktop_startup_marks: (args) => {
      if (process.env.ADEA_STARTUP_TRACE === '1')
        for (const line of rendererStartupLines(args, performance.now())) console.error(line)
      return null
    },
    desktop_user_session_load: () => readAuth(() => authStore.loadUserSession()),
    desktop_user_session_save: (args) => {
      authStore.saveUserSession(args?.session)
      return finishAuth(null)
    },
    // The reason is an allowlisted code for the shell log (desktop-session-writes.ts).
    desktop_user_session_clear: (args) => {
      const reason = userSessionClearReason(args?.reason)
      authStore.clearUserSession(reason === 'unspecified' ? undefined : reason)
      return finishAuth(null)
    },
    desktop_user_session_refresh: (args) => {
      const refresher = options?.sessionRefresher
      if (!refresher) throw new Error('desktop_session_refresh_unavailable')
      return Promise.resolve(finishAuth(null)).then(() =>
        refresher.refresh(args?.session, args?.refused === true)
      )
    },
    desktop_auth_attempt_load: () => readAuth(() => authStore.loadAuthorizationAttempt()),
    desktop_auth_attempt_save: (args) => {
      authStore.saveAuthorizationAttempt(args?.attempt)
      return finishAuth(null)
    },
    desktop_auth_attempt_clear: () => {
      authStore.clearAuthorizationAttempt()
      return finishAuth(null)
    },
    desktop_auth_start: (args) => {
      const url = String(args?.authorizationUrl ?? '')
      if (!isAcceptableAuthorizationUrl(url)) throw new Error('untrusted authorization url')
      // Open the trusted sign-in page in the system browser; the callback
      // arrives through the URL-scheme handler (release-pipeline registration).
      // A browser that did not open is an error the window shows with the link
      // to copy, rather than a wait for a callback that can never come.
      return openBrowser(url).then((result) => {
        if (!result.opened) throw new Error('browser_open_failed')
        return null
      })
    },
    // The window's `localStorage`, saved by a CEF window on a platform moving to the system
    // webview (renderer-storage-carryover.ts). `wanted: false` tells the renderer to stop sending.
    renderer_storage_snapshot: (args) => {
      const origin = String(args?.origin ?? '')
      if (!/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(origin))
        throw new Error('invalid renderer storage')
      return saveRendererStorageSnapshot({
        stateDir,
        platform: process.platform,
        renderer: desktopRendererFor(process.platform),
        origin,
        entries: args?.entries,
        delta: args?.delta,
      })
    },
    shell_open_external: (args) => {
      const url = String(args?.url ?? '')
      if (!isExternalOpenableUrl(url)) throw new Error('untrusted external url')
      // Fire and forget as before; a failure is logged by the opener.
      // The parsed form, so the opener is handed exactly the link that was checked.
      void openBrowser(new URL(url).href)
      return null
    },
    // The add-project surface's native folder picker. The shell only opens
    // the OS open panel and returns the picked absolute path; authorization
    // of that path stays with the Dev Runtime's `dev.project.authorizeRoot`,
    // so the picker never widens what the renderer can read.
    desktop_folder_pick: (args) => {
      if (!options?.pickFolder) return Promise.reject(new Error('folder_picker_unavailable'))
      const request: { startingFolder?: string } = {}
      const startingFolder = args?.startingFolder
      if (typeof startingFolder === 'string' && startingFolder.trim() !== '')
        request.startingFolder = startingFolder
      return options.pickFolder(request).then(
        (paths) => ({ paths }),
        (error: unknown) => chooserMissing(error)
      )
    },
    // The terminal agent toolbar's file picker. Like the folder picker it only returns the paths
    // the person picked; nothing is read, and the paths are typed into the terminal by the renderer.
    desktop_file_pick: (args) => {
      if (!options?.pickFiles) return Promise.reject(new Error('file_picker_unavailable'))
      const request: { startingFolder?: string } = {}
      const startingFolder = args?.startingFolder
      if (typeof startingFolder === 'string' && startingFolder.trim() !== '')
        request.startingFolder = startingFolder
      // No chooser on this Linux desktop is an answer, not a failure: the window says what to
      // install (#336, omarchy).
      return options.pickFiles(request).then(
        (paths) => ({ paths }),
        (error: unknown) =>
          error instanceof FilePickerBusyError
            ? { paths: [], chooserBusy: true }
            : chooserMissing(error)
      )
    },
    // The Settings app-icon pick. Preferences are persisted separately; this
    // only asks the native side to act on the chosen icon.
    desktop_app_icon_apply: (args) => {
      const variant = args?.variant
      if (!isAppIconVariant(variant)) return Promise.reject(new Error('invalid app icon'))
      return Promise.resolve(options?.setAppIcon?.(variant)).then((applied) => ({
        applied: applied ?? false,
      }))
    },
    // Settings › Connections: which service command-line tools this machine has.
    service_clis_scan: () => ({
      installed: (options?.serviceClis ?? installedServiceClis)(),
    }),
    // Home's Usage left and Settings › Providers: what each subscription has left.
    usage_limits_read: async (args) => ({
      accounts: options?.usageLimits
        ? await options.usageLimits.read({ refresh: args?.refresh === true })
        : [],
    }),
    usage_limits_connect: async (args) => {
      const provider = args?.provider
      if (!USAGE_LIMIT_PROVIDERS.includes(provider as UsageLimitProvider))
        throw new Error('invalid provider')
      if (typeof args?.connected !== 'boolean') throw new Error('invalid usage limit choice')
      const key = args?.key
      if (key !== undefined && key !== null && typeof key !== 'string')
        throw new Error('invalid key')
      if (!options?.usageLimits) throw new Error('usage_limits_unavailable')
      return {
        accounts: await options.usageLimits.connect(
          provider as UsageLimitProvider,
          args.connected,
          key as string | null | undefined,
          typeof args.profileId === 'string' ? args.profileId : undefined
        ),
      }
    },
    // Settings › Machines › Providers › Accounts: separate sign-ins a harness can run under.
    provider_profiles_list: async () => ({
      families: options?.providerProfiles?.families ?? [],
      profiles: options?.providerProfiles ? await options.providerProfiles.list() : [],
    }),
    provider_profiles_add: async (args) => {
      const profiles = providerProfilesOrThrow()
      const profile = await profileCall(() =>
        profiles.add({ family: String(args?.family ?? ''), label: String(args?.label ?? '') })
      )
      return { profile, profiles: await profiles.list() }
    },
    provider_profiles_sign_in: async (args) => {
      const profiles = providerProfilesOrThrow()
      await profileCall(() => profiles.signIn(String(args?.id ?? '')))
      return { profiles: await profiles.list() }
    },
    provider_profiles_cancel_sign_in: (args) => {
      providerProfilesOrThrow().cancelSignIn(String(args?.id ?? ''))
      return null
    },
    provider_profiles_remove: async (args) => {
      const profiles = providerProfilesOrThrow()
      await profileCall(() => profiles.remove(String(args?.id ?? '')))
      return { profiles: await profiles.list() }
    },
    // Settings › Machines › Octy › Automations (adea#400, adea#445): one operation on this
    // machine's Pi host. A refusal reaches the window as its diagnostic code only.
    automations: (args) => automationsCommand(args, 'current'),
    // TODO(#445): the pre-rename name, for windows from before it; remove after one release. It
    // answers with the pre-rename codes those windows know.
    user_workflows: (args) => automationsCommand(args, 'legacy'),
    // An agent's standing rules (#448): one operation on this machine's Pi host. A refusal reaches
    // the window as its diagnostic code only.
    standing_rules: (args) => standingRulesCommand(args),
    // Settings › Providers › Usage limits: the tool's own sign-in, renewed or redone on a click.
    usage_limits_renew: async (args) => {
      const provider = args?.provider
      if (!USAGE_LIMIT_PROVIDERS.includes(provider as UsageLimitProvider))
        throw new Error('invalid provider')
      if (!options?.usageLimits) throw new Error('usage_limits_unavailable')
      return { accounts: await options.usageLimits.renew(provider as UsageLimitProvider) }
    },
    usage_limits_cancel_renew: (args) => {
      const provider = args?.provider
      if (!USAGE_LIMIT_PROVIDERS.includes(provider as UsageLimitProvider))
        throw new Error('invalid provider')
      options?.usageLimits?.cancelRenew(provider as UsageLimitProvider)
      return null
    },
    default_editor_get: () => defaultEditorReply(),
    default_editor_set: (args) => {
      const id = args?.id
      if (id !== null && typeof id !== 'string') throw new Error('invalid editor')
      if (id !== null && !editorsInstalled().some((editor) => editor.id === id))
        throw new Error('editor_unavailable')
      writeJson('default-editor.json', { ...storedEditorChoice(), id })
      return defaultEditorReply()
    },
    default_terminal_get: () => defaultTerminalReply(),
    default_terminal_set: (args) => {
      const id = args?.id
      if (id !== null && typeof id !== 'string') throw new Error('invalid terminal')
      if (id !== null && !terminalsInstalled().some((terminal) => terminal.id === id))
        throw new Error('terminal_unavailable')
      writeJson('default-terminal.json', { id })
      return defaultTerminalReply()
    },
    // One file type's editor (`ts`, `md`); null goes back to the default editor.
    file_opener_set: (args) => {
      const extension = normalizeFileExtension(args?.extension)
      const id = args?.id
      if (extension === undefined || (id !== null && typeof id !== 'string'))
        throw new Error('invalid file opener')
      if (id !== null && !editorsInstalled().some((editor) => editor.id === id))
        throw new Error('editor_unavailable')
      const stored = storedEditorChoice()
      const byExtension = { ...stored.byExtension }
      if (id === null) delete byExtension[extension]
      else byExtension[extension] = id
      if (Object.keys(byExtension).length > MAX_FILE_OPENERS) throw new Error('too_many_openers')
      writeJson('default-editor.json', { ...stored, byExtension })
      return defaultEditorReply()
    },
    system_theme_snapshot: () => options?.systemTheme?.snapshot() ?? NO_SYSTEM_THEME,
    // The window's terminals are dark or light, and their colours: new terminals get COLORFGBG, and
    // Core answers programs that ask with the colours.
    terminal_appearance_set: (args) => {
      if (!isTerminalAppearance(args?.appearance)) throw new Error('invalid terminal appearance')
      setTerminalAppearance(args.appearance, args.colors)
      return null
    },
    window_opacity_snapshot: () =>
      options?.windowOpacity?.snapshot() ?? {
        choice: 'system',
        system: null,
        systemSource: null,
        effective: 'opaque',
        transparency: 0.985,
        glass: 0.75,
        available: false,
        layers: false,
        focused: true,
      },
    // A Dev project or session in a native window of its own (adea#404).
    desktop_window_open: (args) => {
      if (!options?.appWindows) throw new Error('app_window_unavailable')
      return options.appWindows.open(args)
    },
    // Window capture to a chat draft (adea#406): the opt-in, the picker, and the one-time handover.
    desktop_window_capture_status: () =>
      options?.windowCapture?.status() ?? {
        supported: false,
        unsupportedReason: 'unknown_platform',
        permission: 'unknown',
        enabled: false,
        shortcut: WINDOW_CAPTURE_SHORTCUTS[0],
        shortcutState: 'unavailable',
        capturing: false,
      },
    desktop_window_capture_settings_set: (args) => {
      if (!options?.windowCapture) throw new Error('window_capture_unavailable')
      return options.windowCapture.setSettings(args)
    },
    desktop_window_capture_start: () => {
      if (!options?.windowCapture) throw new Error('window_capture_unavailable')
      return options.windowCapture.capture()
    },
    desktop_window_capture_cancel: () => options?.windowCapture?.cancel() ?? { cancelled: false },
    desktop_window_capture_take: (args) => {
      if (!options?.windowCapture) throw new Error('window_capture_unavailable')
      return options.windowCapture.take(args?.captureId)
    },
    desktop_window_capture_discard: (args) =>
      options?.windowCapture?.discard(args?.captureId) ?? null,
    login_item_status: () => options?.loginItem?.status() ?? { supported: false, enabled: false },
    login_item_set: (args) => {
      if (typeof args?.enabled !== 'boolean') throw new Error('invalid login item')
      if (!options?.loginItem) throw new Error('login_item_unavailable')
      return options.loginItem.set(args.enabled)
    },
    voice: (args) => runVoiceCommand(options?.voice, args, { microphone: macPermissions }),
    // Every window hears of a link; only the main one, which comes forward, takes it.
    desktop_prompt_link_take: (_args, windowId) =>
      windowId === 'main' ? (options?.promptLinks?.take() ?? null) : null,
    desktop_notice_open_take: (_args, windowId) =>
      windowId === 'main' ? (options?.noticeOpens?.take() ?? null) : null,
    // Why a sign-in did not finish after its callback arrived: a reason code and HTTP status only.
    desktop_auth_note_failure: (args) => {
      ;(options?.log ?? ((line: string) => console.error(line)))(desktopSignInFailureLine(args))
      return null
    },
    desktop_auth_take_callback: () => {
      const callback = readJson('auth-callback.json') as string | null
      if (callback) clear('auth-callback.json')
      return callback
    },
    desktop_temporary_workspace_load: () =>
      readAuth(() => authStore.loadTemporaryWorkspaceCredential()),
    desktop_temporary_workspace_save: (args) => {
      authStore.saveTemporaryWorkspaceCredential(args?.credential)
      return finishAuth(null)
    },
    desktop_temporary_workspace_clear: () => {
      authStore.clearTemporaryWorkspaceCredential()
      return finishAuth(null)
    },
    desktop_preferences_snapshot: () => desktopPreferences.snapshot(),
    desktop_preferences_compare_save: (args) => {
      const reply = desktopPreferences.compareSave(args?.revision, args?.preferences)
      // A saved Window Opacity pick fades the window at once, not on the next launch.
      if (options?.windowOpacity) void options.windowOpacity.refresh()
      options?.onPreferencesSaved?.()
      return reply
    },
    desktop_preferences_fence: () => desktopPreferences.fence(),
    local_content_authorize_workspace: () => null,
    local_content_create: (args) => {
      const input = (args?.input ?? {}) as Record<string, unknown>
      const workspaceId = localContentWorkspace(input.workspaceId)
      const id =
        input.contentId === undefined ? randomBytes(16).toString('hex') : contentId(input.contentId)
      const index = contentIndex()
      if (Object.hasOwn(index, id)) throw new Error('local_content_revision_conflict')
      const now = new Date().toISOString()
      const ref = {
        id,
        workspaceId,
        contentType: input.contentType,
        taskId: input.taskId,
        messageId: input.messageId,
        revision: 1,
        digestSha256: '',
        sensitivity: input.sensitivity,
        storagePolicy: input.storagePolicy,
        synchronizationPolicy:
          normalizeContentSynchronizationPolicy(input.synchronizationPolicy) ??
          input.synchronizationPolicy,
        availability: 'available',
        schemaVersion: 1,
        keyVersion: 1,
        createdAt: now,
        updatedAt: now,
      }
      createFileAtomicSync(join(contentDir, `${id}.sealed`), seal(String(input.plaintext ?? '')))
      index[id] = ref
      try {
        writeContentIndex(index)
      } catch (error) {
        // Without its record the new file only blocks the retry of this content ID.
        rmSync(join(contentDir, `${id}.sealed`), { force: true })
        throw error
      }
      forgetSearchEntry(workspaceId, id)
      return ref
    },
    local_content_read: (args) => {
      const input = (args?.input ?? {}) as Record<string, unknown>
      const workspaceId = localContentWorkspace(input.workspaceId)
      const id = contentId(input.contentId)
      const ref = cachedContentIndex()[id]
      if (!ref) return null
      localContentRefInWorkspace(ref, workspaceId)
      const plaintext = open(readFileSync(join(contentDir, `${id}.sealed`), 'utf8'))
      return { contentRef: { ...ref }, plaintext }
    },
    // These handlers perform the revision check and all file writes synchronously
    // in one shell process; no await can interleave another command between them.
    local_content_update: (args) => {
      const input = (args?.input ?? {}) as Record<string, unknown>
      const workspaceId = localContentWorkspace(input.workspaceId)
      const id = contentId(input.contentId)
      const index = contentIndex()
      const ref = index[id]
      if (!ref) throw new Error('local_content_revision_conflict')
      localContentRefInWorkspace(ref, workspaceId)
      requireContentRevision(ref, input.expectedRevision)
      ref.revision = Number(ref.revision ?? 1) + 1
      ref.updatedAt = new Date().toISOString()
      // Both files are on the disk before either takes its place: on a full disk the update fails
      // with the old text and the old revision, never with the new text under the old revision.
      const record = prepareFileAtomicSync(contentIndexFile, JSON.stringify(index))
      try {
        if (typeof input.plaintext === 'string')
          writeFileAtomicSync(join(contentDir, `${id}.sealed`), seal(input.plaintext))
      } catch (error) {
        record.discard()
        throw error
      }
      record.replace()
      copyContentIndex(contentDir, index)
      indexSnapshot = undefined
      forgetSearchEntry(workspaceId, id)
      return ref
    },
    local_content_delete: (args) => {
      const input = (args?.input ?? {}) as Record<string, unknown>
      const workspaceId = localContentWorkspace(input.workspaceId)
      const id = contentId(input.contentId)
      const index = contentIndex()
      const ref = index[id]
      if (!ref) throw new Error('local_content_revision_conflict')
      localContentRefInWorkspace(ref, workspaceId)
      requireContentRevision(ref, input.expectedRevision)
      // The file first: stopped in between, its record still names it and the next start drops it.
      rmSync(join(contentDir, `${id}.sealed`), { force: true })
      delete index[id]
      writeContentIndex(index)
      forgetSearchEntry(workspaceId, id)
      return null
    },
    local_content_search: (args) => {
      const input = (args?.input ?? {}) as Record<string, unknown>
      const workspaceId = localContentWorkspace(input.workspaceId)
      refreshSearchCacheKeyIdentity()
      const query = String(input.query ?? '').toLowerCase()
      const limit = localContentSearchLimit(input.limit)
      const results: Array<Record<string, unknown>> = []
      for (const ref of Object.values(cachedContentIndex())) {
        // Stop decrypting once the page is full.
        if (results.length >= limit) break
        if (ref?.workspaceId !== workspaceId) continue
        try {
          const text = sealedSearchText(ref, join(contentDir, `${ref.id}.sealed`))
          if (!query || text.folded.includes(query)) {
            results.push({
              contentId: ref.id,
              contentType: ref.contentType,
              messageId: ref.messageId,
              taskId: ref.taskId,
              snippet: text.snippet,
            })
          }
        } catch {
          /* unreadable entry */
        }
      }
      return results
    },
    local_content_health: () => ({ ok: true }),
    local_content_rotate_key: () => {
      throw new Error('local_content_rotation_unavailable')
    },
    memory_list: (args) => memoryCommand(() => memory.list(memoryWorkspace(args))),
    memory_create: (args) =>
      memoryCommand(() => memory.create(memoryWorkspace(args), { text: args?.text })),
    memory_update: (args) =>
      memoryCommand(() =>
        memory.update(memoryWorkspace(args), {
          entryId: args?.entryId,
          expectedRevision: args?.expectedRevision,
          text: args?.text,
        })
      ),
    memory_delete: (args) =>
      memoryCommand(() => {
        memory.remove(memoryWorkspace(args), {
          entryId: args?.entryId,
          expectedRevision: args?.expectedRevision,
        })
        return null
      }),
    memory_accept_proposal: (args) =>
      memoryCommand(() =>
        memory.accept(memoryWorkspace(args), {
          entryId: args?.entryId,
          expectedRevision: args?.expectedRevision,
        })
      ),
    memory_reject_proposal: (args) =>
      memoryCommand(() => {
        memory.reject(memoryWorkspace(args), {
          entryId: args?.entryId,
          expectedRevision: args?.expectedRevision,
        })
        return null
      }),
    memory_injection_save: (args) =>
      memoryCommand(() => ({
        injectionEnabled: memory.setInjectionEnabled(memoryWorkspace(args), args?.enabled),
      })),
    desktop_update_check: () => updates.check(),
    desktop_update_status: () => updates.status(),
    // The installed changelog's text: a status carries only its digest.
    desktop_update_changelog: () => updates.changelog(),
    desktop_update_install: (args) => updates.install(parseUpdateInstall(args)),
    desktop_update_channel: () => updates.channel(),
    desktop_update_channel_save: (args) => updates.saveChannel(parseUpdateChannel(args)),
    // Adea (Dev) only: the version dialog's pull is the control plane's `dev.pull`, so it installs
    // and rebuilds first and restarts what the change needs once, instead of the runner restarting
    // the shell halfway. The managed worktree is the guard there; local changes refuse.
    desktop_dev_pull: () =>
      options?.pullDevApp?.() ?? {
        ok: false,
        message: 'This build is not the managed developer app.',
      },
    // Read-only: how many commits origin/main is ahead, so Pull is offered only when it would move.
    desktop_dev_pull_status: () =>
      devPullStatusAsync({
        run: defaultRunAsync,
        checkout: process.env.ADEA_DEV_WORKTREE_PATH ?? process.cwd(),
        env: process.env,
      }),
    // Adea (Dev) only: delivers the renderer's reply for a `ui.*` dev-control RPC.
    desktop_dev_control_reply: (args) => {
      const requestId = typeof args?.requestId === 'string' ? args.requestId : ''
      if (!requestId || !options?.onDevControlReply) return { accepted: false }
      const ok = args?.ok === true
      const accepted = options.onDevControlReply(
        ok
          ? { requestId, ok: true, result: args?.result }
          : {
              requestId,
              ok: false,
              error: typeof args?.error === 'string' ? args.error : 'UI command failed',
            }
      )
      return { accepted }
    },
    // Local capability health. The shell has no native prerequisites to probe
    // in this lane yet, so the snapshot is an honest empty result.
    capability_snapshot: () => ({
      ageMs: 0,
      capabilities: [],
      reProbeFloorMs: 30_000,
      servedFromCache: false,
    }),
    // macOS host permissions (issue #471): real TCC probes measured in the
    // shell (desktop-permissions.ts), typed-unavailable where this lane has
    // no probe. The client names a permission id; the shell owns the only
    // copy of the System Settings deep links, so no client URL is ever opened.
    desktop_permissions_snapshot: (args) =>
      macPermissions.snapshot({ force: args?.force === true }),
    desktop_permissions_open_settings: (args) =>
      macPermissions.openSettings(String(args?.permissionId ?? '')),
    // The macOS prompt for one permission, asked from the shell process so it is ADEA's request.
    desktop_permissions_request: (args) => macPermissions.request(String(args?.permissionId ?? '')),
    // Settings › Notifications: whether the OS lets ADEA's notifications through, its fixed
    // notifications pane, and one fixed test notification on the normal path.
    notifications_status: () => notificationPermission.status(),
    notifications_open_settings: () => notificationPermission.openSettings(),
    notifications_send_test: () => notificationPermission.sendTest(),
    // Settings › Notifications › Completion sound. The renderer names one of the fixed choices;
    // the shell owns the clip files and the custom copy, so no path crosses the channel.
    completion_sound_preview: async (args) => {
      const sound = args?.sound
      if (!isCompletionSound(sound)) throw new Error('invalid completion sound')
      return { played: (await options?.completionSound?.preview(sound)) ?? false }
    },
    completion_sound_status: () => options?.completionSound?.status() ?? { customName: null },
    completion_sound_choose: () => {
      if (!options?.completionSound)
        return Promise.reject(new Error('completion_sound_unavailable'))
      return options.completionSound.chooseCustom()
    },
    desktop_permissions_relaunch: () => {
      if (!options?.relaunchApp) throw new Error('relaunch_unavailable')
      // Answer first: the quit that follows ends this command channel.
      setTimeout(() => options.relaunchApp?.(), 100)
      return { relaunching: true }
    },
    // Ephemeral presentation only. The signed legacy invoke gate protects
    // this hint; the host validates the session against its current scoped
    // projection and never treats it as command or input authority.
    desktop_chat_presentation: (args, windowId) => {
      const candidate = args?.focusedSessionId
      options?.onChatPresentation?.(
        typeof candidate === 'string' && candidate.length > 0 && candidate.length <= 128
          ? candidate
          : undefined,
        windowId
      )
      return null
    },
    desktop_conversation_presentation: (args, windowId) => {
      const candidate = args?.channelId
      options?.onConversationPresentation?.(
        typeof candidate === 'string' && candidate.length > 0 && candidate.length <= 128
          ? candidate
          : undefined,
        windowId
      )
      return null
    },
    // A request for this workspace's keys waits on this machine; the person answers in the app
    // after comparing both fingerprints.
    relay_approvals_list: () => options?.relayApprovals?.list() ?? [],
    relay_device_pending_enrollment: (args) => {
      const workspaceId = args?.workspaceId
      if (typeof workspaceId !== 'string') throw new Error('relay_enrollment_invalid')
      return options?.relayApprovals?.pendingEnrollment?.(workspaceId) ?? null
    },
    // Settings › Machines and Octy: which of the workspace's machines is this one, by id.
    relay_this_device: (args) => {
      const workspaceId = args?.workspaceId
      if (typeof workspaceId !== 'string') throw new Error('relay_enrollment_invalid')
      return options?.relayApprovals?.thisDevice?.(workspaceId) ?? null
    },
    relay_device_retry_enrollment: (args) => {
      const workspaceId = args?.workspaceId
      if (typeof workspaceId !== 'string') throw new Error('relay_enrollment_invalid')
      return options?.relayApprovals?.retryEnrollment?.(workspaceId) ?? false
    },
    // Settings > Machines on a machine that manages the workspace: make another of the person's
    // machines a manager, stop one managing, or revoke one. Each answers `done` or why it was not.
    relay_device_set_manager: (args) => {
      const workspaceId = args?.workspaceId
      const deviceId = args?.deviceId
      if (
        typeof workspaceId !== 'string' ||
        typeof deviceId !== 'string' ||
        typeof args?.manage !== 'boolean'
      )
        throw new Error('relay_device_manager_invalid')
      return (
        options?.relayApprovals?.setDeviceManager?.(workspaceId, deviceId, args.manage) ??
        'not_running'
      )
    },
    // Asked once on the genesis machine: which of the person's machines manage beside it. Only
    // explicit choices make a manager; nothing is promoted on its own.
    relay_manager_choice: (args) => {
      const workspaceId = args?.workspaceId
      if (typeof workspaceId !== 'string') throw new Error('relay_manager_choice_invalid')
      return options?.relayApprovals?.managerChoice?.(workspaceId) ?? null
    },
    relay_choose_managers: (args) => {
      const workspaceId = args?.workspaceId
      const deviceIds = args?.deviceIds
      if (
        typeof workspaceId !== 'string' ||
        !Array.isArray(deviceIds) ||
        deviceIds.length > 64 ||
        !deviceIds.every((deviceId) => typeof deviceId === 'string')
      )
        throw new Error('relay_manager_choice_invalid')
      return (
        options?.relayApprovals?.chooseManagers?.(workspaceId, deviceIds as string[]) ??
        'not_running'
      )
    },
    // The recovery key (adea#322): a manager of the keyring kept only as a code its person saved,
    // which approves a waiting machine of theirs when none of their approving machines is online.
    relay_recovery_key_status: (args) => {
      const workspaceId = args?.workspaceId
      if (typeof workspaceId !== 'string') throw new Error('relay_recovery_key_invalid')
      return options?.relayApprovals?.recoveryKeyStatus?.(workspaceId) ?? null
    },
    relay_recovery_key_create: (args) => {
      const workspaceId = args?.workspaceId
      if (typeof workspaceId !== 'string') throw new Error('relay_recovery_key_invalid')
      return options?.relayApprovals?.createRecoveryKey?.(workspaceId) ?? 'not_running'
    },
    relay_recovery_key_use: (args) => {
      const workspaceId = args?.workspaceId
      const code = args?.code
      if (typeof workspaceId !== 'string' || typeof code !== 'string' || code.length > 128)
        throw new Error('relay_recovery_key_invalid')
      return options?.relayApprovals?.useRecoveryKey?.(workspaceId, code) ?? 'not_running'
    },
    relay_device_revoke: (args) => {
      const workspaceId = args?.workspaceId
      const deviceId = args?.deviceId
      if (typeof workspaceId !== 'string' || typeof deviceId !== 'string')
        throw new Error('relay_device_revoke_invalid')
      return options?.relayApprovals?.revokeDevice?.(workspaceId, deviceId) ?? 'not_running'
    },
    relay_approval_answer: (args) => {
      const requestId = args?.requestId
      if (typeof requestId !== 'string' || typeof args?.approved !== 'boolean')
        throw new Error('relay_approval_invalid')
      if (!options?.relayApprovals?.answer(requestId, args.approved))
        throw new Error('relay_approval_not_waiting')
      return null
    },
    // The window's own session, so a signed-in desktop can drive the workspace's other machines.
    relay_self_session: (args) => {
      const fingerprint = args?.sessionFingerprint
      if (typeof fingerprint !== 'string') throw new Error('relay_self_session_invalid')
      if (!options?.selfRelaySessions) throw new Error('relay_self_session_unavailable')
      return options.selfRelaySessions.register(fingerprint)
    },
    pi_spend_alert: () => options?.piSpend?.alert() ?? null,
    local_agent_kept_store: () => options?.keptChats?.() ?? null,
    desktop_damaged_settings: () => damagedSettings(stateDir),
    pi_spend_cap_stand_in: () => options?.spendCapStandIn?.() ?? null,
    // The personal workspace's conversations, served by this machine (local-agent/service.ts).
    local_agent_request: async (args) => {
      const agent = localAgent
      const exclusive = options?.exclusiveLocalAgentRequest
      if (!agent && !exclusive) return { handled: false }
      const method = args?.method
      const path = args?.path
      if (typeof method !== 'string' || typeof path !== 'string' || path.length > 4096) {
        if (exclusive) return roamPilotUnavailable()
        throw new Error('local_agent_invalid')
      }
      const request: LocalAgentRequest = {
        method,
        path,
        ...(isStringRecord(args?.headers) ? { headers: args.headers } : {}),
        ...(args?.body === undefined ? {} : { body: args.body }),
      }
      if (exclusive) {
        try {
          const response = await exclusive(request)
          return response?.handled ? response : roamPilotUnavailable()
        } catch {
          return roamPilotUnavailable()
        }
      }
      if (!agent) return { handled: false }
      try {
        return await agent.request(request)
      } catch (error) {
        const refusal = credentialStoreRefusal(error, options?.keyringProblem)
        if (refusal) return refusal
        throw error
      }
    },
    local_home_backup: async (args) => {
      const agent = localAgent
      if (!agent) return { ok: false, code: 'unavailable' }
      try {
        return { ok: true, data: await agent.backup(args) }
      } catch (error) {
        return { ok: false, code: error instanceof HomeBackupError ? error.code : 'unavailable' }
      }
    },
    local_agent_content: async (args) => {
      const agent = localAgent
      const op = args?.op
      const input = Array.isArray(args?.args) ? args.args : []
      if (!agent) throw new Error('local_agent_unavailable')
      if (op !== 'seal' && op !== 'open' && op !== 'sealField' && op !== 'openField')
        throw new Error('local_agent_invalid')
      return (agent.content[op] as (...values: unknown[]) => Promise<unknown>)(...input)
    },
    local_agent_invoke: async (args) => {
      const agent = localAgent
      const area = args?.area
      const method = args?.method
      if (!agent) throw new Error('local_agent_unavailable')
      if (
        (area !== 'turns' && area !== 'events' && area !== 'models') ||
        typeof method !== 'string'
      )
        throw new Error('local_agent_invalid')
      try {
        return await agent.invoke(area, method, Array.isArray(args?.args) ? args.args : [])
      } catch (error) {
        // The bridge carries only the message, so a refused model call names its reason code in it.
        if (error instanceof ModelMetadataUnavailable) throw new Error(error.code, { cause: error })
        throw error
      }
    },
    // Agents that live with a provider (#387), linked from this machine in a signed-in workspace:
    // the window hands over message text and posts the answers (signed-in-external-agents.ts).
    external_agent_invoke: async (args) => {
      const agents = localAgent?.signedInExternalAgents
      const method = args?.method
      const input = Array.isArray(args?.args) ? args.args : []
      if (!agents) throw new Error('external_agents_unavailable')
      if (typeof method !== 'string' || !SIGNED_IN_EXTERNAL_METHODS.has(method))
        throw new Error('external_agents_invalid')
      // Only the workspace this window is signed in to: its first argument, always.
      const authorized = options?.authorizedWorkspaceId?.()
      if (typeof input[0] !== 'string' || (authorized !== undefined && input[0] !== authorized))
        throw new Error('external_agents_invalid')
      try {
        return {
          ok: true,
          value: await (agents[method as keyof typeof agents] as (...values: unknown[]) => unknown)(
            ...input
          ),
        }
      } catch (error) {
        if (error instanceof ExternalAgentRefusal)
          return { ok: false, status: error.status, code: error.code }
        throw error
      }
    },
    // The Cortana add-on in the App Library: review, install, update, activate, deactivate,
    // uninstall.
    cortana_add_on_state: () => {
      const workspaceId = options?.authorizedWorkspaceId?.()
      const cortana = options?.cortana
      if (!workspaceId || !cortana)
        return {
          active: false,
          availability: 'unavailable',
          releaseKeyPublished: false,
        }
      const lane = cortana.access(workspaceId)
      return {
        active: lane !== undefined,
        ...(lane ? { approverRef: lane.approverRef } : {}),
        availability: cortana.availability(),
        releaseKeyPublished: cortana.releaseKeyPublished(),
        version: cortana.installedVersion(),
      }
    },
    cortana_add_on_review: (args) => reviewCortanaRelease(args),
    cortana_add_on_install: (args) => installCortanaRelease(args),
    cortana_add_on_update: (args) => updateCortanaRelease(args),
    cortana_add_on_reinstall: (args) => reinstallCortanaRelease(args),
    // This workspace's Cortana project on this machine, if it was mapped, and the one a new
    // mapping starts from. Mappings survive deactivate; uninstall removes them.
    cortana_add_on_mapping: () => {
      const { cortana, workspaceId } = cortanaOwner('cortana_add_on_unavailable')
      const lane = cortana.mappedLanes().find((entry) => entry.workspaceId === workspaceId)
      return {
        projectId: lane?.projectId ?? null,
        suggestedProjectId: SUGGESTED_CORTANA_PROJECT,
      }
    },
    // The owner maps this workspace to a Cortana project and activates in one step.
    cortana_add_on_activate: (args) => {
      const { cortana, workspaceId } = cortanaOwner('cortana_add_on_unavailable')
      const lanes = cortanaActivationLanes(
        args,
        { workspaceId, accountId: options?.authorizedAccountId?.() },
        cortana.mappedLanes()
      )
      return cortana
        .activate({ lanes })
        .then((result) => (result.ok ? null : refuseCortana(result)))
    },
    cortana_add_on_deactivate: () =>
      cortanaOwner('cortana_add_on_unavailable')
        .cortana.deactivate()
        .then((result) => (result.ok ? null : refuseCortana(result))),
    cortana_add_on_uninstall: (args) => uninstallCortana(args),
    // While the add-on runs, Agent HQ reads and decides this workspace's memory proposals as the
    // workspace's approver principal. The approver ref is public; its token never leaves the shell.
    cortana_memory_proposals_list: () => {
      const { cortana, workspaceId } = cortanaWorkspace()
      return cortana.proposals.list(workspaceId)
    },
    cortana_memory_proposal_decide: (args) => {
      const { cortana, workspaceId } = cortanaWorkspace()
      const decision = args?.decision
      if (!decision || typeof decision !== 'object' || Array.isArray(decision))
        throw new Error('cortana_proposal_decision_invalid')
      const value = decision as Record<string, unknown>
      return cortana.proposals.decide(workspaceId, {
        proposal_id: String(value.proposal_id ?? ''),
        proposal_digest: String(value.proposal_digest ?? ''),
        decision: value.decision as 'approved' | 'rejected',
        approver_ref: String(value.approver_ref ?? ''),
        approval_ref: String(value.approval_ref ?? ''),
      })
    },
    cortana_memory_proposal_reconcile: (args) => {
      const { cortana, workspaceId } = cortanaWorkspace()
      if (typeof args?.proposalId !== 'string') throw new Error('cortana_proposal_invalid')
      return cortana.proposals.reconcile(workspaceId, args.proposalId)
    },
    // App metadata for the client's version surface.
    adea_app_version: () => APP_VERSION,
    ...deviceSyncHandlers(options?.deviceSync?.handlers),
    ...(options?.appPackages ? appPackagesCommands(options.appPackages) : {}),
  }

  function invoke(
    cmd: string,
    args?: Record<string, unknown>,
    windowId = 'main'
  ): BridgeResult | Promise<BridgeResult> {
    const handler = handlers[cmd]
    if (!handler) return { ok: false, error: `unknown command: ${cmd}` }
    try {
      const result = handler(args, windowId)
      return result instanceof Promise
        ? result.then(
            (value) => ({ ok: true, value: value ?? null }) as BridgeResult,
            (error) =>
              ({
                ok: false,
                error: error instanceof Error ? error.message : String(error),
              }) as BridgeResult
          )
        : { ok: true, value: result ?? null }
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      }
    }
  }
  return Object.assign(invoke, { clearLocalContentSearchCache: clearSearchCache })
}
