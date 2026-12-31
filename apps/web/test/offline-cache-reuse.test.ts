// Offline cache connections are reused for reads without changing what is kept, how it is sealed,
// or how a deleted database, a failed connection and a stale write are handled.
import { expect, test } from 'bun:test'
import { IDBFactory } from 'fake-indexeddb'

import { openDatabase } from '../src/lib/offline/database'
import { OFFLINE_DATABASE, OFFLINE_STORES } from '../src/lib/offline/names'
import { createOfflineStore } from '../src/lib/offline/store'

const workspace = '/api/v1/workspaces/ws-1/channels'

function instrument(factory: IDBFactory) {
  const counts = { opens: 0, closes: 0, transactions: 0 }
  const wrapped = {
    open(name: string, version?: number) {
      counts.opens += 1
      const request = factory.open(name, version)
      request.addEventListener('success', () => {
        const database = request.result
        const transaction = database.transaction.bind(database)
        database.transaction = ((...args: Parameters<IDBDatabase['transaction']>) => {
          counts.transactions += 1
          return transaction(...args)
        }) as IDBDatabase['transaction']
        const close = database.close.bind(database)
        database.close = () => {
          counts.closes += 1
          close()
        }
      })
      return request
    },
    deleteDatabase(name: string) {
      return factory.deleteDatabase(name)
    },
    cmp(left: unknown, right: unknown) {
      return factory.cmp(left as never, right as never)
    },
    databases() {
      return factory.databases()
    },
  } as unknown as IDBFactory
  return { factory: wrapped, counts }
}

test('reuses one connection for reads while writes open fresh, and reopens after destroy', async () => {
  const clock = { now: 1_800_000_000_000 }
  const { factory, counts } = instrument(new IDBFactory())
  const database = openDatabase(OFFLINE_DATABASE, OFFLINE_STORES, factory)
  const store = createOfflineStore({ database, now: () => clock.now })
  await store.confirm('person-a')
  const settled = { ...counts }

  const paths = [0, 1, 2].map((page) => `${workspace}?page=${page}`)
  for (const [index, path] of paths.entries()) {
    clock.now += 1
    await store.saveAnswer(path, JSON.stringify({ page: index }))
  }
  // Each save opens and closes its own readwrite connection; its reads share the kept connection.
  expect(counts.opens - settled.opens).toBe(paths.length)
  expect(counts.closes - settled.closes).toBe(paths.length)
  // opened() reads vault and lock together, answers() reads the index, then one write transaction.
  expect(counts.transactions - settled.transactions).toBe(paths.length * 3)

  const beforeReads = { ...counts }
  for (const [index, path] of paths.entries())
    expect(await store.readAnswer(path)).toEqual({
      body: JSON.stringify({ page: index }),
      savedAt: 1_800_000_000_001 + index,
    })
  expect(counts.opens - beforeReads.opens).toBe(0)
  expect(counts.closes - beforeReads.closes).toBe(0)
  // opened() reads vault and lock together, then one readonly transaction reads the answer.
  expect(counts.transactions - beforeReads.transactions).toBe(paths.length * 2)

  const beforeDestroy = { ...counts }
  await database.destroy()
  expect(counts.closes).toBe(beforeDestroy.closes + 1)
  const opensBeforeReopen = counts.opens
  expect(await database.get('drafts', 'anything')).toBeUndefined()
  expect(counts.opens).toBe(opensBeforeReopen + 1)
})

test('lets go of the connection when another tab deletes the database', async () => {
  const clock = { now: 1_800_000_000_000 }
  const raw = new IDBFactory()
  const { factory, counts } = instrument(raw)
  const database = openDatabase(OFFLINE_DATABASE, OFFLINE_STORES, factory)
  const store = createOfflineStore({ database, now: () => clock.now })
  await store.confirm('person-a')
  await store.saveDraft('conv-1', 'kept')
  expect(await store.readDraft('conv-1')).toBe('kept')
  const beforeDelete = { ...counts }

  const deletion = new Promise<void>((resolve, reject) => {
    const request = raw.deleteDatabase(OFFLINE_DATABASE)
    request.addEventListener('success', () => resolve())
    request.addEventListener('error', () => reject(request.error))
  })
  await deletion
  expect(counts.closes).toBeGreaterThan(beforeDelete.closes)

  // The cached handle was closed and forgotten: the next read opens a fresh empty database.
  const opensBeforeReopen = counts.opens
  expect(await store.readDraft('conv-1')).toBeUndefined()
  expect(counts.opens).toBe(opensBeforeReopen + 1)
})

