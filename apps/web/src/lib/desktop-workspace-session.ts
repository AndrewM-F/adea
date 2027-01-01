import {
  ApiClientError,
  type AgentHqApiClient,
  type ApiWorkspaceBootstrapResponse,
} from '@adea-ai/api-client'
import type { DesktopSession } from '@adea-ai/auth/desktop'
import type { DesktopDevScopeSelector } from './desktop-dev-scope'

type WorkspaceClient = Pick<AgentHqApiClient, 'bootstrapWorkspace' | 'claimTemporaryWorkspace'>

export type TemporaryWorkspaceVault = Readonly<{
  clear(): Promise<void>
  save(credential: string): Promise<void>
}>

export type DesktopWorkspaceBootstrap = Readonly<{
  deviceLocal?: boolean
  accountLabel: string | null
  temporary: boolean
  temporaryCredential: string | null
  temporaryCredentialPersisted: boolean
  userId?: string
  workspace: ApiWorkspaceBootstrapResponse['activeWorkspace']
  workspaces: ApiWorkspaceBootstrapResponse['workspaces']
}>

/**
 * Applies the removal of the open workspace's view. Solid finishes the removal and then throws the
 * first error a cleanup in that view raised. The view is gone either way, so the error is reported
 * and the next workspace still opens: a sign-out stopped here left a window with nothing to press.
 */
export function flushWorkspaceTakedown(
  flush: () => void,
  report: (error: unknown) => void = (error) =>
    console.error('desktop workspace: closing the open workspace raised an error', error)
): void {
  try {
    flush()
  } catch (error) {
    report(error)
  }
}

type ListedWorkspace = DesktopWorkspaceBootstrap['workspaces'][number]

function invalidateDistinctWorkspaces(
  workspaceIds: readonly (string | null | undefined)[],
  invalidateWorkspace: (workspaceId: string) => void
): void {
  // An identity transition passes the few workspaces that may be showing; avoid allocating a Set
  // for that common case while keeping large id lists linear.
  if (workspaceIds.length > 8) {
    for (const workspaceId of new Set(workspaceIds)) {
      if (workspaceId) invalidateWorkspace(workspaceId)
    }
    return
  }
  for (let index = 0; index < workspaceIds.length; index += 1) {
    const workspaceId = workspaceIds[index]
    if (!workspaceId) continue
    let duplicate = false
    for (let prior = 0; prior < index; prior += 1) {
      if (workspaceIds[prior] === workspaceId) {
        duplicate = true
        break
      }
    }
    if (!duplicate) invalidateWorkspace(workspaceId)
  }
}

/** Retires principal-bound workspace state before a replacement session is visible. */
export function transitionDesktopWorkspaceIdentity({
  currentSession,
  nextSession,
  workspaceIds,
  invalidateWorkspace,
  retireWorkspace,
  setSession,
}: Readonly<{
  currentSession: DesktopSession | undefined
  nextSession: DesktopSession | undefined
  workspaceIds: readonly (string | null | undefined)[]
  invalidateWorkspace(workspaceId: string): void
  retireWorkspace(): void
  setSession(session: DesktopSession | undefined): void
}>): boolean {
  const sameSession =
    currentSession?.sessionId === nextSession?.sessionId &&
    currentSession?.credential === nextSession?.credential &&
    currentSession?.expiresAt === nextSession?.expiresAt
  if (!sameSession) {
    invalidateDistinctWorkspaces(workspaceIds, invalidateWorkspace)
    retireWorkspace()
  }
  setSession(nextSession)
  return !sameSession
}

function sameWorkspaceLogo(left: ListedWorkspace['logo'], right: ListedWorkspace['logo']): boolean {
  if (left === right) return true
  if (left.kind !== right.kind) return false
  return ('value' in left ? left.value : undefined) === ('value' in right ? right.value : undefined)
}

// A refresh delivers freshly parsed workspace objects even when nothing changed. Comparing the
// fields directly avoids stringifying both lists (including image logos) on every refresh.
function sameWorkspace(left: ListedWorkspace, right: ListedWorkspace): boolean {
  if (left === right) return true
  if (left.id !== right.id) return false
  if (left.version !== right.version) return false
  if (left.updatedAt !== right.updatedAt) return false
  if (left.name !== right.name) return false
  if (left.accent !== right.accent) return false
  if (left.scene !== right.scene) return false
  if (left.sortOrder !== right.sortOrder) return false
  if (left.canDelete !== right.canDelete) return false
  if (left.canArchive !== right.canArchive) return false
  if (left.canEdit !== right.canEdit) return false
  if (left.isPersonal !== right.isPersonal) return false
  if (left.deletionPending !== right.deletionPending) return false
  if (left.tasksReadOnly !== right.tasksReadOnly) return false
  return sameWorkspaceLogo(left.logo, right.logo)
}

