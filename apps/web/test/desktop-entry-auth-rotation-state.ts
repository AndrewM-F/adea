import type { DesktopSession } from '@adea-ai/auth/desktop'
import type { WorkspaceSummary } from '@adea-ai/types'
import type { DevCommand, DevReply, Scope } from '@adea-ai/types/dev-runtime'
import type { NativeSessionInventoryDiagnosticService } from '@adea-ai/workspace-ui/platform'
import type { DesktopShell } from '../src/lib/desktop-bridge'
import { createDesktopPreferencesBridgeFixture } from './desktop-preferences-bridge-fixture'

const observedAt = '2026-10-15T00:00:00.000Z'
const fixtureOptions = new URLSearchParams(window.location.search)
const rotationScope: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}
const workspaceSwitchFlow = fixtureOptions.get('flow') === 'workspace-switch'
const rotationScopeB: Scope = {
  ...rotationScope,
  workspaceId: '00000000-0000-4000-8000-000000000004',
}
export const rotationWorkspace: WorkspaceSummary = {
  id: rotationScope.workspaceId,
  name: 'Same workspace',
  accent: null,
  logo: { kind: 'monogram' },
  scene: 'home',
  sortOrder: 0,
  updatedAt: observedAt,
  version: 1,
}
export const rotationWorkspaceB: WorkspaceSummary = {
  ...rotationWorkspace,
  id: rotationScopeB.workspaceId,
  name: 'Other workspace',
  sortOrder: 1,
}
export const rotationWorkspaces: readonly WorkspaceSummary[] = workspaceSwitchFlow
  ? [rotationWorkspace, rotationWorkspaceB]
  : [rotationWorkspace]
export const rotationSessions: readonly DesktopSession[] = ['a', 'b'].map((suffix) => ({
  credential: `synthetic-fixture-credential-${suffix}`,
  expiresAt: '2099-01-01T00:00:00.000Z',
  sessionId: `fixture-session-${
    ['principal', 'same-session'].includes(fixtureOptions.get('rotation') ?? '') ? 'a' : suffix
  }`,
}))

const listeners = new Map<string, Set<(payload: unknown) => void>>()
const providerSerials = new WeakMap<NativeSessionInventoryDiagnosticService, number>()
let nextProviderSerial = 0
let currentProvider: NativeSessionInventoryDiagnosticService | undefined
let originalProvider: NativeSessionInventoryDiagnosticService | undefined
let selectedScope: Scope = rotationScope
let queuedCallback: string | null = null
let entryMounts = 0
let inventoryReads = 0
let scopeProjections = 0
let selectionRequests = 0
let releaseSelection: (() => void) | undefined
let holdInventoryRead = false
let releaseRead: (() => void) | undefined
let inventoryReplies = 0
let releaseAccountBootstrap: (() => void) | undefined
let releaseAgentSessionRead: (() => void) | undefined
let agentSessionOpenResult: boolean | undefined
let agentSessionRemoteDevActive: boolean | undefined
let agentSessionDevFallbacks = 0
const bootstrapSessionIds: string[] = []
const bootstrapPrincipalIds: string[] = []
const selectedSessionIds: string[] = []
const selectedWorkspaceIds: string[] = []
const workspaceIds: string[] = []
const unexpectedOperations: string[] = []
const lifecycleEvents: string[] = []
const mountedViews: { authenticated: boolean; workspaceId: string }[] = []
const bridgeCommands: string[] = []
const desktopPreferencesBridge = createDesktopPreferencesBridgeFixture()

export function unexpectedOperation(operation: string): never {
  unexpectedOperations.push(operation)
  throw new Error(`Unexpected auth-rotation fixture operation: ${operation}`)
}

export function recordBootstrap(session: DesktopSession | undefined) {
  bootstrapSessionIds.push(session?.sessionId ?? 'guest')
  bootstrapPrincipalIds.push(session ? rotationPrincipal(session) : 'guest')
  workspaceIds.push(rotationWorkspace.id)
}

export function holdAccountBootstrap(): Promise<void> {
  return new Promise<void>((resolve) => {
    releaseAccountBootstrap = resolve
  }).finally(() => {
    releaseAccountBootstrap = undefined
  })
}

export function rotationPrincipal(session: DesktopSession | undefined): string {
  return (fixtureOptions.get('rotation') === 'principal' ||
    fixtureOptions.get('flow') === 'guest-claim') &&
    session?.credential === rotationSessions[1]!.credential
    ? 'fixture-user-b'
    : 'fixture-user-a'
}