test('clears a failed open, and recovers once from a connection closed behind it', async () => {
  const raw = new IDBFactory()
  let opens = 0
  const failing = {
    open(name: string, version?: number) {
      opens += 1
      if (opens === 1) {
        const request = new EventTarget() as unknown as IDBOpenDBRequest
        Object.defineProperty(request, 'error', {
          value: new DOMException('denied', 'UnknownError'),
        })
        queueMicrotask(() => request.dispatchEvent(new Event('error')))
        return request
      }
      return raw.open(name, version)
    },
    deleteDatabase: (name: string) => raw.deleteDatabase(name),
    cmp: (left: unknown, right: unknown) => raw.cmp(left as never, right as never),
    databases: () => raw.databases(),
  } as unknown as IDBFactory
  const database = openDatabase(OFFLINE_DATABASE, OFFLINE_STORES, failing)
  await expect(database.get('meta', 'vault')).rejects.toThrow('denied')
  expect(await database.get('meta', 'vault')).toBeUndefined()
  expect(opens).toBe(2)

  const healthy = new IDBFactory()
  let closedOnce = false
  let healthyOpens = 0
  const closingOnce = {
    open(name: string, version?: number) {
      healthyOpens += 1
      const request = healthy.open(name, version)
      request.addEventListener('success', () => {
        if (closedOnce) return
        closedOnce = true
        request.result.close()
      })
      return request
    },
    deleteDatabase: (name: string) => healthy.deleteDatabase(name),
    cmp: (left: unknown, right: unknown) => healthy.cmp(left as never, right as never),
    databases: () => healthy.databases(),
  } as unknown as IDBFactory
  const recovering = openDatabase(OFFLINE_DATABASE, OFFLINE_STORES, closingOnce)
  expect(await recovering.get('meta', 'vault')).toBeUndefined()
  expect(healthyOpens).toBe(2)
})

test('keeps the same storage keys, sealed shape and AAD', async () => {
  const clock = { now: 1_800_000_000_000 }
  const database = openDatabase(OFFLINE_DATABASE, OFFLINE_STORES, new IDBFactory())
  const store = createOfflineStore({ database, now: () => clock.now })
  await store.confirm('person-a')
  const body = '{"items":["Secret plan"]}'
  await store.saveAnswer(workspace, body)

  expect(await database.keys('responses')).toEqual([workspace])
  expect((await database.keys('meta')).toSorted()).toEqual(['answers', 'locked', 'vault'])
  const sealed = await database.get<{ iv: Uint8Array<ArrayBuffer>; data: ArrayBuffer }>(
    'responses',
    workspace
  )
  expect(Object.keys(sealed!).toSorted()).toEqual(['data', 'iv'])
  expect(sealed!.iv).toHaveLength(12)
  expect(new TextDecoder().decode(sealed!.data)).not.toContain('Secret')
  const vault = await database.get<{ owner: string; key: CryptoKey }>('meta', 'vault')
  expect(vault!.owner).toBe('person-a')
  expect(vault!.key.extractable).toBe(false)

  const encoder = new TextEncoder()
  const plain = await crypto.subtle.decrypt(
    {
      name: 'AES-GCM',
      additionalData: encoder.encode(JSON.stringify(['person-a', 'responses', workspace])),
      iv: sealed!.iv,
    },
    vault!.key,
    sealed!.data
  )
  expect(JSON.parse(new TextDecoder().decode(plain))).toEqual({ body, savedAt: clock.now })
  await expect(
    crypto.subtle.decrypt(
      {
        name: 'AES-GCM',
        additionalData: encoder.encode(JSON.stringify(['person-b', 'responses', workspace])),
        iv: sealed!.iv,
      },
      vault!.key,
      sealed!.data
    )
  ).rejects.toThrow()
  expect(await store.readAnswer(workspace)).toEqual({ body, savedAt: clock.now })
})

