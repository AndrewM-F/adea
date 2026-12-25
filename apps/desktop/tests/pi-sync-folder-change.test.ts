// The synced folder can change between two runs of the app: another one is chosen in settings, it
// was moved, or it is gone. The state still names the files of the old one, and none of them being
// here must never read as the person deleting them on every machine.
import { afterEach, describe, expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'

import type { RelaySigningKeyPair } from '@adea-ai/runtime-gateway-protocol/device-relay'

import { folderSyncPath } from '../../../packages/types/src/folder-sync'
import { createMemorySyncIndex } from '../../../packages/api-client/src/device-sync-store'
import { syncWorld } from '../../../packages/api-client/tests/unit/support/device-sync-server'
import { createPiSyncEngine } from '../shell/src/pi-device/sync/engine'
import { SYNC_FOLDER_MARK } from '../shell/src/pi-device/sync/folder'

const directories: string[] = []
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

async function machines() {
  const w = await syncWorld()
  const serve = w.server.fetch
  let pending: { action: string; act: () => void } | undefined
  w.server.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const answer = await serve(input, init)
    if (pending && String(input).endsWith(`/${pending.action}`)) {
      const { act } = pending
      pending = undefined
      act()
    }
    return answer
  }) as typeof fetch
  const directory = mkdtempSync(join(tmpdir(), 'pi-sync-folder-'))
  directories.push(directory)
  const machine = (name: string, key: RelaySigningKeyPair) => {
    const { outbox } = createMemorySyncIndex()
    /** One run of the app with `folder` as the synced folder; the state and the queue outlive it. */
    const engineAt = (folder: string) =>
      createPiSyncEngine({
        root: join(directory, folder),
        statePath: join(directory, `${name}.json`),
        keyId: key.keyId,
        now: w.now,
        watch: false,
        reconcile: false,
        log: () => undefined,
        client: () => w.client(key, outbox),
      })
    const run = (folder: string) => {
      const engine = engineAt(folder)
      return async () => expect(await engine.syncOnce()).toEqual({ status: 'synced' })
    }
    /** A run that quits after it prepared its folder and before its first round. */
    const runBriefly = async (folder: string) => void (await engineAt(folder).usage())
    return { engineAt, run, runBriefly }
  }
  const at = (path: string) => join(directory, path)
  return {
    /** Runs `act` once, when the next `action` was served and before its answer is used. */
    onceServed(action: string, act: () => void) {
      pending = { action, act }
    },
    here: machine('here', w.keys.laptop),
    there: machine('there', w.keys.primary),
    at,
    write(path: string, text: string) {
      mkdirSync(dirname(at(path)), { recursive: true })
      writeFileSync(at(path), text)
    },
    /** Every file under `folder` and its text. */
    files: (folder: string) =>
      Object.fromEntries(
        readdirSync(at(folder), { recursive: true, withFileTypes: true })
          .filter((entry) => entry.isFile() && basename(entry.parentPath) !== SYNC_FOLDER_MARK)
          .map((entry) => join(entry.parentPath, entry.name))
          .toSorted()
          .map((path) => [path.slice(at(folder).length + 1), readFileSync(path, 'utf8')])
      ),
  }
}

/** Two machines with the same two files. */
async function synced() {
  const m = await machines()
  m.write('here/notes.md', 'notes')
  m.write('here/plans/next.md', 'next')
  const [here, there] = [m.here.run('here'), m.there.run('there')]
  await here()
  await there()
  expect(m.files('there')).toEqual(both)
  return { ...m, syncThere: there }
}
const both = { 'notes.md': 'notes', 'plans/next.md': 'next' }

