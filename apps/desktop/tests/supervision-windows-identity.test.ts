import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { createProcessAdapter } from '../shell/src/supervision/process-adapter'
import {
  observeWindowsProcessIdentity,
  parseWindowsProcessIdentity,
} from '../shell/src/supervision/windows-process-identity'
import { createSupervisor } from '../shell/src/supervision/supervisor'
import type { ComponentManifest } from '../shell/src/supervision/component-manifest'

const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
const systemRoot = process.env.SystemRoot
const mocks: Array<{ mockRestore(): void }> = []
afterEach(() => {
  for (const mock of mocks.splice(0)) mock.mockRestore()
  Object.defineProperty(process, 'platform', platform)
  if (systemRoot === undefined) delete process.env.SystemRoot
  else process.env.SystemRoot = systemRoot
})

const row = {
  processId: 1234,
  startTicks: '639293625123456780',
  executablePath: 'C:\\Program Files\\Cortána\\cortana.exe',
}
function windows() {
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' })
  process.env.SystemRoot = 'C:\\Windows'
}
function response(stdout: string, exitCode = 0) {
  return {
    stdout: new Response(stdout).body!,
    exited: Promise.resolve(exitCode),
    signalCode: null,
    kill: () => undefined,
  } as unknown as Bun.Subprocess
}
const isQuery = (argv: unknown) => Array.isArray(argv) && String(argv[0]).endsWith('powershell.exe')
function query(stdout = JSON.stringify(row), exitCode = 0) {
  windows()
  const mock = spyOn(Bun, 'spawn').mockImplementation(() => response(stdout, exitCode))
  mocks.push(mock)
  return mock
}

const manifest: ComponentManifest = {
  schemaVersion: 1,
  components: [
    {
      id: 'cortana',
      product: 'Cortana',
      version: '1.0.0',
      platform: 'win32',
      arch: 'x64',
      digestSha256: 'a'.repeat(64),
      signature: 'c2ln',
      compatibility: { minAppVersion: '0.1.0', maxAppVersion: '99.0.0' },
      installLocation: 'addons/cortana/bin/cortana.exe',
      installKind: 'managed-data-dir',
      dataLocation: 'addons/cortana',
      startupPhase: 0,
      dependsOn: [],
      healthProbe: { kind: 'process', intervalMs: 15000, unhealthyAfterMs: 45000 },
      protocol: null,
      rollbackTargetVersion: null,
      required: false,
    },
  ],
}

function lifecycle(mode: 'term' | 'kill-only' = 'term') {
  windows()
  let current: typeof row | null = null
  let broken = false
  let nextPid = 1233
  const signals: Array<{ pid: number; signal: string | number | undefined }> = []
  const launches: unknown[] = []
  const spawn = spyOn(Bun, 'spawn').mockImplementation(((argv: unknown) => {
    if (isQuery(argv)) {
      if (broken) throw new Error('CIM unavailable')
      return response(JSON.stringify(current))
    }
    launches.push(argv)
    current = { ...row, processId: ++nextPid }
    return {
      pid: nextPid,
      kill: () => {
        current = null
      },
    } as Bun.Subprocess
  }) as unknown as typeof Bun.spawn)
  const kill = spyOn(process, 'kill').mockImplementation((pid, signal) => {
    signals.push({ pid, signal })
    if (mode === 'term' || signal === 'SIGKILL') current = null
    return true
  })
  mocks.push(spawn, kill)
  const adapter = createProcessAdapter({ cortana: { argv: [row.executablePath, 'serve'] } })
  const supervisor = createSupervisor({ manifest, adapter, stopGraceMs: 0, killGraceMs: 0 })
  return {
    supervisor,
    launches,
    signals,
    rekey() {
      current = { ...row, startTicks: '639293625123456790' }
    },
    swap() {
      current = { ...row, executablePath: 'C:\\Other\\cortana.exe' }
    },
    breakProbe() {
      broken = true
    },
  }
}

