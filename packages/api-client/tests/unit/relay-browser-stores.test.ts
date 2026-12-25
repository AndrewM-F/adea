import { IDBFactory, IDBObjectStore } from 'fake-indexeddb'
import { afterEach, expect, spyOn, test } from 'bun:test'

import { indexedDbRelayQueuedStore, type RelayQueuedRecord } from '../../src/relay-device-fetch'
import { createRelaySession, indexedDbRelaySessionStore } from '../../src/relay-session'

const restores: (() => void)[] = []
afterEach(() => {
  for (const restore of restores.splice(0)) restore()
})

/** A disk that fills as a write commits: the request succeeds, then its transaction aborts. */
function fullDisk() {
  const put = IDBObjectStore.prototype.put
  const add = IDBObjectStore.prototype.add
  const failing = (write: typeof put) =>
    function (this: IDBObjectStore, ...args: Parameters<typeof put>) {
      const request = write.apply(this, args)
      request.addEventListener('success', () => this.transaction.abort())
      return request
    }
  for (const spy of [
    spyOn(IDBObjectStore.prototype, 'put').mockImplementation(failing(put)),
    spyOn(IDBObjectStore.prototype, 'add').mockImplementation(failing(add)),
  ])
    restores.push(() => spy.mockRestore())
}

test('a queued command the disk did not keep is not reported as kept', async () => {
  const store = indexedDbRelayQueuedStore('ws', new IDBFactory())
  const record = { commandId: 'cmd_1' } as unknown as RelayQueuedRecord
  fullDisk()
  let failed = false
  await store.put('tag', record).catch(() => (failed = true))
  expect(failed).toBe(true)
  expect(await store.get('tag')).toBeUndefined()
  restores.splice(0).forEach((restore) => restore())
  await store.put('tag', record)
  expect(await store.get('tag')).toEqual(record)
})

const session = (factory: IDBFactory) =>
  createRelaySession({
    request: async () => ({}) as never,
    workspaceId: 'ws',
    store: indexedDbRelaySessionStore('ws', factory),
  })

test('a browser key the disk did not keep is not shown as this browser’s', async () => {
  const factory = new IDBFactory()
  fullDisk()
  let failed = false
  await session(factory)
    .identity()
    .catch(() => (failed = true))
  expect(failed).toBe(true)
})

test('two tabs opened together end with one key, the one both show', async () => {
  for (let round = 0; round < 10; round++) {
    const factory = new IDBFactory()
    const keys = await Promise.all([session(factory).identity(), session(factory).identity()])
    expect(keys[0]).toEqual(keys[1])
    expect(await session(factory).identity()).toEqual(keys[0])
  }
})