export function observeProvider(provider: NativeSessionInventoryDiagnosticService | undefined) {
  currentProvider = provider
  originalProvider ??= provider
  if (provider && !providerSerials.has(provider)) {
    nextProviderSerial += 1
    providerSerials.set(provider, nextProviderSerial)
  }
}

export function recordEntryMount() {
  entryMounts += 1
}

export function recordWorkspaceViewMount(authenticated: boolean, workspaceId: string) {
  mountedViews.push({ authenticated, workspaceId })
  lifecycleEvents.push(`mount:${authenticated ? 'account' : 'guest'}:${workspaceId}`)
}

export function recordWorkspaceViewRetire(authenticated: boolean, workspaceId: string) {
  const index = mountedViews.findIndex(
    (view) => view.authenticated === authenticated && view.workspaceId === workspaceId
  )
  if (index >= 0) mountedViews.splice(index, 1)
  lifecycleEvents.push(`retire:${authenticated ? 'account' : 'guest'}:${workspaceId}`)
}

export function recordClientCreated(session: DesktopSession | undefined) {
  lifecycleEvents.push(`create-client:${session?.sessionId ?? 'guest'}`)
}

export const rotationBridge: DesktopShell = {
  async invoke(command, args) {
    bridgeCommands.push(command)
    switch (command) {
      case 'desktop_prompt_link_take':
        return null
      case 'desktop_auth_take_callback': {
        const callback = queuedCallback
        queuedCallback = null
        return callback
      }
      case 'desktop_identity_select_workspace': {
        const credential = args?.credential as
          | { kind?: string; session?: DesktopSession }
          | { kind?: string; credential?: string }
          | undefined
        const guestClaim = fixtureOptions.get('flow') === 'guest-claim'
        const validCredential = guestClaim
          ? (credential?.kind === 'temporary' && Boolean(credential.credential)) ||
            (credential?.kind === 'desktop' &&
              rotationSessions.some(
                (session) => session.sessionId === credential.session?.sessionId
              ))
          : credential?.kind === 'desktop' &&
            rotationSessions.some((session) => session.sessionId === credential.session?.sessionId)
        const requestedWorkspaceId = args?.workspaceId
        const validWorkspace =
          requestedWorkspaceId === rotationWorkspace.id ||
          (workspaceSwitchFlow && requestedWorkspaceId === rotationWorkspaceB.id)
        if (!validWorkspace || !validCredential) {
          return unexpectedOperation('invalid workspace selection')
        }
        selectionRequests += 1
        if (selectionRequests === 2) {
          if (fixtureOptions.get('admission') === 'refused')
            throw new Error('unauthorized: fixture refuses renewed workspace selection')
          if (fixtureOptions.get('admission') === 'held') {
            await new Promise<void>((resolve) => {
              releaseSelection = resolve
            })
            releaseSelection = undefined
          }
        }
        selectedSessionIds.push(
          credential?.kind === 'desktop' ? credential.session!.sessionId : 'guest'
        )
        selectedScope = {
          ...(requestedWorkspaceId === rotationWorkspaceB.id ? rotationScopeB : rotationScope),
        }
        selectedWorkspaceIds.push(selectedScope.workspaceId)
        return { scope: { ...selectedScope }, kind: 'device' }
      }
      case 'desktop_identity_startup_scope':
        // These auth-rotation fixtures begin with a restored cloud session.
        // Model the shell's paired-cloud startup refusal so the real Entry
        // follows its saved-session restore path without inventing a local
        // scope or treating the startup probe as an unexpected command.
        return { scope: { ...rotationScope }, kind: 'cloud' }
      case 'desktop_identity_use_device_local':
        if (fixtureOptions.get('flow') === 'guest-claim')
          throw new Error('guest claim fixture forces the cloud guest workspace')
        return { scope: { ...rotationScope }, kind: 'device' }
      case 'desktop_identity_scope':
        scopeProjections += 1
        return { ...selectedScope }
      case 'local_content_authorize_workspace':
        if (
          args?.workspaceId !== rotationWorkspace.id &&
          !(workspaceSwitchFlow && args?.workspaceId === rotationWorkspaceB.id)
        )
          return unexpectedOperation('authorize another workspace')
        return undefined
      case 'desktop_identity_workspace_cleanup_pending':
        return []
      case 'desktop_identity_carried':
        // The signed-in fixture has no signed-out projects or local moves to carry.
        // Model this read only; any settle write still fails as an unexpected operation.
        return { moves: [], projects: [] }
      case 'adea_app_version':
        return '0.0.0-fixture'
      case 'system_theme_snapshot':
        return { source: 'none', name: null, appearance: null, palette: null }
      case 'terminal_appearance_set':
        // Startup reports light or dark to the shell without touching workspace authority.
        if (args?.appearance !== 'light' && args?.appearance !== 'dark')
          return unexpectedOperation('invalid terminal appearance')
        return null
      case 'local_agent_kept_store':
      case 'pi_spend_cap_stand_in':
        // Startup reads of files that could not be opened; here there are none.
        return null
      case 'desktop_damaged_settings':
        return []
      case 'window_opacity_snapshot':
        // This startup read is a host appearance probe, not a workspace operation.
        return {
          choice: 'system',
          system: null,
          systemSource: null,
          effective: 'opaque',
          transparency: 0.985,
          glass: 0.75,
          available: false,
          layers: false,
          focused: true,
        }
      case 'desktop_update_status':
        // Production catches an unavailable updater; no updater is constructed.
        throw new Error('fixture updater unavailable')
      case 'cortana_add_on_state':
        return { availability: 'unavailable', releaseKeyPublished: false }
      case 'voice':
        return { ok: false, code: 'unavailable', message: 'Fixture voice is unavailable.' }
      case 'desktop_dev_runtime_status':
        return { status: 'ready' }
      case 'app_packages_loadable':
        // The window asks which installed apps it can load; this host has none installed.
        return []
      case 'app_packages_take_lost_list':
        // Its list of installed apps was read, so there is nothing to tell the person.
        return false
      case 'desktop_startup_marks':
        // Startup timing sent to the shell once the workspace mounts, not a workspace operation.
        return null
      case 'desktop_preferences_snapshot':
      case 'desktop_preferences_compare_save':
      case 'desktop_preferences_fence':
        return desktopPreferencesBridge.invoke(command, args)
      default:
        return unexpectedOperation(command)
    }
  },
  async listen(event, listener) {
    const handlers = listeners.get(event) ?? new Set<(payload: unknown) => void>()
    handlers.add(listener)
    listeners.set(event, handlers)
    return () => {
      handlers.delete(listener)
    }
  },
  async devExecute(rawCommand) {
    const command = rawCommand as DevCommand
    if (command.operation === 'dev.summary.workspaces') {
      return {
        schemaVersion: 1,
        requestId: command.requestId,
        operation: command.operation,
        ok: false,
        error: {
          code: 'capability_unavailable',
          retryable: false,
          message: 'fixture summary absent',
        },
      } satisfies DevReply
    }
    if (command.operation !== 'dev.session.list') return unexpectedOperation(command.operation)
    const expectedScope = [rotationScope, ...(workspaceSwitchFlow ? [rotationScopeB] : [])].find(
      (scope) =>
        scope.accountId === command.scope.accountId &&
        scope.workspaceId === command.scope.workspaceId &&
        scope.runtimeNodeId === command.scope.runtimeNodeId
    )
    if (!expectedScope) return unexpectedOperation('inventory scope mismatch')
    if (
      ['guest-claim', 'workspace-switch'].includes(fixtureOptions.get('flow') ?? '') &&
      command.body.runtimeSessionId
    ) {
      await new Promise<void>((resolve) => {
        releaseAgentSessionRead = resolve
      })
      releaseAgentSessionRead = undefined
      return {
        schemaVersion: 1,
        requestId: command.requestId,
        operation: command.operation,
        ok: true,
        value: {
          items: [
            {
              id: 'held-agent-session',
              scope: { ...command.scope },
              archived: false,
              generation: 1,
              lifecycle: 'ready',
            },
          ],
          observedAt,
        },
        observedAt,
      } satisfies DevReply
    }
    inventoryReads += 1
    if (holdInventoryRead) {
      holdInventoryRead = false
      await new Promise<void>((resolve) => {
        releaseRead = resolve
      })
      releaseRead = undefined
    }
    inventoryReplies += 1
    return {
      schemaVersion: 1,
      requestId: command.requestId,
      operation: command.operation,
      ok: true,
      value: {
        items: [
          {
            id: '00000000-0000-4000-8000-000000000040',
            scope: { ...command.scope },
            archived: false,
            generation: 1,
            lifecycle: 'ready',
            version: 1,
            projectId: '00000000-0000-4000-8000-000000000020',
            worktreeId: '00000000-0000-4000-8000-000000000050',
            repoId: '00000000-0000-4000-8000-000000000030',
            projection: 'structured',
          },
        ],
        observedAt,
      },
      observedAt,
    } satisfies DevReply
  },
}

