// Local app state belongs to the signed-in account, not the device: signing out deletes it,
// another account signing in deletes the last one's before anything reads it, and state kept before
// accounts owned it is taken by the first account that signs in, once. Device preferences stay.
import { afterEach, describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

import {
  ACCOUNT_SEALED_OWNER_KEY,
  ACCOUNT_STORAGE_OWNER_KEY,
  adoptAccountStorage,
  classifyStorageKey,
  clearAccountStorage,
  accountStorageClaimed,
  deleteAccountDatabases,
  isAccountDatabase,
  moveDevScopeStorage,
  pruneForeignDevScopes,
  reconcileAccountStorage,
  resetAccountStorageForTests,
  signOutAccountStorage,
  watchAccountLeavesElsewhere,
} from '../../src/account-storage'

const ALICE = 'a600cca8-0000-4000-8000-000000000001'
const BOB = 'd8371d8f-0000-4000-8000-000000000002'
const DEV_SELF = '11111111-0000-4000-8000-000000000003'
const DEV_OTHER = '22222222-0000-4000-8000-000000000004'

class MemoryStorage {
  readonly items = new Map<string, string>()
  get length() {
    return this.items.size
  }
  key(index: number) {
    return [...this.items.keys()][index] ?? null
  }
  getItem(key: string) {
    return this.items.get(key) ?? null
  }
  setItem(key: string, value: string) {
    this.items.set(key, value)
  }
  removeItem(key: string) {
    this.items.delete(key)
  }
  clear() {
    this.items.clear()
  }
}

const workspaceRecord = (kind: 'principal' | 'device-local', id: string) =>
  `adea:conventional-workspace:v3:${encodeURIComponent(JSON.stringify([kind, id]))}:record:w1`

/** A device the way an earlier version left it: preferences, one account's state, caches. */
function seeded() {
  const storage = new MemoryStorage()
  const entries: Record<string, string> = {
    'adea:rail-preferences:v1': '{}',
    'adea.appearance.follow-system.v1': 'true',
    'adea:shortcut-overrides:v2': '{}',
    'adea:workspace-sidebar-width': '280',
    'adea:launch-selection:v1': '{"model":"m"}',
    'adea:prompt-templates:v1': '[]',
    'adea:local-profile:v1': '{"name":"A"}',
    'adea.terminal.commandHistory.v1': '["ls"]',
    [`adea.dev-layout.v2:${DEV_SELF}:w:n:project:session`]: '{}',
    [`adea.dev-layout.v2:${DEV_OTHER}:w:n:project:session`]: '{}',
    [`adea.dev-layout.v2:${DEV_OTHER}:w:n:project:session:pending-patch.v1:000000000001-a-b`]: '{}',
    [`adea:dev-chat-draft:v1:${DEV_OTHER}/w/n/session`]: '{}',
    [`adea.dev.worktree-mode.v1.${DEV_OTHER}/w/n`]: 'on',
    'adea.provider-key.w1.openai': 'byok',
    'adea:home-reminders:v1:w1': '[]',
    'adea:plugin-catalog-cache:v2': '{}',
    'adea:plugin-catalog-global:v2': '{}',
    'adea:workspace-events-cursor:w1': '4',
    [workspaceRecord('principal', ALICE)]: '{}',
    [workspaceRecord('principal', BOB)]: '{}',
    [workspaceRecord('device-local', 'home')]: '{}',
  }
  for (const [key, value] of Object.entries(entries)) storage.setItem(key, value)
  return storage
}

const DEVICE = [
  'adea:rail-preferences:v1',
  'adea.appearance.follow-system.v1',
  'adea:shortcut-overrides:v2',
  'adea:workspace-sidebar-width',
  'adea:plugin-catalog-global:v2',
]

afterEach(() => resetAccountStorageForTests())

describe('classifyStorageKey', () => {
  test('sorts keys into device preferences, account state and caches', () => {
    expect(classifyStorageKey('adea:rail-preferences:v1')).toBe('device')
    expect(classifyStorageKey('adea.appearance.tooltip-style.v1')).toBe('device')
    expect(classifyStorageKey('adea:launch-selection:v1')).toBe('account')
    expect(classifyStorageKey(`adea.dev-layout.v1:${ALICE}:w:n:p:s`)).toBe('account')
    expect(classifyStorageKey('adea.subtasks-model-pin.w1')).toBe('account')
    expect(classifyStorageKey('adea:home-focus:v1:2026-12-20')).toBe('account')
    expect(classifyStorageKey('adea:workspace-events-resume:w1')).toBe('cache')
    expect(classifyStorageKey('adea:plugin-catalog-cache:v2')).toBe('cache')
    expect(classifyStorageKey('adea:roam-draft:v1:session:1')).toBe('account')
    expect(classifyStorageKey('something-else')).toBe('device')
  })

  test('a quarantined copy is the kind of the key it came from', () => {
    expect(classifyStorageKey('adea:prompt-templates:v1:quarantine:v1')).toBe('account')
    expect(classifyStorageKey('adea:rail-preferences:quarantine:v1')).toBe('device')
  })

  test('workspace records are the account’s only when a principal owns them', () => {
    expect(classifyStorageKey(workspaceRecord('principal', ALICE))).toBe('account')
    expect(classifyStorageKey(workspaceRecord('device-local', 'home'))).toBe('device')
  })

  test('the owner markers survive a clear', () => {
    expect(classifyStorageKey(ACCOUNT_STORAGE_OWNER_KEY)).toBe('device')
    expect(classifyStorageKey(ACCOUNT_SEALED_OWNER_KEY)).toBe('device')
  })
})

describe('clearAccountStorage', () => {
  test('deletes every account key and cache and keeps device preferences', () => {
    const storage = seeded()
    clearAccountStorage(storage)
    expect([...storage.items.keys()].toSorted()).toEqual(
      [...DEVICE, workspaceRecord('device-local', 'home'), ACCOUNT_STORAGE_OWNER_KEY].toSorted()
    )
    expect(storage.getItem(ACCOUNT_STORAGE_OWNER_KEY)).toBe('')
  })
})

describe('adoptAccountStorage', () => {
  test('migrates unowned state into the first account once, minus other principals’ records', () => {
    const storage = seeded()
    expect(adoptAccountStorage(ALICE, storage)).toBe('adopted')
    expect(storage.getItem(ACCOUNT_STORAGE_OWNER_KEY)).toBe(ALICE)
    expect(storage.getItem('adea:launch-selection:v1')).toBe('{"model":"m"}')
    expect(storage.getItem(workspaceRecord('principal', ALICE))).toBe('{}')
    expect(storage.getItem(workspaceRecord('principal', BOB))).toBeNull()
    expect(adoptAccountStorage(ALICE, storage)).toBe('kept')
    expect(storage.getItem('adea:launch-selection:v1')).toBe('{"model":"m"}')
  })

  test('another account signing in never sees the last account’s state', () => {
    const storage = seeded()
    adoptAccountStorage(ALICE, storage)
    expect(adoptAccountStorage(BOB, storage)).toBe('cleared')
    expect(storage.getItem(ACCOUNT_STORAGE_OWNER_KEY)).toBe(BOB)
    for (const key of storage.items.keys())
      expect(classifyStorageKey(key) === 'account' || classifyStorageKey(key) === 'cache').toBe(
        false
      )
    for (const key of DEVICE) expect(storage.getItem(key)).not.toBeNull()
  })

  test('state written signed out becomes the account’s that signs in', () => {
    const storage = new MemoryStorage()
    clearAccountStorage(storage)
    storage.setItem('adea:prompt-templates:v1', '["local"]')
    expect(adoptAccountStorage(BOB, storage)).toBe('adopted')
    expect(storage.getItem('adea:prompt-templates:v1')).toBe('["local"]')
  })
})

describe('pruneForeignDevScopes', () => {
  test('deletes Dev state kept for another Dev account and keeps this one’s', () => {
    const storage = seeded()
    expect(pruneForeignDevScopes(DEV_SELF, storage)).toBe(4)
    expect(storage.getItem(`adea.dev-layout.v2:${DEV_SELF}:w:n:project:session`)).toBe('{}')
    expect([...storage.items.keys()].filter((key) => key.includes(DEV_OTHER)).length).toBe(0)
    expect(storage.getItem('adea:launch-selection:v1')).not.toBeNull()
  })
})

const signedIn = (principalId: string) =>
  ({ authenticated: true, principalId, signedOutIsFinal: false }) as const
const signedOut = (signedOutIsFinal: boolean) =>
  ({ authenticated: false, principalId: null, signedOutIsFinal }) as const

describe('reconcileAccountStorage', () => {
  test('sign-out in this window deletes the account’s state', () => {
    const storage = seeded()
    reconcileAccountStorage(signedIn(ALICE), { storage })
    reconcileAccountStorage(signedOut(false), { storage })
    expect(storage.getItem('adea:launch-selection:v1')).toBeNull()
    expect(storage.getItem(`adea.dev-layout.v2:${DEV_SELF}:w:n:project:session`)).toBeNull()
    expect(storage.getItem('adea:rail-preferences:v1')).toBe('{}')
    expect(storage.getItem(ACCOUNT_STORAGE_OWNER_KEY)).toBe('')
  })

  test('switching accounts deletes the first account’s state before the second reads', () => {
    const storage = seeded()
    reconcileAccountStorage(signedIn(ALICE), { storage })
    storage.setItem('adea:prompt-templates:v1', '["alice"]')
    reconcileAccountStorage(signedOut(false), { storage })
    reconcileAccountStorage(signedIn(BOB), { storage })
    expect(storage.getItem('adea:prompt-templates:v1')).toBeNull()
    storage.setItem('adea:prompt-templates:v1', '["bob"]')
    reconcileAccountStorage(signedIn(BOB), { storage })
    expect(storage.getItem('adea:prompt-templates:v1')).toBe('["bob"]')
  })

  test('a new window signed in as another account deletes the last account’s state', () => {
    const storage = seeded()
    reconcileAccountStorage(signedIn(ALICE), { storage })
    resetAccountStorageForTests()
    reconcileAccountStorage(signedIn(BOB), { storage })
    expect(storage.getItem('adea:launch-selection:v1')).toBeNull()
    expect(storage.getItem(ACCOUNT_STORAGE_OWNER_KEY)).toBe(BOB)
  })

  test('the desktop’s signed-out start, before a saved sign-in returns, deletes nothing', () => {
    const storage = seeded()
    reconcileAccountStorage(signedIn(ALICE), { storage })
    resetAccountStorageForTests()
    reconcileAccountStorage(signedOut(false), { storage })
    reconcileAccountStorage(signedIn(ALICE), { storage })
    expect(storage.getItem('adea:launch-selection:v1')).toBe('{"model":"m"}')
  })

  test('a web page that opens signed out deletes the account’s state left behind', () => {
    const storage = seeded()
    reconcileAccountStorage(signedIn(ALICE), { storage })
    resetAccountStorageForTests()
    reconcileAccountStorage(signedOut(true), { storage })
    expect(storage.getItem('adea:launch-selection:v1')).toBeNull()
  })

  test('a web page that opens signed out deletes what the last page saved as it closed', () => {
    const storage = seeded()
    reconcileAccountStorage(signedIn(ALICE), { storage })
    signOutAccountStorage({ storage })
    // The page saves the open workspace, drafts among it, once more as it unloads.
    storage.setItem(workspaceRecord('principal', ALICE), '{"drafts":{"c":"private"}}')
    storage.setItem(workspaceRecord('device-local', 'home'), '{}')
    storage.setItem('adea:launch-selection:v1', '{"model":"signed-out"}')
    reconcileAccountStorage(signedOut(true), { storage })
    expect(storage.getItem(workspaceRecord('principal', ALICE))).toBeNull()
    expect(storage.getItem(workspaceRecord('device-local', 'home'))).toBe('{}')
    expect(storage.getItem('adea:launch-selection:v1')).toBe('{"model":"signed-out"}')
  })

  test('a web page that opens signed out on an unowned device keeps its state for later', () => {
    const storage = seeded()
    reconcileAccountStorage(signedOut(true), { storage })
    expect(storage.getItem('adea:launch-selection:v1')).toBe('{"model":"m"}')
    expect(storage.getItem(ACCOUNT_STORAGE_OWNER_KEY)).toBe('')
  })

  test('an unknown identity, or a session with no account yet, changes nothing', () => {
    const storage = seeded()
    reconcileAccountStorage(signedIn(ALICE), { storage })
    reconcileAccountStorage(
      { authenticated: false, principalId: undefined, signedOutIsFinal: true },
      { storage }
    )
    reconcileAccountStorage(
      { authenticated: true, principalId: null, signedOutIsFinal: true },
      { storage }
    )
    expect(storage.getItem('adea:launch-selection:v1')).toBe('{"model":"m"}')
  })

  test('signOutAccountStorage is the explicit sign-out path', () => {
    const storage = seeded()
    reconcileAccountStorage(signedIn(ALICE), { storage })
    signOutAccountStorage({ storage })
    expect(storage.getItem('adea:prompt-templates:v1')).toBeNull()
    reconcileAccountStorage(signedOut(false), { storage })
    expect(storage.getItem('adea:rail-preferences:v1')).toBe('{}')
  })

  test('sealed stores and the uploaded background are kept for the same account and deleted for another', async () => {
    const deleted: string[] = []
    const databases = {
      databases: async () => [
        { name: 'adea-relay-session', version: 1 },
        { name: `adea-device-sync:${ALICE}`, version: 2 },
        { name: 'adea-home', version: 1 },
      ],
      deleteDatabase: (name: string) => {
        deleted.push(name)
        const request = new EventTarget() as IDBOpenDBRequest
        queueMicrotask(() => request.dispatchEvent(new Event('success')))
        return request
      },
    }
    const storage = seeded()
    reconcileAccountStorage(signedIn(ALICE), { storage, databases })
    reconcileAccountStorage(signedOut(false), { storage, databases })
    reconcileAccountStorage(signedIn(ALICE), { storage, databases })
    await accountStorageClaimed()
    expect(deleted).toEqual([])
    reconcileAccountStorage(signedOut(false), { storage, databases })
    reconcileAccountStorage(signedIn(BOB), { storage, databases })
    // What waits for the claim reads nothing of the account before.
    await accountStorageClaimed()
    expect(deleted.toSorted()).toEqual(
      [`adea-device-sync:${ALICE}`, 'adea-home', 'adea-relay-session'].toSorted()
    )
    expect(storage.getItem(ACCOUNT_SEALED_OWNER_KEY)).toBe(BOB)
  })
})

describe('deleteAccountDatabases', () => {
  test('without a database list it deletes the fixed relay stores', async () => {
    const deleted: string[] = []
    await deleteAccountDatabases({
      deleteDatabase: (name: string) => {
        deleted.push(name)
        const request = new EventTarget() as IDBOpenDBRequest
        queueMicrotask(() => request.dispatchEvent(new Event('error')))
        return request
      },
    })
    expect(deleted).toEqual(['adea-relay-session', 'adea-relay-queued', 'adea-home'])
    expect(isAccountDatabase('adea-other')).toBe(false)
  })
})

function sourceFiles(directory: string): string[] {
  let entries: string[]
  try {
    entries = readdirSync(directory)
  } catch {
    return []
  }
  return entries.flatMap((name) => {
    const path = join(directory, name)
    if (statSync(path).isDirectory()) return sourceFiles(path)
    return /\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name) ? [path] : []
  })
}