function sameWorkspaceList(
  left: DesktopWorkspaceBootstrap['workspaces'],
  right: DesktopWorkspaceBootstrap['workspaces']
): boolean {
  if (left === right) return true
  if (left.length !== right.length) return false
  for (let index = 0; index < left.length; index += 1) {
    const leftWorkspace = left[index]
    const rightWorkspace = right[index]
    if (leftWorkspace === rightWorkspace) continue
    if (!leftWorkspace || !rightWorkspace || !sameWorkspace(leftWorkspace, rightWorkspace))
      return false
  }
  return true
}

function listedWorkspaceFor(
  current: DesktopWorkspaceBootstrap,
  listed: DesktopWorkspaceBootstrap['workspaces']
): DesktopWorkspaceBootstrap['workspace'] {
  const activeId = current.workspace?.id
  let personal: ListedWorkspace | undefined
  for (const workspace of listed) {
    if (workspace.id === activeId) return workspace
    if (personal === undefined && workspace.isPersonal) personal = workspace
  }
  return personal ?? listed[0] ?? null
}

/**
 * The opened state with the member's workspaces as just read. The one it opened with stays unless
 * it is gone (archived, left, deleted), and then Home opens. The same list keeps the same state,
 * and this computer's own Home follows no hosted list.
 */
export function withListedWorkspaces(
  current: DesktopWorkspaceBootstrap,
  listed: DesktopWorkspaceBootstrap['workspaces']
): DesktopWorkspaceBootstrap {
  if (current.deviceLocal || sameWorkspaceList(current.workspaces, listed)) return current
  return {
    ...current,
    workspace: listedWorkspaceFor(current, listed),
    workspaces: listed,
  }
}

/**
 * Opens `next` in the window. The workspace already shown (Try again while offline) keeps its view
 * and what is typed in it. For another one the old view comes down first: the store is reset for
 * the new workspace, and a view still mounted would save that reset over its own drafts.
 */
export function showDesktopWorkspace(options: {
  current: DesktopWorkspaceBootstrap | null
  shownWorkspaceId: string | null
  next: DesktopWorkspaceBootstrap
  takeDown(): void
  switchWorkspace(workspaceId: string | null): void
  show(workspace: DesktopWorkspaceBootstrap): void
}): void {
  const { current, next } = options
  const workspaceId = next.workspace?.id ?? null
  const shown =
    current !== null && current.userId === next.userId && options.shownWorkspaceId === workspaceId
  if (!shown) {
    if (current) options.takeDown()
    options.switchWorkspace(workspaceId)
  }
  options.show(next)
}

export function createWorkspaceRequestGuard() {
  let latestRequest = 0
  return Object.freeze({
    begin() {
      const request = ++latestRequest
      return () => request === latestRequest
    },
    invalidate() {
      latestRequest += 1
    },
  })
}

/** Keep a local view in place when a saved session arrives after the person started using it. */
export function createStartupRestoreHandoff(options: {
  isLocalWorkspaceActive(): boolean
  defer(session: DesktopSession): void
  open(session?: DesktopSession): Promise<void>
}) {
  let localWorkspaceUsed = false
  return {
    localWorkspaceUsed: () => localWorkspaceUsed,
    recordActivity() {
      if (options.isLocalWorkspaceActive()) localWorkspaceUsed = true
    },
    async openRestored(session?: DesktopSession) {
      if (session && localWorkspaceUsed && options.isLocalWorkspaceActive()) {
        options.defer(session)
        return
      }
      await options.open(session)
    },
  }
}

/**
 * Resolves when the computer reports a connection, or after a minute: a network can also come back
 * (a hotel sign-in page answered) with no event.
 */
export function waitForReconnect(target: EventTarget, everyMs = 60_000): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer)
      target.removeEventListener('online', done)
      resolve()
    }
    const timer = setTimeout(done, everyMs)
    target.addEventListener('online', done)
  })
}

const waitForTimeout = (ms: number) => new Promise<void>((done) => setTimeout(done, ms))

const DEFAULT_RESTORED_WORKSPACE_DELAYS = [2_000, 6_000] as const