describe('a synced folder that changed between runs', () => {
  test('an empty folder chosen instead is filled, and nothing is deleted anywhere', async () => {
    const m = await synced()
    mkdirSync(m.at('other'))
    await m.here.run('other')()
    await m.syncThere()
    expect(m.files('there')).toEqual(both)
    expect(m.files('other')).toEqual(both)
    expect(m.files('here')).toEqual(both)
  })

  test('a folder that is gone when the app starts is filled again', async () => {
    const m = await synced()
    rmSync(m.at('here'), { recursive: true })
    await m.here.run('here')()
    await m.syncThere()
    expect(m.files('there')).toEqual(both)
    expect(m.files('here')).toEqual(both)
  })

  test('a folder gone since a version that did not record it is filled again too', async () => {
    const m = await synced()
    const { root, ...older } = JSON.parse(readFileSync(m.at('here.json'), 'utf8'))
    expect(root).toBe(realpathSync(m.at('here')))
    writeFileSync(m.at('here.json'), `${JSON.stringify(older)}\n`)
    rmSync(m.at('here'), { recursive: true })
    await m.here.run('here')()
    await m.syncThere()
    expect(m.files('there')).toEqual(both)
    expect(m.files('here')).toEqual(both)
  })

  test('a folder made again by a run that stopped there is still filled by the next', async () => {
    const m = await synced()
    rmSync(m.at('here'), { recursive: true })
    await m.here.runBriefly('here')
    expect(existsSync(m.at('here'))).toBe(true)
    await m.here.run('here')()
    await m.syncThere()
    expect(m.files('there')).toEqual(both)
    expect(m.files('here')).toEqual(both)
  })

  test('a moved folder is taken as it is: edits and new files travel, nothing doubles', async () => {
    const m = await synced()
    renameSync(m.at('here'), m.at('moved'))
    const sync = m.here.run('moved')
    m.write('moved/new.md', 'new')
    await sync()
    await m.syncThere()
    expect(m.files('there')).toEqual({ ...both, 'new.md': 'new' })
    expect(m.files('moved')).toEqual({ ...both, 'new.md': 'new' })
    // From here on it is the synced folder: an edit and a delete are what they always were.
    m.write('moved/notes.md', 'notes edited')
    rmSync(m.at('moved/plans/next.md'))
    await sync()
    await m.syncThere()
    expect(m.files('there')).toEqual({ 'new.md': 'new', 'notes.md': 'notes edited' })
  })

  test('another file at a synced path in the chosen folder is kept beside the synced one', async () => {
    const m = await synced()
    m.write('other/notes.md', 'mine')
    const sync = m.here.run('other')
    await sync()
    await m.syncThere()
    await sync()
    const texts = ['mine', 'next', 'notes']
    expect(Object.values(m.files('other')).toSorted()).toEqual(texts)
    expect(Object.values(m.files('there')).toSorted()).toEqual(texts)
  })

  test('a file deleted while the app was closed is still deleted everywhere', async () => {
    const m = await synced()
    rmSync(m.at('here/notes.md'))
    await m.here.run('here')()
    await m.syncThere()
    expect(m.files('there')).toEqual({ 'plans/next.md': 'next' })
  })
})

