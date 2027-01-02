/**
 * What this device keeps in browser storage for the signed-in account, and keeping it to that
 * account. Every key the web and desktop clients write is one of three kinds:
 *
 * - device: a preference of this device (theme, sizes, shortcuts, which panes are open). Kept.
 * - account: state that names the account's projects, sessions, tasks, machines or content
 *   (Dev layouts, drafts, recents, pins, model choices, templates, notes). It belongs to one
 *   account: `adea:account-storage-owner:v1` names that account. Signing out deletes it; another
 *   account signing in deletes it before anything reads it. State kept before this marker existed
 *   is taken by the first account that signs in, once.
 * - cache: copies of the account's data that the app reads again (plugin catalog, event cursors).
 *   Deleted with the account's state.
 *
 * Sealed IndexedDB stores (relay sessions, queued relay commands, the synced-library index) hold
 * only ciphertext and queued writes that have not reached the account yet, so signing out keeps
 * them for the same account's return; another account signing in deletes them. The uploaded Home
 * background (`adea-home`) belongs to the account that added it, and is kept and deleted with them.
 *
 * `classifyStorageKey` sorts keys; `tests/unit/account-storage.test.ts` lists the device keys and
 * fails when a source file writes a key that is in neither list.
 */

export type StorageKeyClass = 'device' | 'account' | 'cache'

type KeyStore = Pick<Storage, 'getItem' | 'setItem' | 'removeItem' | 'key' | 'length'>

/** The account whose account-scoped keys this device holds; empty while signed out. */
export const ACCOUNT_STORAGE_OWNER_KEY = 'adea:account-storage-owner:v1'
/** The account whose IndexedDB stores (sealed ones, the uploaded background) this device holds. */
export const ACCOUNT_SEALED_OWNER_KEY = 'adea:account-sealed-owner:v1'
const SIGNED_OUT = ''

const ACCOUNT_KEYS: ReadonlySet<string> = new Set([
  'adea.agent-onboarding.v1',
  'adea.dev-layout-recent.v1',
  'adea.dev-onboarding.v1',
  // Unsaved source text, and which project was open.
  'adea.dev.editor-unsaved.v1',
  'adea.dev.last-selection.v1',
  'adea.dev.sessionLineage.v1',
  'adea.dev.terminal-agents.v1',
  'adea.guest-share-keys.v1',
  'adea.octy-proactive.v1',
  'adea.roam.open-session',
  'adea.sealed-names.v1',
  'adea.task-run-models.v1',
  'adea.task-run-messages.v1',
  'adea.task-runs.v1',
  'adea.terminal.commandHistory.v1',
  'adea.unacknowledged-sends.v1',
  'adea.unanswered-creates.v1',
  'adea.unprepared-turns.v1',
  'adea:agent-avatars:v1',
  'adea:agent-tasks-expanded:v1',
  // Ownerless drafts quarantined by the v3 move; no account can read them back.
  'adea:conventional-workspace:v2',
  'adea:dev-nav-marks:v1',
  'adea:dev-session-surface:v1',
  'adea:dev-tab-order:v1',
  'adea:launch-selection:v1',
  // The photo and name kept on the device before 0.169; read by nothing, cleared with the rest.
  'adea:local-profile:v1',
  'adea:prompt-templates:v1',
  'adea:workspace-machines:v1',
])

/** Keys whose next segment is the Dev runtime scope's account id (`Scope.accountId`). */
export const DEV_SCOPE_KEY_PREFIXES: readonly string[] = [
  'adea.dev-attribution-saves.v1:',
  'adea.dev-layout.v1:',
  'adea.dev-layout.v2:',
  'adea.dev-review-notes.v1:',
  'adea.dev.worktree-mode.v1.',
  'adea:dev-chat-draft:v1:',
  'adea:source-control:v1',
]

