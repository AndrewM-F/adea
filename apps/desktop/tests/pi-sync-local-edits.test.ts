// Work a person does in the synced folder while a round is running is never lost: a file edited,
// made or deleted while another device's version downloads keeps the person's version, and the
// downloaded one arrives beside it, as any concurrent change does.
import { afterEach, describe, expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { RelaySigningKeyPair } from '@adea-ai/runtime-gateway-protocol/device-relay'

import { createMemorySyncIndex } from '../../../packages/api-client/src/device-sync-store'
import { syncWorld } from '../../../packages/api-client/tests/unit/support/device-sync-server'
import { createPiSyncEngine } from '../shell/src/pi-device/sync/engine'

const directories: string[] = []
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

async function desktops() {
  const w = await syncWorld()
  const directory = mkdtempSync(join(tmpdir(), 'pi-sync-edits-'))
  directories.push(directory)
  const serve = w.server.fetch
  let pending: { action: string; act: () => void } | undefined
  // What a person does while a request is on its way back, once.
  w.server.fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const answer = await serve(input, init)
    const action = init.method === 'GET' ? 'download' : String(input).split('/').at(-1)
    if (pending?.action === action) {
      const { act } = pending
      pending = undefined
      act()
    }
    return answer
  }) as typeof fetch
  const desktop = (name: string, key: RelaySigningKeyPair) => {
    const root = join(directory, name)
    const file = (path: string) => join(root, path)
    const { outbox } = createMemorySyncIndex()
    const engine = createPiSyncEngine({
      root,
      statePath: join(directory, `${name}.json`),
      keyId: key.keyId,
      now: w.now,
      watch: false,
      reconcile: false,
      log: () => undefined,
      client: () => w.client(key, outbox),
    })
    return {
      sync: async () => expect(await engine.syncOnce()).toEqual({ status: 'synced' }),
      round: () => engine.syncOnce(),
      write(path: string, text: string) {
        mkdirSync(join(file(path), '..'), { recursive: true })
        writeFileSync(file(path), text)
      },
      remove: (path: string) => rmSync(file(path)),
      exists: (path: string) => existsSync(file(path)),
      read: (path: string) => readFileSync(file(path), 'utf8'),
      /** Every file's text, sorted, temporary and recovery files included. */
      texts: () =>
        readdirSync(root, { recursive: true, withFileTypes: true })
          .filter((entry) => entry.isFile())
          .map((entry) => readFileSync(join(entry.parentPath, entry.name), 'utf8'))
          .toSorted(),
    }
  }
  const here = desktop('here', w.keys.laptop)
  const there = desktop('there', w.keys.primary)
  return {
    w,
    here,
    there,
    /** Runs `act` once, when the next `action` was served and before its answer is used. */
    onceDone(action: 'download' | 'append', act: () => void) {
      pending = { action, act }
    },
    /** Rounds enough for a conflict to be seen, resolved and read back on both machines. */
    async settle() {
      for (let round = 0; round < 3; round += 1) {
        await here.sync()
        await there.sync()
      }
    },
  }
}

describe('a change made while a version downloads', () => {
  test('an edit is kept, and both versions reach both machines', async () => {
    const { here, there, onceDone, settle } = await desktops()
    here.write('plan.md', 'first')
    await here.sync()
    await there.sync()
    there.write('plan.md', 'their second')
    await there.sync()

    onceDone('download', () => here.write('plan.md', 'my own second, just typed'))
    await here.sync()
    expect(here.read('plan.md')).toBe('my own second, just typed')
    await settle()
    expect(here.texts()).toEqual(['my own second, just typed', 'their second'])
    expect(there.texts()).toEqual(here.texts())
  })

  test('an edit during a conflict loses none of the three versions', async () => {
    const { here, there, onceDone, settle } = await desktops()
    here.write('plan.md', 'first')
    await here.sync()
    await there.sync()
    here.write('plan.md', 'mine')
    there.write('plan.md', 'theirs')
    await here.sync()
    await there.sync()
    // Their version wins and is on its way; this device merges the conflict in the same round.
    onceDone('download', () => here.write('plan.md', 'mine, edited again'))
    await settle()
    expect(here.texts()).toEqual(['mine', 'mine, edited again', 'theirs'])
    expect(there.texts()).toEqual(here.texts())
  })

  test('a new file at the path is kept beside the one that arrives', async () => {
    const { here, there, onceDone, settle } = await desktops()
    there.write('notes.txt', 'theirs')
    await there.sync()
    onceDone('download', () => here.write('notes.txt', 'mine, made meanwhile'))
    await here.sync()
    expect(here.read('notes.txt')).toBe('mine, made meanwhile')
    await settle()
    expect(here.texts()).toEqual(['mine, made meanwhile', 'theirs'])
    expect(there.texts()).toEqual(here.texts())
  })

  test('an edit to a file another device deleted brings it back', async () => {
    const { here, there, onceDone, settle } = await desktops()
    here.write('a-draft.md', 'draft')
    await here.sync()
    await there.sync()
    there.remove('a-draft.md')
    await there.sync()
    there.write('z-other.md', 'other')
    await there.sync()
    // The delete is applied first, and waits for the step's downloads.
    onceDone('download', () => here.write('a-draft.md', 'draft, with an hour of work'))
    await here.sync()
    expect(here.read('a-draft.md')).toBe('draft, with an hour of work')
    await settle()
    expect(there.read('a-draft.md')).toBe('draft, with an hour of work')
    expect(there.texts()).toEqual(['draft, with an hour of work', 'other'])
    expect(here.texts()).toEqual(there.texts())
  })
})

describe('a write that lands late, after its answer never came', () => {
  test('an edit made since builds on it, never a conflict with itself', async () => {
    const { w, here, there, settle } = await desktops()
    here.write('plan.md', 'first')
    await here.sync()
    await there.sync()
    here.write('plan.md', 'second')
    w.server.fault({ action: 'append', mode: 'drop' })
    await here.round()
    here.write('plan.md', 'third')
    await settle()
    expect(here.texts()).toEqual(['third'])
    expect(there.texts()).toEqual(['third'])
  })

  test('a new file edited or deleted since is still that file', async () => {
    const { w, here, there, settle } = await desktops()
    here.write('kept.md', 'first')
    here.write('unwanted.md', 'a mistake')
    w.server.fault({ action: 'append', mode: 'drop' })
    w.server.fault({ action: 'append', mode: 'drop' })
    await here.round()
    here.write('kept.md', 'second')
    here.remove('unwanted.md')
    await settle()
    expect(here.texts()).toEqual(['second'])
    expect(there.texts()).toEqual(['second'])
  })

  test('an edit made while the round uploads builds on what it uploaded', async () => {
    const { here, there, onceDone, settle } = await desktops()
    here.write('plan.md', 'first')
    await here.sync()
    await there.sync()
    here.write('plan.md', 'second')
    onceDone('append', () => here.write('plan.md', 'third'))
    await settle()
    expect(here.texts()).toEqual(['third'])
    expect(there.texts()).toEqual(['third'])
  })
})
