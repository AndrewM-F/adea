// Settings › Octy › Who pays keeps each workspace's spend cap on disk: one of a few presets, no cap
// until someone picks one, and no cap again when the file can't be read.
import { afterEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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
