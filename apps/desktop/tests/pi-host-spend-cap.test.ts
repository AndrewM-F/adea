// Settings › Octy › Who pays keeps each workspace's spend cap on disk: one of a few presets, no cap
// until someone picks one. A copy keeps the last caps in force when the file can't be read.
import { afterEach, expect, test } from 'bun:test'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import {
  createPiHostSpendCaps,
  piHostSpendAlertUsd,
  piHostSpendCapPath,
} from '../shell/src/pi-device/spend-cap'
import {
  OCTY_DEFAULT_SPEND_CAP_USD,
  OCTY_SPEND_CAP_PRESETS_USD,
} from '../../../packages/types/src/octy-spend-cap'

const cleanups: Array<() => void> = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
})
const dataDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'adea-spend-cap-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('the presets, and no cap by default', () => {
  expect(OCTY_SPEND_CAP_PRESETS_USD).toEqual(['25', '50', '100', '250', '500'])
  expect(OCTY_DEFAULT_SPEND_CAP_USD).toBe('none')
  expect(OCTY_SPEND_CAP_PRESETS_USD.map(piHostSpendAlertUsd)).toEqual([
    '10',
    '20',
    '40',
    '100',
    '200',
  ])
})

test('each workspace keeps its own cap, and it survives a restart', () => {
  const path = piHostSpendCapPath(dataDir())
  const caps = createPiHostSpendCaps(path)
  expect(caps.capUsd('wsp-a')).toBe('none')
  caps.setCapUsd('wsp-a', '100')
  caps.setCapUsd('wsp-b', '25')
  expect(caps.capUsd('wsp-a')).toBe('100')
  expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({
    version: 1,
    workspaces: { 'wsp-a': '100', 'wsp-b': '25' },
  })
  const again = createPiHostSpendCaps(path)
  expect(again.capUsd('wsp-a')).toBe('100')
  expect(again.capUsd('wsp-b')).toBe('25')
  expect(again.capUsd('wsp-c')).toBe('none')
  // A picked cap can be taken off again.
  again.setCapUsd('wsp-b', 'none')
  expect(createPiHostSpendCaps(path).capUsd('wsp-b')).toBe('none')
})

test('only a preset is kept; an unreadable or edited file reads as no cap', () => {
  const path = piHostSpendCapPath(dataDir())
  const caps = createPiHostSpendCaps(path)
  expect(() => caps.setCapUsd('wsp-a', '75' as never)).toThrow('PI_HOST_SPEND_CAP_INVALID')
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, 'not json')
  expect(createPiHostSpendCaps(path).capUsd('wsp-a')).toBe('none')
  writeFileSync(path, JSON.stringify({ version: 1, workspaces: { 'wsp-a': '9999' } }))
  expect(createPiHostSpendCaps(path).capUsd('wsp-a')).toBe('none')
})

test('saving one cap never destroys a file that cannot be used, or a choice it does not know', () => {
  const path = piHostSpendCapPath(dataDir())
  mkdirSync(dirname(path), { recursive: true })
  const cut = '{"version":1,"workspaces":{"wsp-a":"25"'
  writeFileSync(path, cut)
  createPiHostSpendCaps(path).setCapUsd('wsp-b', '100')
  expect(createPiHostSpendCaps(path).capUsd('wsp-b')).toBe('100')
  const [aside] = readdirSync(dirname(path)).filter((name) => name.includes('.corrupt-'))
  expect(readFileSync(join(dirname(path), aside!), 'utf8')).toBe(cut)

  // A preset and a field this version does not have.
  const other = { version: 1, alerts: true, workspaces: { 'wsp-a': '1000', 'wsp-b': '25' } }
  writeFileSync(path, JSON.stringify(other))
  createPiHostSpendCaps(path).setCapUsd('wsp-b', '50')
  expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({
    ...other,
    workspaces: { 'wsp-a': '1000', 'wsp-b': '50' },
  })
})

test("a newer version's file stays where it is, and no choice is saved over it", () => {
  const path = piHostSpendCapPath(dataDir())
  mkdirSync(dirname(path), { recursive: true })
  const newer = JSON.stringify({ version: 2, workspaces: { 'wsp-a': '25' } })
  writeFileSync(path, newer)
  const caps = createPiHostSpendCaps(path)
  expect(() => caps.setCapUsd('wsp-b', '100')).toThrow('PI_HOST_SPEND_CAP_UNAVAILABLE')
  expect(caps.capUsd('wsp-a')).toBe('25')
  expect(readdirSync(dirname(path))).toEqual(['spend-cap.json'])
  expect(readFileSync(path, 'utf8')).toBe(newer)
})

test('a file that cannot be read just now is never saved over, and is read again later', () => {
  const path = piHostSpendCapPath(dataDir())
  createPiHostSpendCaps(path).setCapUsd('wsp-b', '25')
  // A folder in the file's place fails to read, as a failing disk would.
  renameSync(path, `${path}.held`)
  mkdirSync(path)
  const caps = createPiHostSpendCaps(path)
  // The last cap set stays in force.
  expect(caps.capUsd('wsp-b')).toBe('25')
  expect(caps.standIn()).toBe('last')
  expect(() => caps.setCapUsd('wsp-a', '100')).toThrow()
  rmSync(path, { recursive: true })
  renameSync(`${path}.held`, path)
  expect(caps.capUsd('wsp-b')).toBe('25')
  caps.setCapUsd('wsp-a', '100')
  expect(createPiHostSpendCaps(path).capUsd('wsp-b')).toBe('25')
})

test('a damaged file leaves the last caps in force, and a new choice keeps the others', () => {
  const path = piHostSpendCapPath(dataDir())
  const first = createPiHostSpendCaps(path)
  first.setCapUsd('wsp-a', '25')
  first.setCapUsd('wsp-b', '250')
  expect(first.standIn()).toBeUndefined()
  for (const damaged of ['', '{"version":1,"workspa']) {
    writeFileSync(path, damaged)
    const caps = createPiHostSpendCaps(path)
    expect(caps.standIn()).toBe('last')
    expect(caps.capUsd('wsp-a')).toBe('25')
    expect(caps.capUsd('wsp-b')).toBe('250')
  }
  // Stopped after the damaged file was set aside, before the new one was saved.
  rmSync(path)
  expect(createPiHostSpendCaps(path).capUsd('wsp-a')).toBe('25')
  writeFileSync(path, 'not json')
  createPiHostSpendCaps(path).setCapUsd('wsp-b', '100')
  const again = createPiHostSpendCaps(path)
  expect(again.standIn()).toBeUndefined()
  expect(again.capUsd('wsp-a')).toBe('25')
  expect(again.capUsd('wsp-b')).toBe('100')
})

test('caps saved before there was a copy get one when they are read', () => {
  const path = piHostSpendCapPath(dataDir())
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify({ version: 1, workspaces: { 'wsp-a': '25' } }))
  expect(createPiHostSpendCaps(path).capUsd('wsp-a')).toBe('25')
  writeFileSync(path, 'not json')
  expect(createPiHostSpendCaps(path).capUsd('wsp-a')).toBe('25')
})

test('with no copy the default applies, and that is said', () => {
  const path = piHostSpendCapPath(dataDir())
  expect(createPiHostSpendCaps(path).standIn()).toBeUndefined()
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, 'not json')
  const caps = createPiHostSpendCaps(path)
  expect(caps.capUsd('wsp-a')).toBe(OCTY_DEFAULT_SPEND_CAP_USD)
  expect(caps.standIn()).toBe('default')
})