/**
 * Opens a saved sign-in's cloud workspace behind the local startup workspace, and tries again a
 * couple of times when the open fell back to local (a transient failure, such as the page reloading
 * mid-launch), then after each `reconnected`. Stops as soon as the cloud workspace is open, the restore was deferred because the
 * person is working locally, or the request is no longer current (signed out, a newer sign-in).
 */
export async function openRestoredWithRetry(options: {
  open(): Promise<void>
  stillLocal(): boolean
  isCurrent(): boolean
  delaysMs?: readonly number[]
  wait?(ms: number): Promise<void>
  /** Resolves when the connection may be back. Absent: the delays are all there is. */
  reconnected?(): Promise<void>
}): Promise<void> {
  const wait = options.wait ?? waitForTimeout
  const fellBack = () => options.isCurrent() && options.stillLocal()
  await options.open()
  for (const delay of options.delaysMs ?? DEFAULT_RESTORED_WORKSPACE_DELAYS) {
    if (!fellBack()) return
    await wait(delay)
    if (!fellBack()) return
    await options.open()
  }
  while (options.reconnected && fellBack()) {
    await options.reconnected()
    if (fellBack()) await options.open()
  }
}

/**
 * Opens the workspace of a sign-in that is already saved, trying once more when the open throws.
 * What it throws is about the view, not the sign-in, so it is returned rather than thrown: the
 * caller must not ask for another sign-in. A newer request ends it quietly.
 */
export async function openSignedInWorkspace(options: {
  open(): Promise<void>
  isCurrent(): boolean
  delayMs?: number
  wait?(ms: number): Promise<void>
}): Promise<{ error: unknown } | undefined> {
  const wait = options.wait ?? waitForTimeout
  try {
    await options.open()
    return undefined
  } catch {
    await wait(options.delayMs ?? 500)
  }
  if (!options.isCurrent()) return undefined
  try {
    await options.open()
    return undefined
  } catch (error) {
    return options.isCurrent() ? { error } : undefined
  }
}

const STARTUP_WORKSPACE_ACTIVITY_EVENTS = [
  'pointerdown',
  'keydown',
  'beforeinput',
  'input',
  'change',
  'compositionstart',
  'paste',
  'cut',
  'drop',
  'adea:insert-text',
  'adea:insert-files',
] as const

/** Observe edits before target handlers can consume paste, drop, or other input events. */
export function watchStartupWorkspaceActivity(target: EventTarget, record: () => void): () => void {
  for (const event of STARTUP_WORKSPACE_ACTIVITY_EVENTS)
    target.addEventListener(event, record, true)
  return () => {
    for (const event of STARTUP_WORKSPACE_ACTIVITY_EVENTS)
      target.removeEventListener(event, record, true)
  }
}

export async function loadTemporaryWorkspaceCredential(
  load: () => Promise<string | null>,
  timeoutMs = 1_500
): Promise<string | null> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return null
  let timeout: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      load().catch(() => null),
      new Promise<null>((resolve) => {
        timeout = setTimeout(() => resolve(null), timeoutMs)
      }),
    ])
  } finally {
    if (timeout) clearTimeout(timeout)
  }
}

/** How long Adea may take to answer one request that a window opening its workspace waits for. */
const WORKSPACE_ANSWER_TIMEOUT_MS = 15_000

/** Ends a wait a hanging connection would hold for minutes; the window then opens locally. */
async function answeredInTime<T>(answer: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      answer,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new TypeError(`ADEA did not answer within ${timeoutMs} ms`)),
          timeoutMs
        )
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

