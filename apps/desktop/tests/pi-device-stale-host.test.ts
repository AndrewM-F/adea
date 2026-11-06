import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { recordPiHostPid, reapStalePiHost } from '../shell/src/pi-device/stale-host'

const directories: string[] = []
const pidFile = () => {
  const directory = mkdtempSync(join(tmpdir(), 'adea-pi-pid-'))
  directories.push(directory)
  return join(directory, 'nested', 'pi-host.pid')
}
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

describe('legacy Pi host records', () => {
  test('retires a pid-only record without inspecting or signalling its current owner', () => {
    const file = pidFile()
    const kill = spyOn(process, 'kill').mockImplementation(() => true)
    const inspect = spyOn(Bun, 'spawnSync').mockImplementation(() => {
      throw new Error('a command-name match cannot prove ownership')
    })
    try {
      recordPiHostPid(file, 424242)
      expect(readFileSync(file, 'utf8')).toBe('424242')
      expect(reapStalePiHost(file)).toBe(false)
      expect(existsSync(file)).toBe(false)
      expect(reapStalePiHost(file)).toBe(false)
      expect(kill).not.toHaveBeenCalled()
      expect(inspect).not.toHaveBeenCalled()
    } finally {
      kill.mockRestore()
      inspect.mockRestore()
    }
  })

  test('malformed, current, system and absent pid records never authorize a signal', () => {
    const file = pidFile()
    const kill = spyOn(process, 'kill').mockImplementation(() => true)
    try {
      mkdirSync(join(file, '..'), { recursive: true })
      for (const value of ['pi-host', '', '1', String(process.pid), '-2', '1.5']) {
        writeFileSync(file, value)
        expect(reapStalePiHost(file)).toBe(false)
        expect(existsSync(file)).toBe(false)
      }
      expect(reapStalePiHost(file)).toBe(false)
      expect(kill).not.toHaveBeenCalled()
    } finally {
      kill.mockRestore()
    }
  })

  test('an unremovable record fails closed without blocking startup', () => {
    const file = pidFile()
    mkdirSync(file, { recursive: true })
    expect(reapStalePiHost(file)).toBe(false)
    expect(existsSync(file)).toBe(true)
  })
})
