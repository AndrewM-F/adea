// A machine whose disk fills up while a file arrives (adea#317). The system then takes the first
// part of the bytes and says how many, without an error: a copy that ignores the count puts a
// cut-off file in place, and the next round carries it back over the whole one.
import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import * as fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  createFolderSyncRoot,
  type FolderSyncRoot,
} from '../shell/src/dev-runtime/folder-sync/root'
import { runRound, type PairBase } from '../shell/src/dev-runtime/folder-sync/round'

const before = 'what both machines had'
const edited = 'edited '.repeat(700)

let home: string
let here: FolderSyncRoot
let there: FolderSyncRoot
let base: PairBase
let restore: (() => void) | undefined
beforeEach(() => {
  home = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'adea-sync-full-disk-')))
  const side = (name: string) => {
    fs.mkdirSync(join(home, name))
    return createFolderSyncRoot({
      root: join(home, name),
      stagingDir: join(home, `${name}-staging`),
    })
  }
  here = side('here')
  there = side('there')
  base = { files: {} }
})
afterEach(() => {
  restore?.()
  restore = undefined
  here.close()
  there.close()
  fs.rmSync(home, { recursive: true, force: true })
})

/** A disk that takes at most `piece` bytes a call and has room for `room` bytes in all. */
function disk({ room, piece = room }: { room: number; piece?: number }) {
  const real = fs.writeSync
  let left = room
  const spy = spyOn(fs, 'writeSync').mockImplementation(((
    fd: number,
    data: Uint8Array,
    offset = 0,
    length = data.byteLength - offset
  ) => {
    if (left === 0) throw Object.assign(new Error('ENOSPC: no space left'), { code: 'ENOSPC' })
    const written = real(fd, data, offset, Math.min(length, piece, left))
    left -= written
    return written
  }) as typeof fs.writeSync)
  restore = () => {
    spy.mockRestore()
    restore = undefined
  }
}

async function sync() {
  const result = await runRound({
    mode: 'files',
    local: here,
    remote: there,
    base,
    localName: 'Laptop',
    remoteName: 'Desktop',
  })
  base = result.base
}
const text = (root: FolderSyncRoot) => fs.readFileSync(join(root.root, 'notes.md'), 'utf8')

/** Both machines hold `before`, and this one has a longer edit to send. */
async function edit() {
  fs.writeFileSync(join(here.root, 'notes.md'), before)
  await sync()
  fs.writeFileSync(join(here.root, 'notes.md'), edited)
}

test('a file the other disk has no room for leaves both copies whole and arrives later', async () => {
  await edit()
  disk({ room: 1000 })
  await sync().catch(() => undefined)
  await sync().catch(() => undefined)
  expect(text(there)).toBe(before)
  expect(text(here)).toBe(edited)
  // The part that did arrive gives its room back.
  const left = fs
    .readdirSync(home, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
  expect(left).toEqual(['notes.md', 'notes.md'])

  restore?.()
  await sync()
  expect(text(there)).toBe(edited)
})

test('a file the system takes in pieces arrives whole', async () => {
  await edit()
  disk({ room: Infinity, piece: 999 })
  await sync()
  expect(text(there)).toBe(edited)
  expect(text(here)).toBe(edited)
})