export async function bootstrapDesktopWorkspace({
  createClient,
  session,
  storedTemporaryCredential,
  onTemporaryCredentialClaimed,
  temporaryVault,
  timeoutMs = WORKSPACE_ANSWER_TIMEOUT_MS,
}: Readonly<{
  createClient(
    input: Readonly<{
      session?: DesktopSession
      temporaryCredential?: string
    }>
  ): WorkspaceClient
  session?: DesktopSession
  storedTemporaryCredential: string | null
  onTemporaryCredentialClaimed?(): void
  temporaryVault: TemporaryWorkspaceVault
  timeoutMs?: number
}>): Promise<DesktopWorkspaceBootstrap> {
  let temporaryCredential = storedTemporaryCredential
  let temporaryCredentialPersisted = Boolean(storedTemporaryCredential)

  if (session && temporaryCredential) {
    const claimingClient = createClient({ session, temporaryCredential })
    const claimed = await answeredInTime(
      claimingClient.claimTemporaryWorkspace(temporaryCredential),
      timeoutMs
    ).then(
      () => true,
      (error: unknown) => {
        // The guest workspace is gone (expired, or another account took it), so the account opens
        // without it. The credential stays saved: Adea says the same when the claim itself failed,
        // and the next open claims it again.
        if (error instanceof ApiClientError && error.status === 404) return false
        throw error
      }
    )
    temporaryCredential = null
    temporaryCredentialPersisted = false
    if (claimed) {
      await temporaryVault.clear().catch(() => undefined)
      onTemporaryCredentialClaimed?.()
    }
  }

  const client = createClient({
    ...(session ? { session } : {}),
    ...(temporaryCredential ? { temporaryCredential } : {}),
  })
  const result = await answeredInTime(client.bootstrapWorkspace(), timeoutMs)

  if (result.principal.temporary) {
    // The cloud issues a credential only when it created the guest session: either this device
    // had none, or the one it presented was not recognized (expired, or the hosted record was
    // reset). The issued credential must replace the stored one. Otherwise every later request
    // keeps presenting the dead credential and fails as "signed out" while the bootstrap itself
    // looked fine.
    const issued = result.temporaryCredential
    if (!temporaryCredential && !issued) {
      throw new Error('Desktop guest credential is unavailable')
    }
    if (issued) {
      temporaryCredential = issued
      try {
        await temporaryVault.save(issued)
        temporaryCredentialPersisted = true
      } catch {
        // A device vault failure must not prevent a guest from using this session.
        temporaryCredentialPersisted = false
      }
    }
  }

  return Object.freeze({
    accountLabel: result.principal.displayName ?? null,
    temporary: result.principal.temporary,
    temporaryCredential,
    temporaryCredentialPersisted,
    userId: result.principal.userId,
    workspace: result.activeWorkspace,
    workspaces: result.workspaces,
  })
}

/** Select the authoritative local identity before constructing or admitting Home.
 * Stale requests never authorize content or commit UI state. Paired cloud bindings
 * are not local identities and must remain unavailable here. */
export async function prepareDeviceLocalWorkspace(options: {
  selector: Pick<DesktopDevScopeSelector, 'selectDeviceLocal'> &
    Partial<Pick<DesktopDevScopeSelector, 'selectForStartup'>>
  preserveCurrentScope?: boolean
  requestIsCurrent(): boolean
  authorizeWorkspace(workspaceId: string): Promise<unknown>
  storedTemporaryCredential: string | null
  /** Told which identity the shell answered with: `device` holds a hosted workspace's scope. */
  onSelected?(kind: 'guest' | 'device' | 'cloud'): void
}): Promise<ReturnType<typeof deviceLocalWorkspace> | undefined> {
  if (!options.requestIsCurrent()) return undefined
  const selected =
    options.preserveCurrentScope && options.selector.selectForStartup
      ? await options.selector.selectForStartup()
      : await options.selector.selectDeviceLocal()
  if (!options.requestIsCurrent() || !selected.ok) return undefined
  options.onSelected?.(selected.kind)
  await options.authorizeWorkspace(selected.scope.workspaceId)
  if (!options.requestIsCurrent()) return undefined
  return deviceLocalWorkspace(selected.scope, options.storedTemporaryCredential)
}

/**
 * The workspace this machine opens when the cloud cannot be reached: the shell's own
 * device-local identity presented as Home. Nothing here is hosted, so it needs no account and
 * no network. A stored guest credential is kept so the cloud workspace comes back on the next
 * successful bootstrap.
 */
export function deviceLocalWorkspace(
  scope: Readonly<{ workspaceId: string }>,
  storedTemporaryCredential: string | null,
  now: Date = new Date()
): DesktopWorkspaceBootstrap & { workspace: NonNullable<DesktopWorkspaceBootstrap['workspace']> } {
  const workspace: ApiWorkspaceBootstrapResponse['activeWorkspace'] = {
    accent: null,
    canArchive: false,
    canDelete: false,
    id: scope.workspaceId,
    isPersonal: true,
    logo: { kind: 'home' },
    name: 'Home',
    scene: 'home',
    sortOrder: 0,
    updatedAt: now.toISOString(),
    version: 1,
  }
  return Object.freeze({
    deviceLocal: true,
    accountLabel: null,
    temporary: true,
    temporaryCredential: storedTemporaryCredential,
    temporaryCredentialPersisted: Boolean(storedTemporaryCredential),
    workspace,
    workspaces: [workspace],
  })
}