test('an unchanged answer still skips rewriting within the rewrite window', async () => {
  const clock = { now: 1_800_000_000_000 }
  const { factory, counts } = instrument(new IDBFactory())
  const database = openDatabase(OFFLINE_DATABASE, OFFLINE_STORES, factory)
  const store = createOfflineStore({ database, now: () => clock.now })
  await store.confirm('person-a')
  await store.saveAnswer(workspace, '["same"]')
  const afterFirst = { ...counts }

  clock.now += 1_000
  await store.saveAnswer(workspace, '["same"]')
  // opened() and the index read only: no write transaction and no new savedAt.
  expect(counts.transactions - afterFirst.transactions).toBe(2)
  expect(await store.readAnswer(workspace)).toEqual({
    body: '["same"]',
    savedAt: 1_800_000_000_000,
  })
})

test('fails closed instead of replaying a readwrite transaction on a closed connection', async () => {
  const raw = new IDBFactory()
  let opens = 0
  let attempts = 0
  let closed = false
  const factory = {
    open(name: string, version?: number) {
      opens += 1
      const request = raw.open(name, version)
      request.addEventListener('success', () => {
        const database = request.result
        const transaction = database.transaction.bind(database)
        database.transaction = ((...args: Parameters<IDBDatabase['transaction']>) => {
          if (args[1] === 'readwrite') {
            attempts += 1
            if (!closed) {
              closed = true
              database.close()
            }
          }
          return transaction(...args)
        }) as IDBDatabase['transaction']
      })
      return request
    },
    deleteDatabase: (name: string) => raw.deleteDatabase(name),
    cmp: (left: unknown, right: unknown) => raw.cmp(left as never, right as never),
    databases: () => raw.databases(),
  } as unknown as IDBFactory
  const database = openDatabase(OFFLINE_DATABASE, OFFLINE_STORES, factory)

  await expect(database.put('meta', 'x', 1)).rejects.toThrow()
  expect(attempts).toBe(1)
  expect(opens).toBe(1)
  expect(await database.get('meta', 'x')).toBeUndefined()
})

test('a pending old vault write cannot replace the next account’s database', async () => {
  const factory = new IDBFactory()
  let clock = 1_800_000_000_000
  const real = openDatabase(OFFLINE_DATABASE, OFFLINE_STORES, factory)
  const paused = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  let armed = false
  const oldDatabase = {
    ...real,
    write: async (
      changes: Parameters<typeof real.write>[0],
      generation?: Parameters<typeof real.write>[1]
    ) => {
      if (
        armed &&
        changes.some(
          (change) => change.store === 'meta' && 'key' in change && change.key === 'vault'
        )
      ) {
        armed = false
        paused.resolve()
        await release.promise
      }
      return real.write(changes, generation)
    },
  }
  const oldTab = createOfflineStore({ database: oldDatabase, now: () => (clock += 1) })
  await oldTab.confirm('person-a')
  armed = true
  const pending = oldTab.confirm('person-a')
  await paused.promise

  // Another tab signs out and person-b signs in while the old tab's write is pending.
  await real.destroy()
  const newTab = createOfflineStore({
    database: openDatabase(OFFLINE_DATABASE, OFFLINE_STORES, factory),
    now: () => (clock += 1),
  })
  await newTab.confirm('person-b')
  await newTab.saveDraft('conv-1', 'for-b')
  release.resolve()

  await expect(pending).rejects.toThrow('replaced')
  expect((await real.get<{ owner: string }>('meta', 'vault'))?.owner).toBe('person-b')
  expect(await newTab.readDraft('conv-1')).toBe('for-b')
  await oldTab.saveDraft('conv-1', 'stale-a')
  expect(await newTab.readDraft('conv-1')).toBe('for-b')
})

