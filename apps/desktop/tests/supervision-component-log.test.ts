// A supervised component's own output is kept for its owner (M27 finding 4): stdout and stderr are
// appended to an owner-only log next to the component, rotated once when it grows too large.
import { afterEach, describe, expect, test } from 'bun:test'
import { closeSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  COMPONENT_LOG_ROTATE_BYTES,
  openComponentLog,
} from '../shell/src/supervision/process-adapter'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'component-log-'))
  dirs.push(dir)
  return dir
}

describe('component log', () => {
  test("a child's stdout and stderr are appended to an owner-only file", async () => {
    const file = join(tempDir(), 'logs', 'cortana.log')
    for (const line of ['first', 'second']) {
      const fd = openComponentLog(file)
      const child = Bun.spawn(['/bin/sh', '-c', `echo ${line}-out; echo ${line}-err >&2`], {
        stdout: fd,
        stderr: fd,
      })
      closeSync(fd)
      await child.exited
    }
    expect(readFileSync(file, 'utf8').split('\n').filter(Boolean).toSorted()).toEqual([
      'first-err',
      'first-out',
      'second-err',
      'second-out',
    ])
    expect(statSync(file).mode & 0o777).toBe(0o600)
    expect(statSync(join(file, '..')).mode & 0o777).toBe(0o700)
  })

  test('a log past the limit moves aside at the next launch, replacing the older copy', () => {
    const dir = tempDir()
    const file = join(dir, 'cortana.log')
    writeFileSync(file, 'x'.repeat(COMPONENT_LOG_ROTATE_BYTES + 1))
    writeFileSync(`${file}.1`, 'oldest')
    closeSync(openComponentLog(file))
    expect(statSync(file).size).toBe(0)
    expect(statSync(`${file}.1`).size).toBe(COMPONENT_LOG_ROTATE_BYTES + 1)
    // A small log is kept and appended to.
    writeFileSync(file, 'kept\n')
    closeSync(openComponentLog(file))
    expect(readFileSync(file, 'utf8')).toBe('kept\n')
  })
})