/** The device preferences the clients keep: listed so a new key is a choice, not an accident. */
const DEVICE_KEYS: ReadonlySet<string> = new Set([
  ACCOUNT_STORAGE_OWNER_KEY,
  ACCOUNT_SEALED_OWNER_KEY,
  'adea.dev-sessions.layout.v1',
  'adea.dev-sidebar.files.v1',
  'adea.dev-sidebar.files.v2',
  'adea.dev-sidebar.split.v3',
  'adea.dev-tabs.enabled.v1',
  'adea.dev.history.scope.v1',
  'adea.dev.sessionSleep.v1',
  'adea.dev.terminal.toolbar.v1',
  'adea.guest-link.v1',
  'adea.octy-welcome',
  'adea:pane-focus-mode:v1',
  'adea.remote.dev.alerts',
  'adea.renderer-storage-carried-over',
  'adea.task-review.v1',
  'adea.usage.preferences.v1',
  'adea:agent-tasks-open:v1',
  'adea:agent-tasks-width',
  'adea:agent-threads-open:v1',
  'adea:agent-threads-width',
  'adea:chat-view:v1',
  'adea:composer-send-key:v1',
  'adea:cost-latency-preference:v1',
  'adea:device-local-workspace:v1',
  'adea:dictation-auto-send:v1',
  'adea:files-editor:v1',
  'adea:files-view:v1',
  'adea:gitbutler:using-toast-shown',
  'adea:harness-order:v1',
  'adea:home-settings:v1',
  // Tells Home in another window to read the background again; it holds no content.
  'adea:home-upload-changed:v1',
  'adea:pending-workspace-invitation',
  'adea:plugin-catalog-global:v2',
  'adea:rail-new-apps:v1',
  'adea:rail-preferences:quarantine:v1',
  'adea:rail-preferences:v1',
  'adea:roam-preferences:v1',
  'adea:scene-profile',
  // Whose the device's shortcut changes are: kept with them, so they are never sent as another's.
  'adea:shortcut-sync:v1',
  'adea:terminal-session-tips:v1',
  'adea:thread-title:v1',
  // The buttons a person shows in this window's top bar, and the event that tells its other parts.
  'adea:top-bar-preferences',
  'adea:top-bar-preferences:v1',
  'adea:voice-legacy-dictation-migrated:v1',
  'adea:workspace-history-maximum:v1',
  'adea:workspace-preferences:v1',
  'adea:workspace-sidebar-width',
])