test('a pending sealed write and old read cleanup cannot mutate the replacement', async () => {
  const factory = new IDBFactory()
  let clock = 1_800_000_000_000
  const real = openDatabase(OFFLINE_DATABASE, OFFLINE_STORES, factory)
  const writePaused = Promise.withResolvers<void>()
  const writeRelease = Promise.withResolvers<void>()
  const readPaused = Promise.withResolvers<void>()
  const readRelease = Promise.withResolvers<void>()
  let pauseWrite = false
  let pauseRead = false
  const oldDatabase = {
    ...real,
    get: async <T>(store: string, key: string) => {
      if (pauseRead && store === 'drafts' && key === 'conv-1') {
        pauseRead = false
        readPaused.resolve()
        await readRelease.promise
      }
      return real.get<T>(store, key)
    },
    put: async (
      store: string,
      key: string,
      value: unknown,
      generation?: Parameters<typeof real.put>[3]
    ) => {
      if (pauseWrite && store === 'drafts' && key === 'conv-2') {
        pauseWrite = false
        writePaused.resolve()
        await writeRelease.promise
      }
      return real.put(store, key, value, generation)
    },
  }
  const oldTab = createOfflineStore({ database: oldDatabase, now: () => (clock += 1) })
  await oldTab.confirm('person-a')
  await oldTab.saveDraft('conv-1', 'for-a')
  pauseRead = true
  const pendingRead = oldTab.readDraft('conv-1')
  await readPaused.promise
  pauseWrite = true
  const pendingWrite = oldTab.saveDraft('conv-2', 'stale-a')
  await writePaused.promise

  // Another tab signs out and person-b signs in while both old operations are in flight.
  await real.destroy()
  const newTab = createOfflineStore({
    database: openDatabase(OFFLINE_DATABASE, OFFLINE_STORES, factory),
    now: () => (clock += 1),
  })
  await newTab.confirm('person-b')
  await newTab.saveDraft('conv-1', 'for-b')
  await newTab.saveDraft('conv-2', 'for-b')

  readRelease.resolve()
  expect(await pendingRead).toBeUndefined()
  expect(await newTab.readDraft('conv-1')).toBe('for-b')
  writeRelease.resolve()
  await expect(pendingWrite).rejects.toThrow('replaced')
  expect(await newTab.readDraft('conv-2')).toBe('for-b')
})

test('destroy rejects when another connection blocks deletion instead of claiming success', async () => {
  const factory = new IDBFactory()
  const database = openDatabase(OFFLINE_DATABASE, OFFLINE_STORES, factory)
  await database.put('meta', 'vault', { owner: 'person-a' })
  const frozen = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = factory.open(OFFLINE_DATABASE, 1)
    request.addEventListener('success', () => resolve(request.result))
    request.addEventListener('error', () => reject(request.error))
  })

  await expect(database.destroy()).rejects.toThrow('blocked')
  expect((await factory.databases()).some(({ name }) => name === OFFLINE_DATABASE)).toBe(true)
  frozen.close()
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (!(await factory.databases()).some(({ name }) => name === OFFLINE_DATABASE)) break
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  expect((await factory.databases()).some(({ name }) => name === OFFLINE_DATABASE)).toBe(false)
})

test('destroy for an old generation does not delete a replacement database', async () => {
  const factory = new IDBFactory()
  let clock = 1_800_000_000_000
  const oldDatabase = openDatabase(OFFLINE_DATABASE, OFFLINE_STORES, factory)
  const oldTab = createOfflineStore({ database: oldDatabase, now: () => (clock += 1) })
  await oldTab.confirm('person-a')
  const generation = oldDatabase.generation()

  await new Promise<void>((resolve, reject) => {
    const request = factory.deleteDatabase(OFFLINE_DATABASE)
    request.addEventListener('success', () => resolve())
    request.addEventListener('error', () => reject(request.error))
  })
  const newTab = createOfflineStore({
    database: openDatabase(OFFLINE_DATABASE, OFFLINE_STORES, factory),
    now: () => (clock += 1),
  })
  await newTab.confirm('person-b')

  await expect(oldDatabase.destroy(generation)).rejects.toThrow('replaced')
  expect(await newTab.readDraft('conv-1')).toBeUndefined()
  expect((await oldDatabase.get<{ owner: string }>('meta', 'vault'))?.owner).toBe('person-b')
})

