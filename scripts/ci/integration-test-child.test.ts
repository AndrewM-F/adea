import { expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  cancellationNeedsUnconfirmedReceipt,
  runIntegrationTest,
} from './integration-test-child.ts'
import type { RunIntegrationTestOptions } from './integration-test-child.ts'

/** Reads the marker a child writes once it is running, failing by name after five seconds. */
async function readMarker(path: string): Promise<string> {
  const deadline = Date.now() + 5000
  for (;;) {
    try {
      const text = readFileSync(path, 'utf8')
      if (text) return text
    } catch {
      /* The child has not written it yet. */
    }
    if (Date.now() >= deadline) throw new Error(`timed out waiting for the child marker ${path}`)
    await Bun.sleep(20)
  }
}

test('cancellation confirms the entire child group after its leader exits', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'adea-test-group-'))
  const marker = join(directory, 'ready')
  const childCode = `
    const { spawn } = require('node:child_process');
    const { writeFileSync } = require('node:fs');
    const child = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], { stdio: 'ignore' });
    process.on('SIGTERM', () => process.exit(0));
    setTimeout(() => writeFileSync(process.argv[1], String(child.pid)), 200);
    setInterval(() => {}, 1000);
  `
  const controller = new AbortController()
  const running = runIntegrationTest(process.execPath, ['-e', childCode, marker], {
    cwd: directory,
    env: process.env,
    signal: controller.signal,
  })
  try {
    expect(Number(await readMarker(marker))).toBeGreaterThan(0)
    controller.abort()
    try {
      const outcome = await running
      expect(outcome).toEqual({ status: 0, signal: null })
    } catch (error) {
      // macOS may deny a group-existence probe after the leader exits. That is
      // uncertainty, not evidence of cleanup; the owner must retain resources.
      expect(error).toMatchObject({ code: 'EPERM', childExitUnconfirmed: true })
    }
  } finally {
    controller.abort()
    await running.catch(() => {})
    rmSync(directory, { recursive: true, force: true })
  }
}, 10000)

test('Windows cancellation requires an unconfirmed receipt, but normal exits do not', () => {
  expect(cancellationNeedsUnconfirmedReceipt('win32', true)).toBe(true)
  expect(cancellationNeedsUnconfirmedReceipt('win32', false)).toBe(false)
  expect(cancellationNeedsUnconfirmedReceipt('linux', true)).toBe(false)
  expect(cancellationNeedsUnconfirmedReceipt('darwin', true)).toBe(false)
})

test('Windows cancellation rejects with unconfirmed tree while ordinary success still resolves', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'adea-windows-cancel-'))
  const marker = join(directory, 'ready')
  const controller = new AbortController()
  const options: RunIntegrationTestOptions = {
    cwd: directory,
    env: process.env,
    signal: controller.signal,
    platform: 'win32',
  }
  const running = runIntegrationTest(
    process.execPath,
    [
      '-e',
      "require('node:fs').writeFileSync(process.argv[1], 'ready'); setInterval(() => {}, 1000)",
      marker,
    ],
    options
  )
  try {
    await readMarker(marker)
    controller.abort()
    try {
      await running
      throw new Error('cancelled Windows child was accepted')
    } catch (error) {
      expect(error).toMatchObject({ childExitUnconfirmed: true })
    }
    const normal = new AbortController()
    await expect(
      runIntegrationTest(process.execPath, ['-e', 'process.exit(0)'], {
        ...options,
        signal: normal.signal,
      })
    ).resolves.toEqual({ status: 0, signal: null })
  } finally {
    controller.abort()
    await running.catch(() => {})
    rmSync(directory, { recursive: true, force: true })
  }
})

test('an unresponsive test child is killed after cancellation', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'adea-stalled-test-'))
  const marker = join(directory, 'ready')
  const controller = new AbortController()
  const running = runIntegrationTest(
    process.execPath,
    [
      '-e',
      "process.on('SIGTERM', () => {}); require('node:fs').writeFileSync(process.argv[1], 'ready'); setInterval(() => {}, 1000)",
      marker,
    ],
    { cwd: directory, env: process.env, signal: controller.signal }
  )
  try {
    await readMarker(marker)
    controller.abort()
    const outcome = await running
    expect(outcome).toEqual({ status: null, signal: 'SIGKILL' })
  } finally {
    controller.abort()
    await running.catch(() => {})
    rmSync(directory, { recursive: true, force: true })
  }
}, 10000)

test('a missing test executable fails rather than reporting success', async () => {
  const controller = new AbortController()
  await expect(
    runIntegrationTest('/nonexistent/adea-integration-command', [], {
      cwd: tmpdir(),
      env: process.env,
      signal: controller.signal,
    })
  ).rejects.toMatchObject({ code: 'ENOENT' })
})

test('an unconfirmed signal failure fails closed and leaves no false cleanup claim', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'adea-signal-failure-'))
  const marker = join(directory, 'pid')
  const controller = new AbortController()
  const running = runIntegrationTest(
    process.execPath,
    [
      '-e',
      "require('node:fs').writeFileSync(process.argv[1], String(process.pid)); setInterval(() => {}, 1000)",
      marker,
    ],
    { cwd: directory, env: process.env, signal: controller.signal }
  )
  const originalKill = process.kill
  let childPid = 0
  try {
    childPid = Number(await readMarker(marker))
    process.kill = ((pid, signal) => {
      if (pid === -childPid && signal === 'SIGTERM')
        throw Object.assign(new Error('denied'), { code: 'EPERM' })
      return originalKill(pid, signal)
    }) as typeof process.kill
    controller.abort()
    await expect(running).rejects.toMatchObject({ code: 'EPERM', childExitUnconfirmed: true })
  } finally {
    process.kill = originalKill
    if (childPid) {
      try {
        originalKill(-childPid, 'SIGKILL')
      } catch {}
    }
    await running.catch(() => {})
    rmSync(directory, { recursive: true, force: true })
  }
}, 10000)
