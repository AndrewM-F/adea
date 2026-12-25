// Sync turned off, or off and on again, while a round is still sending: the rest of the folder
// stays here, and the engine that starts next never sends the same files a second time.
import { afterEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createMemorySyncIndex } from '../../../packages/api-client/src/device-sync-store'
import { syncWorld } from '../../../packages/api-client/tests/unit/support/device-sync-server'
import { createPiSyncEngine } from '../shell/src/pi-device/sync/engine'
import { SYNC_FOLDER_MARK } from '../shell/src/pi-device/sync/folder'

const directories: string[] = []
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

const NAMES = ['a.md', 'b.md', 'c.md', 'd.md']

/** A folder with four files, whose first upload is held at the server until `release`. */
async function sending() {
  const w = await syncWorld()
  const directory = mkdtempSync(join(tmpdir(), 'pi-sync-restart-'))
  directories.push(directory)
  const root = join(directory, 'folder')
  mkdirSync(root)
  for (const name of NAMES) writeFileSync(join(root, name), name)
  const held = Promise.withResolvers<void>()
  const reached = Promise.withResolvers<void>()
  // The next log read is answered from before the held write, and only once `lateLog` settles.
  let lateLog: Promise<unknown> | undefined
  const logRead = Promise.withResolvers<void>()
  const serve = w.server.fetch
  w.server.fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
    if (String(input).endsWith('/append')) {
      reached.resolve()
      await held.promise
    }
    const answer = await serve(input, init)
    if (lateLog && String(input).endsWith('/log')) {
      const until = lateLog
      lateLog = undefined
      logRead.resolve()
      await until
    }
    return answer
  }) as typeof fetch
  const { outbox } = createMemorySyncIndex()
  const engine = () =>
    createPiSyncEngine({
      root,
      statePath: join(directory, 'state.json'),
      keyId: w.keys.laptop.keyId,
      now: w.now,
      watch: false,
      reconcile: false,
      log: () => undefined,
      client: () => w.client(w.keys.laptop, outbox),
    })
  const first = engine()
  const round = first.syncOnce()
  await reached.promise
  /** Lets the held write land, after a read of the log from before it if one is under way. */
  const releaseLate = async () => {
    lateLog = round
    const turns = async () => {
      for (let turn = 0; turn < 200; turn += 1)
        await new Promise<void>((resolve) => setImmediate(resolve))
    }
    await Promise.race([logRead.promise, turns()])
    held.resolve()
    await round
    lateLog = undefined
  }
  return { w, root, engine, first, round, release: held.resolve, releaseLate }
}

test('turning sync off sends nothing after the write already on its way', async () => {
  const { w, first, round, release } = await sending()
  first.stop()
  release()
  await round
  expect(w.server.log).toHaveLength(1)
})

test('off and on again while a round runs sends every file once', async () => {
  const { w, root, engine, first, releaseLate } = await sending()
  first.stop()
  const second = engine()
  const next = second.syncOnce()
  await releaseLate()
  expect(await next).toEqual({ status: 'synced' })
  expect(await second.syncOnce()).toEqual({ status: 'synced' })
  expect(readdirSync(root).toSorted()).toEqual([SYNC_FOLDER_MARK, ...NAMES])
  expect(w.server.log).toHaveLength(NAMES.length)
})