export const rotationControls = {
  holdNextInventoryRead() {
    if (holdInventoryRead || releaseRead) return unexpectedOperation('inventory already held')
    holdInventoryRead = true
  },
  releaseInventoryRead() {
    if (!releaseRead) return unexpectedOperation('no held inventory read')
    releaseRead()
  },
  releaseWorkspaceSelection() {
    if (!releaseSelection) return unexpectedOperation('no held workspace selection')
    releaseSelection()
  },
  releaseAccountBootstrap() {
    if (!releaseAccountBootstrap) return unexpectedOperation('no held account bootstrap')
    releaseAccountBootstrap()
  },
  releaseAgentSessionRead() {
    if (!releaseAgentSessionRead) return unexpectedOperation('no held agent-session read')
    releaseAgentSessionRead()
  },
  recordAgentSessionOpenResult(result: boolean) {
    agentSessionOpenResult = result
  },
  recordAgentSessionRemoteDevActive(active: boolean) {
    agentSessionRemoteDevActive = active
  },
  recordAgentSessionDevFallback() {
    agentSessionDevFallbacks += 1
  },
  startAccountClaim() {
    if (fixtureOptions.get('flow') !== 'guest-claim')
      return unexpectedOperation('account claim outside guest-claim fixture')
    if (queuedCallback || !mountedViews.some((view) => !view.authenticated))
      return unexpectedOperation('account claim before guest startup or repeated claim')
    queuedCallback = 'adea://auth/callback?code=fixture-code&state=fixture-state'
    const handlers = listeners.get('desktop-auth-callback-ready')
    if (!handlers?.size) return unexpectedOperation('account claim before callback listener')
    for (const handler of handlers) handler({ payload: null })
  },
  captureOriginalProvider() {
    if (!originalProvider) return unexpectedOperation('capture before original provider exists')
    // Retain the actual first composed provider solely to prove that its old
    // authorization fence still refuses after a fresh provider is admitted.
    return originalProvider.capture({ workspaceId: rotationWorkspace.id })
  },
  rotateSession() {
    const handlers = listeners.get('desktop-auth-callback-ready')
    if (!handlers?.size || queuedCallback || bootstrapSessionIds.length !== 1)
      return unexpectedOperation('rotation before initial bootstrap or repeated rotation')
    queuedCallback = 'adea://auth/callback?code=fixture-code&state=fixture-state'
    // Deliver the shell event to the production receiveCallback closure.
    // Never touch Entry signals, its mounting key, or its service objects.
    for (const handler of handlers) handler({ payload: null })
  },
  report() {
    return {
      // Counts root rendering only; an inner workspace remount is a valid repair.
      entryMounts,
      bootstrapCount: bootstrapSessionIds.length,
      bootstrapSessionIds: [...bootstrapSessionIds],
      bootstrapPrincipalIds: [...bootstrapPrincipalIds],
      selectionRequests,
      scopeSelections: selectedSessionIds.length,
      selectedSessionIds: [...selectedSessionIds],
      scopeProjections,
      workspaceIds: [...workspaceIds],
      providerSerial: currentProvider ? (providerSerials.get(currentProvider) ?? 0) : 0,
      bindingAvailable: currentProvider?.scopeIdentity() !== undefined,
      inventoryReads,
      inventoryReplies,
      heldInventoryRead: releaseRead !== undefined,
      heldWorkspaceSelection: releaseSelection !== undefined,
      unexpectedOperations: [...unexpectedOperations],
      lifecycleEvents: [...lifecycleEvents],
      mountedViews: [...mountedViews],
      heldAccountBootstrap: releaseAccountBootstrap !== undefined,
      heldAgentSessionRead: releaseAgentSessionRead !== undefined,
      agentSessionOpenResult,
      agentSessionRemoteDevActive,
      agentSessionDevFallbacks,
      selectedWorkspaceIds: [...selectedWorkspaceIds],
      bridgeCommands: [...bridgeCommands],
    }
  },
}

declare global {
  interface Window {
    desktopEntryAuthRotation: typeof rotationControls
  }
}