/** Runs `use` with a page whose visibility the test sets, as switching tabs or apps does. */
async function withPage(use: (hide: () => void, show: () => void) => Promise<void>) {
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'document')
  const page = Object.assign(new EventTarget(), { visibilityState: 'visible' })
  Object.defineProperty(globalThis, 'document', { configurable: true, value: page })
  const set = (state: string) => {
    page.visibilityState = state
    page.dispatchEvent(new Event('visibilitychange'))
  }
  try {
    await use(
      () => set('hidden'),
      () => set('visible')
    )
  } finally {
    if (saved) Object.defineProperty(globalThis, 'document', saved)
    else Reflect.deleteProperty(globalThis, 'document')
  }
}

/** Lets work that was just asked for take its turn and begin its first read. */
const begun = async () => {
  for (let turn = 0; turn < 8; turn += 1) await Promise.resolve()
}

const unsentMessage = (id: string) =>
  ({
    workspaceId: 'ws-1',
    channelId: 'channel-1',
    machineId: null,
    queuedAt: 1_800_000_000_000,
    submission: { idempotencyKey: id, bodyText: 'typed offline' },
  }) as unknown as Parameters<ReturnType<typeof createOfflineStore>['queue']>[0]

test('hiding the page loses no draft or unsent message being kept, and leaves nothing after sign-out', async () => {
  await withPage(async (hide, show) => {
    const factory = new IDBFactory()
    const store = createOfflineStore({
      database: openDatabase(OFFLINE_DATABASE, OFFLINE_STORES, factory),
    })
    await store.confirm('person-a')

    // Someone types and switches to another app before the write is done.
    const draft = store.saveDraft('channel-1', 'half a thought')
    await begun()
    hide()
    await draft
    show()
    expect(await store.readDraft('channel-1')).toBe('half a thought')

    const queued = store.queue(unsentMessage('m-1'))
    await begun()
    hide()
    expect(await queued).toBe(true)
    show()
    expect((await store.unsent()).length).toBe(1)

    const sent = store.dequeue('m-1')
    await begun()
    hide()
    await sent
    show()
    expect(await store.unsent()).toEqual([])

    // Signing out while the page goes to the background still empties the store.
    const signedOut = store.purge()
    await begun()
    hide()
    await signedOut
    show()
    expect(await factory.databases()).toEqual([])
  })
})

test('a read that began before the page was hidden is answered, and keeps no connection', async () => {
  await withPage(async (hide, show) => {
    const { factory, counts } = instrument(new IDBFactory())
    const writer = createOfflineStore({
      database: openDatabase(OFFLINE_DATABASE, OFFLINE_STORES, factory),
    })
    await writer.confirm('person-a')
    await writer.saveDraft('channel-1', 'kept before')
    hide()
    expect(counts.opens).toBe(counts.closes)
    show()

    // Its connection is still opening when the page is hidden.
    const reading = writer.readDraft('channel-1')
    hide()
    expect(await reading).toBe('kept before')
    // A frozen page cannot answer another tab's deletion, so nothing stays open.
    expect(counts.opens).toBe(counts.closes)
  })
})

test('a write never brings back a database another tab deleted while this page was hidden', async () => {
  await withPage(async (hide) => {
    const factory = new IDBFactory()
    const database = openDatabase(OFFLINE_DATABASE, OFFLINE_STORES, factory)
    await createOfflineStore({ database }).confirm('person-a')
    const generation = database.generation()
    hide()
    await new Promise<void>((resolve, reject) => {
      const request = factory.deleteDatabase(OFFLINE_DATABASE)
      request.addEventListener('success', () => resolve())
      request.addEventListener('error', () => reject(request.error))
    })
    await expect(database.put('drafts', 'channel-1', 'private', generation)).rejects.toThrow(
      'replaced'
    )
    expect(await database.keys('drafts')).toEqual([])
  })
})