// A mount point is an empty folder once its drive is gone: the real folder is moved out of the way,
// as an unmount does, and back.
describe('a synced folder whose drive is not connected', () => {
  const missing = { status: 'failed', code: 'SYNC_FOLDER_MISSING' }
  const pullOut = (m: { at(path: string): string }) => {
    renameSync(m.at('here'), m.at('drive'))
    mkdirSync(m.at('here'))
  }
  const plugIn = (m: { at(path: string): string }) => {
    rmSync(m.at('here'), { recursive: true })
    renameSync(m.at('drive'), m.at('here'))
  }

  test.each(['while the app runs', 'before the app starts'])(
    'gone %s: sync pauses, deletes nothing, and goes on when it is back',
    async (when) => {
      const m = await synced()
      let engine = m.here.engineAt('here')
      expect(await engine.syncOnce()).toEqual({ status: 'synced' })
      pullOut(m)
      if (when === 'before the app starts') engine = m.here.engineAt('here')
      expect(await engine.syncOnce()).toMatchObject(missing)
      expect(engine.status().state).toBe('folder_missing')
      expect(readdirSync(m.at('here'))).toEqual([])
      // Edited elsewhere meanwhile, and here before the drive went.
      m.write('there/notes.md', 'edited there')
      m.write('drive/plans/next.md', 'edited here')
      await m.syncThere()
      expect(await engine.syncOnce()).toMatchObject(missing)

      plugIn(m)
      if (when === 'before the app starts') engine = m.here.engineAt('here')
      expect(await engine.syncOnce()).toEqual({ status: 'synced' })
      await m.syncThere()
      const now = { 'notes.md': 'edited there', 'plans/next.md': 'edited here' }
      expect(m.files('here')).toEqual(now)
      expect(m.files('there')).toEqual(now)
      expect(engine.status()).toMatchObject({ state: 'synced', conflicts: 0 })
    }
  )

  test('the first start after an update marks no empty folder', async () => {
    const m = await synced()
    const { mark, ...older } = JSON.parse(readFileSync(m.at('here.json'), 'utf8'))
    expect(mark).toEqual(expect.any(String))
    writeFileSync(m.at('here.json'), `${JSON.stringify(older)}\n`)
    rmSync(m.at(`here/${SYNC_FOLDER_MARK}`), { recursive: true })
    pullOut(m)
    expect(await m.here.engineAt('here').syncOnce()).toMatchObject(missing)
    expect(readdirSync(m.at('here'))).toEqual([])
    plugIn(m)
    await m.here.run('here')()
    expect(existsSync(m.at(`here/${SYNC_FOLDER_MARK}`))).toBe(true)
    await m.syncThere()
    expect(m.files('there')).toEqual(both)
  })

  test.each(['log', 'append'])('pulled out in the middle of a round, at its %s', async (action) => {
    const m = await synced()
    m.write('there/notes.md', 'edited there')
    await m.syncThere()
    m.write('here/new.md', 'new')
    const engine = m.here.engineAt('here')
    m.onceServed(action, () => pullOut(m))
    expect(await engine.syncOnce()).toMatchObject(missing)
    expect(await engine.syncOnce()).toMatchObject(missing)
    await m.syncThere()
    expect(m.files('there')).toMatchObject({ ...both, 'notes.md': 'edited there' })
    expect(m.files('here')).toEqual({})
    plugIn(m)
    expect(await engine.syncOnce()).toEqual({ status: 'synced' })
    await m.syncThere()
    const all = { 'new.md': 'new', 'notes.md': 'edited there', 'plans/next.md': 'next' }
    expect(m.files('here')).toEqual(all)
    expect(m.files('there')).toEqual(all)
  })

  test('a folder that takes no mark still pauses when every file is gone', async () => {
    const m = await synced()
    const { mark: _, ...older } = JSON.parse(readFileSync(m.at('here.json'), 'utf8'))
    writeFileSync(m.at('here.json'), `${JSON.stringify(older)}\n`)
    rmSync(m.at(`here/${SYNC_FOLDER_MARK}`), { recursive: true })
    // A file where the mark's directory goes: it cannot be made, as in a read-only folder.
    writeFileSync(m.at(`here/${SYNC_FOLDER_MARK}`), '')
    const engine = m.here.engineAt('here')
    m.write('here/notes.md', 'edited')
    expect(await engine.syncOnce()).toEqual({ status: 'synced' })
    await m.syncThere()
    expect(m.files('there')).toEqual({ ...both, 'notes.md': 'edited' })
    pullOut(m)
    expect(await engine.syncOnce()).toMatchObject(missing)
    await m.syncThere()
    expect(m.files('there')).toEqual({ ...both, 'notes.md': 'edited' })
  })

  test('a person who empties the folder deletes the files everywhere', async () => {
    const m = await synced()
    rmSync(m.at('here/notes.md'))
    rmSync(m.at('here/plans'), { recursive: true })
    await m.here.run('here')()
    await m.syncThere()
    expect(m.files('there')).toEqual({})
  })

  test('a mark removed by hand is made again, and is never synced', async () => {
    const m = await synced()
    rmSync(m.at(`here/${SYNC_FOLDER_MARK}`), { recursive: true })
    await m.here.run('here')()
    expect(existsSync(m.at(`here/${SYNC_FOLDER_MARK}`))).toBe(true)
    rmSync(m.at('here/notes.md'))
    await m.here.run('here')()
    await m.syncThere()
    expect(m.files('there')).toEqual({ 'plans/next.md': 'next' })
    expect(folderSyncPath(`${SYNC_FOLDER_MARK}/.adea-sync-id`)).toBeUndefined()
  })

  test('the same folder chosen again while it is missing is filled from the log', async () => {
    const m = await synced()
    pullOut(m)
    const engine = m.here.engineAt('here')
    expect(await engine.syncOnce()).toMatchObject(missing)
    engine.chooseAgain()
    expect(await engine.syncOnce()).toEqual({ status: 'synced' })
    await m.syncThere()
    expect(m.files('here')).toEqual(both)
    expect(m.files('there')).toEqual(both)
  })
})