const ACCOUNT_PREFIXES: readonly string[] = [
  ...DEV_SCOPE_KEY_PREFIXES,
  'adea.background-work-applied.v1',
  'adea.dev.new-session-folder.',
  'adea.octy-payer.',
  'adea.provider-key.',
  'adea.provider-setup-pending.',
  'adea.subtasks-model-pin.',
  'adea.threads-model-pin.',
  'adea:agent-automations-open:v1:',
  'adea:dev-live-settings:v1:',
  'adea:home-focus:v1',
  'adea:home-reminders:v1',
  'adea:roam-draft:',
  'adea:roam-layout:',
  'adea:sim-character:v1:',
]

const CACHE_PREFIXES: readonly string[] = [
  'adea:plugin-catalog-cache:v2',
  'adea:workspace-events-cursor:',
  'adea:workspace-events-resume:',
]

/** Conventional-workspace records, one family per owner: `["principal",id]` or `["device-local",id]`. */
const WORKSPACE_PERSISTENCE_PREFIX = 'adea:conventional-workspace:v3'

const QUARANTINE_SUFFIX = ':quarantine:v1'

function principalOfWorkspaceRecord(key: string): string | undefined {
  const rest = key.slice(WORKSPACE_PERSISTENCE_PREFIX.length + 1)
  const end = rest.indexOf(':')
  try {
    const owner: unknown = JSON.parse(decodeURIComponent(end < 0 ? rest : rest.slice(0, end)))
    return Array.isArray(owner) && owner[0] === 'principal' && typeof owner[1] === 'string'
      ? owner[1]
      : undefined
  } catch {
    return undefined
  }
}

/**
 * The kind of a browser-storage key. Anything not account state or a cache is a device preference
 * and is kept. A `:quarantine:v1` copy is the kind of the key it was taken from.
 */
export function classifyStorageKey(key: string): StorageKeyClass {
  if (key.endsWith(QUARANTINE_SUFFIX))
    return classifyStorageKey(key.slice(0, -QUARANTINE_SUFFIX.length))
  if (ACCOUNT_KEYS.has(key)) return 'account'
  if (key.startsWith(WORKSPACE_PERSISTENCE_PREFIX))
    return principalOfWorkspaceRecord(key) === undefined ? 'device' : 'account'
  if (ACCOUNT_PREFIXES.some((prefix) => key.startsWith(prefix))) return 'account'
  if (CACHE_PREFIXES.some((prefix) => key.startsWith(prefix))) return 'cache'
  return 'device'
}

function localStore(): KeyStore | undefined {
  try {
    return globalThis.localStorage
  } catch {
    return undefined
  }
}

function keysOf(storage: KeyStore): string[] {
  const keys: string[] = []
  try {
    for (let index = 0; index < storage.length; index += 1) {
      const key = storage.key(index)
      if (key !== null) keys.push(key)
    }
  } catch {
    // Storage that refuses to list keeps nothing this could clear.
  }
  return keys
}

function removeKeys(storage: KeyStore, keep: (key: string) => boolean): number {
  const removed: string[] = []
  for (const key of keysOf(storage)) {
    if (keep(key)) continue
    try {
      storage.removeItem(key)
      removed.push(key)
    } catch {
      // Best effort: a refused removal leaves the key for the next sign-in to retry.
    }
  }
  announceRemoved(storage, removed)
  return removed.length
}

/**
 * Tells this window's own stores their keys are gone. The browser sends `storage` events to the
 * other windows only, and a store still holding the last account's value would show it to the next
 * account and write it back.
 */
function announceRemoved(storage: KeyStore, keys: readonly string[]) {
  if (storage !== localStore() || typeof StorageEvent === 'undefined') return
  for (const key of keys) globalThis.dispatchEvent(new StorageEvent('storage', { key }))
}

function read(storage: KeyStore, key: string): string | null {
  try {
    return storage.getItem(key)
  } catch {
    return null
  }
}

function write(storage: KeyStore, key: string, value: string) {
  try {
    storage.setItem(key, value)
  } catch {
    // Storage that refuses writes keeps no account state either.
  }
}