describe('Windows process identity', () => {
  test('preserves creation ticks and Unicode executable path without inventing a process group', () => {
    expect(parseWindowsProcessIdentity(JSON.stringify(row), 1234)).toEqual({
      pid: 1234,
      pidStartIdentity: 'win32:639293625123456780',
      executableIdentity: row.executablePath,
    })
    expect(
      parseWindowsProcessIdentity(
        JSON.stringify({ ...row, executablePath: '\\\\server\\share\\cortana.exe' }),
        1234
      )?.executableIdentity
    ).toBe('\\\\server\\share\\cortana.exe')
  })
  test('rejects mismatched PID, missing identity, arrays, malformed JSON and relative paths', () => {
    for (const value of [
      null,
      [],
      {},
      { ...row, processId: 9 },
      { ...row, startTicks: 123 },
      { ...row, startTicks: '0' },
      { ...row, startTicks: '1e18' },
      { ...row, executablePath: 'cortana.exe' },
      { ...row, executablePath: '\\cortana.exe' },
      { ...row, executablePath: 'C:\\bad\npath.exe' },
    ])
      expect(parseWindowsProcessIdentity(JSON.stringify(value), 1234)).toBeNull()
    expect(parseWindowsProcessIdentity('warning\n{}', 1234)).toBeNull()
  })
  test('uses bounded no-profile PowerShell with only a validated numeric PID in the script', async () => {
    const mock = query()
    expect((await observeWindowsProcessIdentity(1234))?.pidStartIdentity).toBe(
      `win32:${row.startTicks}`
    )
    const [argv, options] = mock.mock.calls[0] as unknown as [string[], Record<string, unknown>]
    expect(argv.slice(0, 5)).toEqual([
      'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-Command',
    ])
    expect(argv[5]).toContain("-Filter 'ProcessId = 1234'")
    expect(argv[5]).toContain('OutputEncoding')
    expect(argv[5]).not.toContain(row.executablePath)
    expect(options).toMatchObject({ timeout: 2000, windowsHide: true })
    for (const pid of [0, -1, 1.5, NaN, Infinity, 0x100000000])
      await expect(observeWindowsProcessIdentity(pid)).rejects.toThrow('invalid Windows process ID')
    expect(mock).toHaveBeenCalledTimes(1)
  })
  test('only successful explicit absence counts as gone', async () => {
    const mock = query('null')
    expect(await observeWindowsProcessIdentity(1234)).toBeNull()
    for (const [stdout, exitCode] of [
      ['', 0],
      ['null', 1],
      [JSON.stringify(row), 1],
      ['{}', 0],
    ] as const) {
      mock.mockImplementation(() => response(stdout, exitCode))
      await expect(observeWindowsProcessIdentity(1234)).rejects.toThrow(
        'Windows process identity is unavailable'
      )
    }
    mock.mockImplementation(() => {
      throw new Error('timeout or missing executable')
    })
    await expect(observeWindowsProcessIdentity(1234)).rejects.toThrow(
      'Windows process identity is unavailable'
    )
    // An answer larger than the bound is no answer.
    mock.mockImplementation(() => response('x'.repeat(65 * 1024)))
    await expect(observeWindowsProcessIdentity(1234)).rejects.toThrow(
      'Windows process identity is unavailable'
    )
  })
  test('stops and restarts through the real adapter and supervisor with Windows OS seams', async () => {
    const fixture = lifecycle()
    expect(
      (await fixture.supervisor.start({ componentId: 'cortana', idempotencyKey: 'start' })).ok
    ).toBe(true)
    expect((await fixture.supervisor.restart('cortana')).ok).toBe(true)
    expect(fixture.launches).toHaveLength(2)
    expect(fixture.signals).toEqual([{ pid: 1234, signal: 'SIGTERM' }])
    const confirmation = fixture.supervisor.requestStop('cortana')
    if (!confirmation.ok) throw new Error('confirmation unavailable')
    expect(
      (
        await fixture.supervisor.stop('cortana', {
          confirmationId: confirmation.value.confirmationId,
        })
      ).ok
    ).toBe(true)
    expect(fixture.signals[1]).toEqual({ pid: 1235, signal: 'SIGTERM' })
  })
  test('escalates only the still-owned process and observes exit before replacement', async () => {
    const fixture = lifecycle('kill-only')
    await fixture.supervisor.start({ componentId: 'cortana', idempotencyKey: 'start' })
    expect((await fixture.supervisor.restart('cortana')).ok).toBe(true)
    expect(fixture.signals).toEqual([
      { pid: 1234, signal: 'SIGTERM' },
      { pid: 1234, signal: 'SIGKILL' },
    ])
    expect(fixture.launches).toHaveLength(2)
  })
  test('refuses to signal or restart a reused PID or replaced executable', async () => {
    for (const mutation of ['rekey', 'swap'] as const) {
      const fixture = lifecycle()
      await fixture.supervisor.start({ componentId: 'cortana', idempotencyKey: mutation })
      fixture[mutation]()
      expect(await fixture.supervisor.restart('cortana')).toMatchObject({
        ok: false,
        code: 'ownership_unproven',
      })
      expect(fixture.signals).toHaveLength(0)
      expect(fixture.launches).toHaveLength(1)
      for (const mock of mocks.splice(0)) mock.mockRestore()
    }
  })
  test('spawn observation failure tears down only the newly spawned child', async () => {
    windows()
    const killed: number[] = []
    const spawn = spyOn(Bun, 'spawn').mockImplementation(((argv: unknown) =>
      isQuery(argv)
        ? response('{}')
        : ({
            pid: 1234,
            kill: (signal: number) => {
              killed.push(signal)
            },
          } as unknown as Bun.Subprocess)) as unknown as typeof Bun.spawn)
    mocks.push(spawn)
    const adapter = createProcessAdapter({ cortana: { argv: [row.executablePath] } })
    await expect(adapter.spawn(manifest.components[0]!, 1)).rejects.toThrow(
      'Windows process identity is unavailable'
    )
    expect(killed).toEqual([9])
  })
  test('invalid SystemRoot cannot redirect the observer through PATH', async () => {
    const probe = query()
    process.env.SystemRoot = 'relative-directory'
    await expect(observeWindowsProcessIdentity(1234)).rejects.toThrow('absolute SystemRoot')
    expect(probe).not.toHaveBeenCalled()
  })
  test('query failure cannot retire the launch or spawn a replacement', async () => {
    const fixture = lifecycle()
    await fixture.supervisor.start({ componentId: 'cortana', idempotencyKey: 'start' })
    fixture.breakProbe()
    await expect(fixture.supervisor.restart('cortana')).rejects.toThrow(
      'Windows process identity is unavailable'
    )
    expect(fixture.launches).toHaveLength(1)
    expect(fixture.signals).toHaveLength(0)
    expect(fixture.supervisor.snapshot().components[0]?.launch?.identity.pid).toBe(1234)
  })
})
