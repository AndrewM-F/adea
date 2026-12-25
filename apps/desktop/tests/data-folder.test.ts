import { afterEach, expect, test } from 'bun:test'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { dataFolderPage, dataFolderProblem } from '../shell/src/data-folder'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})
const root = () => {
  const path = mkdtempSync(join(tmpdir(), 'adea data é-'))
  roots.push(path)
  return path
}

test('a new or existing data folder has no problem, and the check leaves nothing in it', () => {
  const dataDir = join(root(), 'not made yet', 'Adea')
  expect(dataFolderProblem(dataDir)).toBeUndefined()
  mkdirSync(join(dataDir, 'desktop-state'))
  expect(dataFolderProblem(dataDir)).toBeUndefined()
  expect(readdirSync(dataDir, { recursive: true })).toEqual(['desktop-state'])
})

test('a file where the folder belongs is named and kept', () => {
  const dataDir = join(root(), 'Adea')
  writeFileSync(dataDir, 'mine')
  expect(dataFolderProblem(dataDir)).toEqual({ kind: 'not_a_folder', path: dataDir })
  expect(readFileSync(dataDir, 'utf8')).toBe('mine')
})

test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'a folder this account may not write is named, also when only a folder inside it is',
  () => {
    const dataDir = root()
    const state = join(dataDir, 'desktop-state')
    mkdirSync(state)
    chmodSync(state, 0o500)
    expect(dataFolderProblem(dataDir)).toEqual({ kind: 'not_writable', path: state })
    chmodSync(state, 0o700)
    expect(dataFolderProblem(dataDir)).toBeUndefined()
  }
)

test('the page says what is wrong and where, and shows a path only as text', async () => {
  const page = await dataFolderPage({ kind: 'full', path: '/tmp/<img src=x>' }).text()
  expect(page).toContain('Your disk is full')
  expect(page).toContain('/tmp/&lt;img src=x&gt;')
})