// One shared set, because a module can reach the page from more than one bundle.
const clearedListeners = ((globalThis as Record<symbol, unknown>)[
  Symbol.for('adea.workspace-ui.account-storage-cleared')
] ??= new Set<() => void>()) as Set<() => void>

/**
 * Calls `forget` after this window deleted an account's state. A module that keeps a stored
 * account value in memory drops its copy there: the window lives on through a sign-out, so the
 * copy would show in the next account, and the next save would write it back.
 */
export function onAccountStorageCleared(forget: () => void): void {
  clearedListeners.add(forget)
}

/** A microtask later: accounts are reconciled inside a memo, where no signal may be written. */
function announceCleared() {
  queueMicrotask(() => {
    for (const forget of clearedListeners) forget()
  })
}

const isAccountOrCache = (key: string) => {
  const kind = classifyStorageKey(key)
  return kind === 'account' || kind === 'cache'
}

/**
 * Deletes the account-scoped keys and caches this device holds, whichever account wrote them, and
 * marks the device signed out. Device preferences, and the device-local Home's records, stay.
 */
export function clearAccountStorage(storage: KeyStore | undefined = localStore()): number {
  if (!storage) return 0
  const removed = removeKeys(storage, (key) => !isAccountOrCache(key))
  write(storage, ACCOUNT_STORAGE_OWNER_KEY, SIGNED_OUT)
  announceCleared()
  return removed
}

/** Deletes the conventional-workspace records of every principal but `principalId`. */
function removeForeignWorkspaceRecords(storage: KeyStore, principalId: string | null) {
  removeKeys(storage, (key) => {
    if (!key.startsWith(WORKSPACE_PERSISTENCE_PREFIX)) return true
    const owned = principalOfWorkspaceRecord(key)
    return owned === undefined || owned === principalId
  })
}

export type AccountStorageAdoption = 'kept' | 'adopted' | 'cleared'

/**
 * Gives this device's account-scoped state to `principalId` as it signs in. Its own state is kept;
 * state written signed out, or before this marker existed, becomes its own once; another
 * account's state, and any conventional-workspace record another principal owns, is deleted.
 */
export function adoptAccountStorage(
  principalId: string,
  storage: KeyStore | undefined = localStore()
): AccountStorageAdoption {
  if (!storage) return 'kept'
  const owner = read(storage, ACCOUNT_STORAGE_OWNER_KEY)
  let outcome: AccountStorageAdoption = owner === principalId ? 'kept' : 'adopted'
  if (owner !== null && owner !== SIGNED_OUT && owner !== principalId) {
    removeKeys(storage, (key) => !isAccountOrCache(key))
    announceCleared()
    outcome = 'cleared'
  }
  removeForeignWorkspaceRecords(storage, principalId)
  if (owner !== principalId) write(storage, ACCOUNT_STORAGE_OWNER_KEY, principalId)
  return outcome
}

/**
 * Deletes Dev state kept for another Dev runtime account than `devAccountId` (Dev layouts, drafts,
 * worktree modes, source-control drafts, review notes). Returns how many keys went.
 */
export function pruneForeignDevScopes(
  devAccountId: string,
  storage: KeyStore | undefined = localStore()
): number {
  if (!storage || !devAccountId) return 0
  return removeKeys(storage, (key) => {
    const prefix = DEV_SCOPE_KEY_PREFIXES.find((candidate) => key.startsWith(candidate))
    if (!prefix) return true
    const rest = key.slice(prefix.length).replace(/^[:/]/, '')
    const end = rest.search(/[:/]/)
    const segment = end < 0 ? rest : rest.slice(0, end)
    try {
      return decodeURIComponent(segment) === devAccountId
    } catch {
      return segment === devAccountId
    }
  })
}

const LAST_SELECTION_KEY = 'adea.dev.last-selection.v1'

/**
 * Gives what this device keeps for one Dev runtime workspace (layouts, drafts, notes) to another:
 * projects made signed out follow the sign-in. `ids` names the ids that changed. What the other
 * workspace already keeps for the same thing stays.
 */
