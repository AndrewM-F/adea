import { describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, statSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createShellLog, SHELL_LOG_ROTATE_BYTES, shellLogPath } from '../shell/src/shell-log'

const fixedNow = () => new Date('2026-11-20T00:00:00.000Z')

describe('shell log (#267)', () => {
  test('lines reach the console and an owner-only file under the data dir', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-shell-log-'))
    const echoed: string[] = []
    const log = createShellLog(dataDir, { now: fixedNow, console: (line) => echoed.push(line) })
    log('desktop shell: refused an adea://auth/callback (replay)')
    expect(echoed).toEqual(['desktop shell: refused an adea://auth/callback (replay)'])
    const file = shellLogPath(dataDir)
    expect(readFileSync(file, 'utf8')).toBe(
      '2026-11-20T00:00:00.000Z desktop shell: refused an adea://auth/callback (replay)\n'
    )
    expect(statSync(file).mode & 0o777).toBe(0o600)
  })

  test('a line cannot forge another line', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-shell-log-'))
    const log = createShellLog(dataDir, { now: fixedNow, console: () => {} })
    log('one\ntwo')
    expect(readFileSync(shellLogPath(dataDir), 'utf8')).toBe('2026-11-20T00:00:00.000Z one two\n')
  })

  test('a log past the limit rotates to .1 before the next line', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-shell-log-'))
    const log = createShellLog(dataDir, { now: fixedNow, console: () => {} })
    log('first')
    writeFileSync(shellLogPath(dataDir), 'x'.repeat(SHELL_LOG_ROTATE_BYTES + 1))
    log('after rotation')
    expect(existsSync(`${shellLogPath(dataDir)}.1`)).toBe(true)
    expect(readFileSync(shellLogPath(dataDir), 'utf8')).toBe(
      '2026-11-20T00:00:00.000Z after rotation\n'
    )
  })

  test('an unwritable data dir never throws', () => {
    const log = createShellLog('/dev/null/not-a-dir', { console: () => {} })
    expect(() => log('still fine')).not.toThrow()
  })
})