/** Stable diagnostics only: never render an upstream HTML body or redirect URL. */
export function desktopWorkspaceFailureMessage(error: unknown): string {
  if (error instanceof ApiClientError) {
    if (error.code === 'cloud_access_required')
      return 'A sign-in page is blocking ADEA’s service: a service configuration issue, not a request to register. Contact support.'
    if (error.code === 'cloud_response_invalid') return 'Workspace service error. Contact support.'
  }
  return 'Couldn’t reach ADEA. Your local data is safe.'
}

/** Local startup is authoritative: the local workspace opens first and a saved cloud login
 * never gates it. A saved sign-in is then restored behind it, so a person who signed in stays
 * signed in after a relaunch; only an authenticated restore upgrades the workspace, and nothing
 * replaces it once a newer request (a sign-in, a workspace switch) has started. A refused local
 * scope keeps the existing authenticated restore flow. The returned `signedIn` settles when that
 * background restore does. A restore that could not check the sign-in (offline, or the credential
 * store was slow while the shell booted) is tried again after `retryDelaysMs`, then after each
 * `reconnected`, so a relaunch does not leave the window signed out while the shell still holds the
 * sign-in. */
export async function openDesktopWorkspaceForStartup(options: {
  requestIsCurrent(): boolean
  openLocal(): Promise<boolean>
  restore(): Promise<import('@adea-ai/auth/desktop').DesktopSessionState>
  openRestored(session?: DesktopSession): Promise<void>
  /** Nobody is signed in: no sign-in was saved, or Adea refused it for good. */
  signedOut?(): Promise<void>
  retryDelaysMs?: readonly number[]
  wait?(ms: number): Promise<void>
  /** Resolves when the connection may be back. Absent: the delays are all there is. */
  reconnected?(): Promise<void>
  /**
   * Resolves once the local workspace has painted. A saved sign-in is checked behind the local
   * workspace only after this, so its network read never competes with the first local frame.
   */
  waitForFirstPaint?(): Promise<void>
}): Promise<{ signedIn?: Promise<void> }> {
  if (!options.requestIsCurrent()) return {}
  const opened = await options.openLocal().catch(() => false)
  if (!options.requestIsCurrent()) return {}
  if (opened) return { signedIn: restoreSignInBehindLocal(options) }
  const restored = await options.restore()
  if (!options.requestIsCurrent()) return {}
  await options.openRestored(restored.status === 'authenticated' ? restored.session : undefined)
  return {}
}

/** Waits between startup restores that could not check the saved sign-in. */
const STARTUP_RESTORE_RETRY_MS = [3_000, 10_000, 30_000, 60_000] as const

async function restoreSignInBehindLocal(options: {
  requestIsCurrent(): boolean
  restore(): Promise<import('@adea-ai/auth/desktop').DesktopSessionState>
  openRestored(session?: DesktopSession): Promise<void>
  signedOut?(): Promise<void>
  retryDelaysMs?: readonly number[]
  wait?(ms: number): Promise<void>
  reconnected?(): Promise<void>
  waitForFirstPaint?(): Promise<void>
}): Promise<void> {
  const wait = options.wait ?? waitForTimeout
  const delays = options.retryDelaysMs ?? STARTUP_RESTORE_RETRY_MS
  await options.waitForFirstPaint?.().catch(() => undefined)
  if (!options.requestIsCurrent()) return
  let restored = await options.restore().catch(() => undefined)
  // Offline: the sign-in is kept but unchecked, so it is checked again a few times.
  // Unreadable: the local workspace stays exactly as it is.
  for (const delay of delays) {
    if (restored?.status !== 'offline' || !options.requestIsCurrent()) break
    await wait(delay)
    if (!options.requestIsCurrent()) return
    restored = await options.restore().catch(() => undefined)
  }
  while (options.reconnected && restored?.status === 'offline' && options.requestIsCurrent()) {
    await options.reconnected()
    if (!options.requestIsCurrent()) return
    restored = await options.restore().catch(() => undefined)
  }
  if (!options.requestIsCurrent()) return
  if (restored?.status === 'unauthenticated') await options.signedOut?.().catch(() => undefined)
  if (restored?.status !== 'authenticated') return
  await options.openRestored(restored.session).catch(() => undefined)
}