const DEVICE_PREFIXES: readonly string[] = [
  // The device-local Home's records; a principal's are account state.
  'adea:conventional-workspace:v3',
  'adea.appearance.',
  'adea.guest-binding.v1.',
  'adea:audio:',
  'adea:shortcut-overrides:',
]

// Every `adea…` key a client source file writes to browser storage is in the inventory, so a new
// key has to be classified (device, account or cache) before it ships.
test('a tab learns that its account signed out or was replaced in another tab', () => {
  const target = new EventTarget() as unknown as Window
  let shown: string | undefined = ALICE
  let left = 0
  const stop = watchAccountLeavesElsewhere(
    () => shown,
    () => (left += 1),
    target
  )
  const write = (key: string, newValue: string) =>
    target.dispatchEvent(Object.assign(new Event('storage'), { key, newValue }))
  write(ACCOUNT_STORAGE_OWNER_KEY, ALICE)
  write('adea:prompt-templates:v1', '[]')
  expect(left).toBe(0)
  write(ACCOUNT_STORAGE_OWNER_KEY, '')
  write(ACCOUNT_STORAGE_OWNER_KEY, BOB)
  expect(left).toBe(2)
  shown = undefined
  write(ACCOUNT_STORAGE_OWNER_KEY, ALICE)
  stop()
  shown = ALICE
  write(ACCOUNT_STORAGE_OWNER_KEY, '')
  expect(left).toBe(2)
})

