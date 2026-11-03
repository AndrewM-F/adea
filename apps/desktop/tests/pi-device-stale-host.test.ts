import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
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

describe('stale Pi host', () => {
  test('records the pid and stops a leftover that is still a Pi host, once', () => {
    const file = pidFile()
    const child = Bun.spawn(['sleep', '30'])
    recordPiHostPid(file, child.pid)
    expect(readFileSync(file, 'utf8')).toBe(String(child.pid))
    expect(reapStalePiHost(file, () => 'bun /app/pi-host/pi-host.js')).toBe(true)
    expect(existsSync(file)).toBe(false)
    expect(reapStalePiHost(file)).toBe(false)
    child.kill()
  })

  test('never stops a pid that is no longer a Pi host, or an unusable record', () => {
    const file = pidFile()
    const child = Bun.spawn(['sleep', '30'])
    recordPiHostPid(file, child.pid)
    expect(reapStalePiHost(file, () => '/usr/bin/vim notes.txt')).toBe(false)
    expect(child.killed).toBe(false)
    child.kill()
    recordPiHostPid(file, 1)
    expect(reapStalePiHost(file, () => 'pi-host')).toBe(false)
    recordPiHostPid(file, process.pid)
    expect(reapStalePiHost(file, () => 'pi-host')).toBe(false)
  })
})