export function moveDevScopeStorage(
  move: Readonly<{
    from: Readonly<{ workspaceId: string }>
    to: Readonly<{ workspaceId: string }>
    ids: Readonly<Record<string, string>>
  }>,
  storage: KeyStore | undefined = localStore()
): void {
  if (!storage) return
  const renamed = [...Object.entries(move.ids), [move.from.workspaceId, move.to.workspaceId]]
  const rename = (text: string) =>
    renamed.reduce((value, [from, to]) => value.replaceAll(from!, to!), text)
  for (const key of keysOf(storage)) {
    if (!key.includes(move.from.workspaceId)) continue
    if (!DEV_SCOPE_KEY_PREFIXES.some((prefix) => key.startsWith(prefix))) continue
    const value = read(storage, key)
    const target = rename(key)
    if (value !== null && read(storage, target) === null) write(storage, target, rename(value))
    if (read(storage, target) === null) continue
    try {
      storage.removeItem(key)
    } catch {
      // The copy is what counts; the old key is only left over.
    }
  }
  // The project and session shown last, so the workspace opens where the person was.
  const selection = read(storage, LAST_SELECTION_KEY)
  try {
    const shown = JSON.parse(selection ?? '{}') as Record<string, unknown>
    const { [move.from.workspaceId]: last, ...others } = shown
    if (last === undefined) return
    delete others[move.to.workspaceId]
    const next = { ...others, [move.to.workspaceId]: JSON.parse(rename(JSON.stringify(last))) }
    write(storage, LAST_SELECTION_KEY, JSON.stringify(next))
  } catch {
    // Not readable: the workspace opens on its first session.
  }
}

/** Relay sessions, queued relay commands, and the uploaded Home background. */
const ACCOUNT_DATABASES: readonly string[] = [
  'adea-relay-session',
  'adea-relay-queued',
  'adea-home',
]

/** IndexedDB databases that belong to one account: the fixed ones and synced-library indexes. */
export function isAccountDatabase(name: string): boolean {
  return ACCOUNT_DATABASES.includes(name) || name.startsWith('adea-device-sync:')
}

type DatabaseFactory = Pick<IDBFactory, 'deleteDatabase'> & Partial<Pick<IDBFactory, 'databases'>>

function indexedDatabases(): DatabaseFactory | undefined {
  try {
    return globalThis.indexedDB
  } catch {
    return undefined
  }
}

/** Deletes the account's IndexedDB stores; a factory that cannot list them loses the fixed ones. */
export async function deleteAccountDatabases(
  factory: DatabaseFactory | undefined = indexedDatabases()
): Promise<void> {
  if (!factory) return
  let names = [...ACCOUNT_DATABASES]
  try {
    if (factory.databases)
      names = (await factory.databases()).map(({ name }) => name ?? '').filter(isAccountDatabase)
  } catch {
    // Listing is unavailable: the fixed names are still deleted.
  }
  await Promise.all(
    names.map(
      (name) =>
        new Promise<void>((resolve) => {
          try {
            const request = factory.deleteDatabase(name)
            request.addEventListener('success', () => resolve())
            request.addEventListener('error', () => resolve())
            request.addEventListener('blocked', () => resolve())
          } catch {
            resolve()
          }
        })
    )
  )
}

export type AccountStorageState = Readonly<{
  /** True only for a real account, never a guest or a workspace still opening. */
  authenticated: boolean
  /** The account's id; null when the app knows there is none, undefined until it knows. */
  principalId: string | null | undefined
  /**
   * Whether a signed-out state is final. The web app knows it is when its bootstrap settles. The
   * desktop app opens its local Home signed out while it restores a saved sign-in, so there only
   * a sign-out seen in this window (or `signOutAccountStorage`) counts.
   */
  signedOutIsFinal: boolean
}>

export type AccountStorageEnvironment = Readonly<{
  storage?: KeyStore
  databases?: DatabaseFactory
}>

let signedInAs: string | undefined
let signedOutHere = false
let claiming: Promise<void> = Promise.resolve()

