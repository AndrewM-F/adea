// A recorded process id is only as good as what it names now: numbers come round again.
import { expect, test } from 'bun:test'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { linuxProcessStartedAt, processAlive } from '../shell/src/process-alive'

test('a live process counts and a missing one does not', () => {
  expect(processAlive(process.pid)).toBe(true)
  expect(processAlive(999_999_999)).toBe(false)
})

test('an id that cannot be looked up in /proc still counts as alive', () => {
  const empty = mkdtempSync(join(tmpdir(), 'adea-proc-'))
  try {
    expect(processAlive(process.pid, empty)).toBe(true)
    expect(linuxProcessStartedAt(process.pid, empty)).toBeUndefined()
  } finally {
    rmSync(empty, { recursive: true, force: true })
  }
})

test.if(process.platform === 'linux')('a thread of a live process is not a process', () => {
  const thread = readdirSync('/proc/self/task')
    .map(Number)
    .find((id) => id !== process.pid)
  expect(thread).toBeDefined()
  // What a plain signal check says about the same id.
  expect(process.kill(thread!, 0)).toBe(true)
  expect(processAlive(thread!)).toBe(false)
})

test.if(process.platform === 'linux')('reads when a process started', async () => {
  const before = Date.now()
  const child = Bun.spawn(['sleep', '30'])
  try {
    const started = linuxProcessStartedAt(child.pid)
    expect(started).toBeDefined()
    expect(Math.abs(started! - before)).toBeLessThan(2_000)
  } finally {
    child.kill()
    await child.exited
  }
})