describe('the storage key inventory', () => {
  const root = join(import.meta.dir, '../../../..')
  const sourceRoots = [
    'apps/web/src',
    ...readdirSync(join(root, 'packages')).map((name) => `packages/${name}/src`),
  ]
  /** Literals in storage files that name something else: events, symbols, protocol tags. */
  const NOT_STORAGE_KEYS = new Set([
    // Window events.
    'adea:dev-session-layout',
    'adea:tooltip-style',
    // An app frame's protocol tag, and the key a frame's storage has in the app's own store.
    'adea.app-frame',
    'adea.local-storage',
    // The start of the saved plugin catalogs' keys, which are listed as a cache.
    'adea:plugin-catalog-',
  ])
  const SERVER_ONLY = /\/(server|db)\//

  test('classifies every key the clients store', () => {
    const unclassified: string[] = []
    for (const sourceRoot of sourceRoots) {
      for (const file of sourceFiles(join(root, sourceRoot))) {
        const path = relative(root, file)
        if (SERVER_ONLY.test(`/${path}`)) continue
        const text = readFileSync(file, 'utf8')
        if (
          !/localStorage|sessionStorage|browserStorage\(|createDevicePreference|readPersisted|Pick<Storage/.test(
            text
          )
        )
          continue
        for (const match of text.matchAll(/(?<!Symbol\.for\()['`](adea[:.][A-Za-z0-9:._-]+)/g)) {
          const key = match[1]!
          if (NOT_STORAGE_KEYS.has(key)) continue
          const listed =
            classifyStorageKey(key) !== 'device' ||
            DEVICE_KEYS.has(key) ||
            DEVICE_PREFIXES.some((prefix) => key.startsWith(prefix))
          if (!listed) unclassified.push(`${path}: ${key}`)
        }
      }
    }
    expect(unclassified).toEqual([])
  })
})

describe('what this device keeps for projects that follow a sign-in', () => {
  const HOME = '00000000-0000-4000-8000-0000000000a1'
  const ACCOUNT = '00000000-0000-4000-8000-0000000000a2'
  const [PROJECT, THEIRS, SESSION] = ['project-1', 'project-2', 'session-1']
  const layout = (workspace: string, project: string) =>
    `adea.dev-layout.v2:${DEV_SELF}:${workspace}:node:${project}:${SESSION}`
  const move = (ids: Record<string, string> = {}) => ({
    from: { workspaceId: HOME },
    to: { workspaceId: ACCOUNT },
    ids,
  })

  test('goes to the account, under the ids the projects have there', () => {
    const storage = new MemoryStorage()
    storage.setItem(layout(HOME, PROJECT), JSON.stringify({ projectId: PROJECT }))
    storage.setItem(`adea:dev-chat-draft:v1:${DEV_SELF}/${HOME}/node/${SESSION}`, 'draft')
    storage.setItem(
      'adea.dev.last-selection.v1',
      JSON.stringify({ [HOME]: { projectId: PROJECT } })
    )
    storage.setItem('theme', HOME)
    moveDevScopeStorage(move({ [PROJECT]: THEIRS }), storage)
    expect(Object.fromEntries(storage.items)).toEqual({
      [layout(ACCOUNT, THEIRS)]: JSON.stringify({ projectId: THEIRS }),
      [`adea:dev-chat-draft:v1:${DEV_SELF}/${ACCOUNT}/node/${SESSION}`]: 'draft',
      'adea.dev.last-selection.v1': JSON.stringify({ [ACCOUNT]: { projectId: THEIRS } }),
      theme: HOME,
    })
  })

  test('never replaces what the account keeps for the same session', () => {
    const storage = new MemoryStorage()
    storage.setItem(layout(HOME, PROJECT), 'signed out')
    storage.setItem(layout(ACCOUNT, PROJECT), 'account')
    storage.setItem('adea.dev.last-selection.v1', 'not json')
    moveDevScopeStorage(move(), storage)
    expect(storage.getItem(layout(ACCOUNT, PROJECT))).toBe('account')
    expect(storage.getItem(layout(HOME, PROJECT))).toBeNull()
  })
})