/** Tells the open windows that the uploaded background went; only an account change loads this. */
const announceDeleted = () =>
  import('./home-upload-store').then(
    ({ announceHomeUploadDeleted }) => announceHomeUploadDeleted(),
    () => undefined
  )

/** Resolves once no other account's IndexedDB stores are left to delete: read them after it. */
export const accountStorageClaimed = (): Promise<void> => claiming

/** Whether everything this device keeps was already claimed for `principalId`. */
export function accountStorageIsFor(
  principalId: string,
  storage: KeyStore | undefined = localStore()
): boolean {
  return (
    !storage ||
    (read(storage, ACCOUNT_STORAGE_OWNER_KEY) === principalId &&
      read(storage, ACCOUNT_SEALED_OWNER_KEY) === principalId)
  )
}

/**
 * Makes this device's browser storage `principalId`'s, deleting another account's. Resolves once
 * another account's IndexedDB stores, its relay keys among them, are gone.
 */
export async function claimAccountStorage(
  principalId: string,
  environment: AccountStorageEnvironment = {}
): Promise<void> {
  const storage = environment.storage ?? localStore()
  adoptAccountStorage(principalId, storage)
  if (!storage) return
  const sealedOwner = read(storage, ACCOUNT_SEALED_OWNER_KEY)
  if (sealedOwner === principalId) return
  write(storage, ACCOUNT_SEALED_OWNER_KEY, principalId)
  if (!sealedOwner) return
  claiming = deleteAccountDatabases(environment.databases ?? indexedDatabases()).then(
    announceDeleted
  )
  await claiming
}

/**
 * Keeps browser storage to the account the app is signed in to. Call it whenever the account, or
 * whether one is signed in, may have changed, before views read their stored state.
 */
export function reconcileAccountStorage(
  state: AccountStorageState,
  environment: AccountStorageEnvironment = {}
): void {
  const storage = environment.storage ?? localStore()
  if (state.authenticated && state.principalId) {
    const principalId = state.principalId
    if (signedInAs === principalId) return
    signedInAs = principalId
    signedOutHere = false
    void claimAccountStorage(principalId, { ...environment, ...(storage ? { storage } : {}) })
    return
  }
  if (state.authenticated || state.principalId === undefined) return
  if (signedInAs !== undefined) {
    signOutAccountStorage(environment)
    return
  }
  if ((!state.signedOutIsFinal && !signedOutHere) || !storage) return
  const owner = read(storage, ACCOUNT_STORAGE_OWNER_KEY)
  if (owner === SIGNED_OUT) {
    // The workspace that was open at the sign-out saved its drafts once more as it closed.
    removeForeignWorkspaceRecords(storage, state.principalId)
    return
  }
  // Another window may have signed in since this one signed out.
  if (!state.signedOutIsFinal) return
  if (owner === null) write(storage, ACCOUNT_STORAGE_OWNER_KEY, SIGNED_OUT)
  else clearAccountStorage(storage)
}

/** The sign-out path: deletes the signed-out account's state and caches from this device. */
export function signOutAccountStorage(environment: AccountStorageEnvironment = {}): void {
  signedInAs = undefined
  signedOutHere = true
  clearAccountStorage(environment.storage ?? localStore())
}

/**
 * Calls `left` when another tab signs out or signs in as someone else while this one still shows
 * `principalId`: its session is gone, and everything on screen is that account's. Answers with how
 * to stop.
 */
export function watchAccountLeavesElsewhere(
  principalId: () => string | undefined,
  left: () => void,
  target: Pick<Window, 'addEventListener' | 'removeEventListener'> = window
): () => void {
  const changed = (event: StorageEvent) => {
    const shown = principalId()
    if (event.key === ACCOUNT_STORAGE_OWNER_KEY && shown && event.newValue !== shown) left()
  }
  target.addEventListener('storage', changed)
  return () => target.removeEventListener('storage', changed)
}

/** Tests only: forgets which account this module last saw signed in. */
export function resetAccountStorageForTests(): void {
  signedInAs = undefined
  signedOutHere = false
}
