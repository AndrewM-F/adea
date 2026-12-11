// Settings › Machines › Octy can turn the Pi host off: the choice is kept on disk, on by default.
import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { createPiHostSwitch, piHostSwitchPath } from '../shell/src/pi-device/host-switch'

const cleanups: Array<() => void> = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
})

const dataDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'adea-host-switch-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('is on until turned off, and the choice survives a restart', () => {
  const path = piHostSwitchPath(dataDir())
  const first = createPiHostSwitch(path)
  expect(first.enabled()).toBe(true)
  first.setEnabled(false)
  expect(first.enabled()).toBe(false)
  expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ version: 1, enabled: false })
  expect(createPiHostSwitch(path).enabled()).toBe(false)
  first.setEnabled(true)
  expect(createPiHostSwitch(path).enabled()).toBe(true)
})

test('an unreadable file leaves the host on', () => {
  const path = piHostSwitchPath(dataDir())
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, 'not json')
  expect(createPiHostSwitch(path).enabled()).toBe(true)
})
