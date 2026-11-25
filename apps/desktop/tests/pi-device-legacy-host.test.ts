// Mixed-version Pi host store inspection is deterministic and mocked; these tests never inspect
// or signal a live process.
import { describe, expect, test } from 'bun:test'
import { closeSync, mkdtempSync, openSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  confirmLegacyPiHosts,
  findLegacyPiHostCandidates,
  parseLoopbackPorts,
  lsofDiagnostics,
  parseLsofPids,
  parsePsLine,
  type LegacyHostCommand,
  type LegacyStoreInspection,
} from '../shell/src/pi-device/legacy-host'

const DATA_DIR = '/Users/me/Library/Application Support/Adea/components/pi-host/wsp_X'
const STORE = `${DATA_DIR}/control-plane.sqlite`
const BUNDLE = '/Applications/Adea.app/Contents/Resources/app/pi-host/pi-host.js'

type Proc = Readonly<{
  ppid?: number
  args?: string
  listen?: string
  psError?: boolean
  listenError?: boolean
}>

function fakeCommand(holders: Record<number, Proc>, calls: string[][] = []): LegacyHostCommand {
  return (argv) => {
    calls.push(argv)
    if (argv[0] === 'lsof' && argv.includes('--')) {
      const pids = Object.keys(holders)
      return pids.length
        ? { code: 0, stdout: pids.map((pid) => `p${pid}`).join('\n') + '\n' }
        : { code: 1, stdout: '' }
    }
    const pid = Number(argv[argv.indexOf('-p') + 1])
    const proc = holders[pid]
    if (!proc) return { code: 1, stdout: '' }
    if (argv[0] === 'ps') {
      if (proc.psError) return { code: 1, stdout: '', stderr: 'permission denied' }
      if (proc.ppid === undefined || !proc.args) return { code: 1, stdout: '' }
      return { code: 0, stdout: `${proc.ppid} ${proc.args}\n` }
    }
    if (argv[0] === 'lsof') {
      if (proc.listenError) return { code: 1, stdout: '', stderr: 'permission denied' }
      return proc.listen
        ? { code: 0, stdout: `p${pid}\n${proc.listen}\n` }
        : { code: 1, stdout: '' }
    }
    throw new Error(`unexpected ${argv.join(' ')}`)
  }
}

const legacyArgs = `/Applications/.Adea.app.framework-update/old/Contents/MacOS/bun ${BUNDLE.replace('/Applications/Adea.app', '/Applications/.Adea.app.framework-update/old')}`
const presentStore = () => 'present' as const
const holders = (inspection: LegacyStoreInspection) => {
  expect(inspection.status).toBe('holders')
  if (inspection.status !== 'holders') throw new Error(`expected holders; got ${inspection.status}`)
  return inspection.holders
}

describe('legacy Pi host store inspection', () => {
  test('finds an orphan holding this store, running the bundle and listening on loopback', async () => {
    const calls: string[][] = []
    const found = await findLegacyPiHostCandidates({
      dataDir: DATA_DIR,
      bundlePath: BUNDLE,
      platform: 'darwin',
      storePresence: presentStore,
      command: fakeCommand(
        { 86373: { ppid: 1, args: legacyArgs, listen: 'n127.0.0.1:3210' } },
        calls
      ),
    })
    expect(found).toEqual({
      status: 'holders',
      holders: [{ pid: 86373, relation: 'orphan', ports: [3210] }],
    })
    // The store is named exactly, after `--`, so a path is never read as an option.
    expect(calls[0]).toEqual(['lsof', '-w', '-n', '-P', '-F', 'p', '--', STORE])
  })

  test('identifies a host whose shell is still running as an active holder', async () => {
    const found = await findLegacyPiHostCandidates({
      dataDir: DATA_DIR,
      bundlePath: BUNDLE,
      platform: 'darwin',
      storePresence: presentStore,
      command: fakeCommand({
        43450: { ppid: 43412, args: legacyArgs, listen: 'n127.0.0.1:56909' },
      }),
    })
    expect(holders(found)).toEqual([{ pid: 43450, relation: 'active', ports: [] }])
  })

  test('keeps an unrecognized store holder as unknown instead of treating it as clear', async () => {
    const found = await findLegacyPiHostCandidates({
      dataDir: DATA_DIR,
      bundlePath: BUNDLE,
      platform: 'darwin',
      storePresence: presentStore,
      command: fakeCommand({
        500: {
          ppid: 1,
          args: `/usr/bin/sqlite3 ${STORE}`,
          listen: 'n127.0.0.1:4000',
        },
        501: {
          ppid: 1,
          args: '/usr/local/bin/bun /tmp/other-pi-host.js.bak',
          listen: 'n127.0.0.1:4001',
        },
      }),
    })
    expect(holders(found)).toEqual([
      { pid: 500, relation: 'unknown', ports: [] },
      { pid: 501, relation: 'unknown', ports: [] },
    ])
  })

  test('keeps exact-bundle orphans without a loopback listener but makes them ineligible to signal', async () => {
    const found = await findLegacyPiHostCandidates({
      dataDir: DATA_DIR,
      bundlePath: BUNDLE,
      platform: 'darwin',
      storePresence: presentStore,
      command: fakeCommand({
        600: { ppid: 1, args: legacyArgs, listen: 'n*:3210' },
        601: { ppid: 1, args: legacyArgs },
      }),
    })
    expect(holders(found)).toEqual([
      { pid: 600, relation: 'orphan', ports: [] },
      { pid: 601, relation: 'orphan', ports: [] },
    ])
  })

  test('keeps a holder unknown when ps or listener inspection is unreadable', async () => {
    const found = await findLegacyPiHostCandidates({
      dataDir: DATA_DIR,
      bundlePath: BUNDLE,
      platform: 'linux',
      storePresence: presentStore,
      command: fakeCommand({
        700: { psError: true },
        701: { ppid: 1, args: legacyArgs, listenError: true },
      }),
    })
    expect(holders(found)).toEqual([
      { pid: 700, relation: 'unknown', ports: [] },
      { pid: 701, relation: 'unknown', ports: [] },
    ])
  })

  test('keeps the current shell and explicitly accounted pids as unknown holders', async () => {
    const found = await findLegacyPiHostCandidates({
      dataDir: DATA_DIR,
      bundlePath: BUNDLE,
      platform: 'linux',
      storePresence: presentStore,
      excludePids: [999999],
      command: fakeCommand({ 999999: {}, [process.pid]: {} }),
    })
    const foundHolders = holders(found)
    expect(foundHolders).toHaveLength(2)
    expect(foundHolders).toEqual(
      expect.arrayContaining([
        { pid: 999999, relation: 'unknown', ports: [] },
        { pid: process.pid, relation: 'unknown', ports: [] },
      ])
    )
  })

  test('distinguishes a clear store from unsupported platforms and inspection failures', async () => {
    const calls: string[][] = []
    expect(
      await findLegacyPiHostCandidates({
        dataDir: DATA_DIR,
        bundlePath: BUNDLE,
        platform: 'darwin',
        storePresence: presentStore,
        command: fakeCommand({}, calls),
      })
    ).toEqual({ status: 'clear' })
    expect(
      await findLegacyPiHostCandidates({
        dataDir: DATA_DIR,
        bundlePath: BUNDLE,
        platform: 'win32',
        storePresence: presentStore,
        command: fakeCommand({}, calls),
      })
    ).toEqual({ status: 'unavailable', reason: 'unsupported_platform' })
    expect(calls).toHaveLength(1)
    expect(
      await findLegacyPiHostCandidates({
        dataDir: DATA_DIR,
        bundlePath: BUNDLE,
        platform: 'darwin',
        storePresence: presentStore,
        command: () => {
          throw new Error('ENOENT lsof')
        },
      })
    ).toEqual({ status: 'unavailable', reason: 'lsof_unavailable' })
    expect(
      await findLegacyPiHostCandidates({
        dataDir: DATA_DIR,
        bundlePath: BUNDLE,
        platform: 'darwin',
        storePresence: presentStore,
        command: () => ({ code: 1, stdout: '', stderr: 'permission denied' }),
      })
    ).toEqual({ status: 'unavailable', reason: 'lsof_failed' })
    expect(
      await findLegacyPiHostCandidates({
        dataDir: DATA_DIR,
        bundlePath: BUNDLE,
        platform: 'darwin',
        storePresence: presentStore,
        command: () => ({ code: 1, stdout: '\n' }),
      })
    ).toEqual({ status: 'unavailable', reason: 'lsof_failed' })
    expect(
      await findLegacyPiHostCandidates({
        dataDir: DATA_DIR,
        bundlePath: BUNDLE,
        platform: 'darwin',
        storePresence: presentStore,
        command: () => ({ code: 0, stdout: 'p100\nnot-a-pid-record\n' }),
      })
    ).toEqual({ status: 'unavailable', reason: 'lsof_failed' })
    expect(
      await findLegacyPiHostCandidates({
        dataDir: DATA_DIR,
        bundlePath: BUNDLE,
        platform: 'darwin',
        storePresence: presentStore,
        command: () => ({ code: 0, stdout: 'p100' }),
      })
    ).toEqual({ status: 'unavailable', reason: 'lsof_failed' })
    expect(
      await findLegacyPiHostCandidates({
        dataDir: DATA_DIR,
        bundlePath: BUNDLE,
        platform: 'darwin',
        storePresence: () => 'unavailable',
      })
    ).toEqual({ status: 'unavailable', reason: 'store_inspection_failed' })
  })

  test('lsof warnings about other file systems do not hold the store', async () => {
    // Seen on a Mac with Xcode's CoreDevice mount: every lsof run warns on stderr, exit 1, and no
    // process holds the store. It used to read as "lsof failed", so the Pi host never started.
    const warning =
      "lsof: WARNING: can't stat() devicefs file system /Users/me/Library/Developer/CoreDevice/DeviceFS\n      Output information may be incomplete.\n"
    const base = {
      dataDir: DATA_DIR,
      bundlePath: BUNDLE,
      platform: 'darwin' as const,
      storePresence: presentStore,
    }
    expect(
      await findLegacyPiHostCandidates({
        ...base,
        command: () => ({
          code: 1,
          stdout: '',
          stderr: "lsof: WARNING: can't stat() devicefs file system /x\n",
        }),
      })
    ).toEqual({ status: 'clear' })
    // A holder is still found when the listing also warns.
    expect(
      await findLegacyPiHostCandidates({
        ...base,
        command: (argv) =>
          argv.includes('--')
            ? {
                code: 0,
                stdout: 'p500\n',
                stderr: "lsof: WARNING: can't stat() devicefs file system /x\n",
              }
            : { code: 1, stdout: '' },
      })
    ).toEqual({ status: 'holders', holders: [{ pid: 500, relation: 'unknown', ports: [] }] })
    // The warning's follow-up line goes with it; any other diagnostic is kept.
    expect(lsofDiagnostics(warning)).toBe('')
    expect(lsofDiagnostics("lsof: WARNING: can't stat() x\n")).toBe('')
    expect(lsofDiagnostics(undefined)).toBe('')
    expect(lsofDiagnostics('lsof: status error on /nope: Permission denied\n')).toBe(
      'lsof: status error on /nope: Permission denied'
    )
  })

  test('an absent fresh store is clear without requiring platform handle enumeration', async () => {
    const calls: string[][] = []
    expect(
      await findLegacyPiHostCandidates({
        dataDir: DATA_DIR,
        bundlePath: BUNDLE,
        platform: 'win32',
        storePresence: () => 'absent',
        command: fakeCommand({}, calls),
      })
    ).toEqual({ status: 'clear' })
    expect(calls).toEqual([])
  })
})

describe('legacy Pi host store inspection on this machine', () => {
  test.skipIf(
    !Bun.which('lsof') || (process.platform !== 'darwin' && process.platform !== 'linux')
  )(
    'lists the store holders without holding the event loop while lsof walks the processes',
    async () => {
      const dataDir = mkdtempSync(join(tmpdir(), 'pi-legacy-'))
      const store = openSync(join(dataDir, 'control-plane.sqlite'), 'w')
      try {
        let ticks = 0
        const ticker = setInterval(() => (ticks += 1), 1)
        const inspection = findLegacyPiHostCandidates({ dataDir, bundlePath: BUNDLE })
        // Before: lsof ran with spawnSync, so the answer was ready before any timer could fire.
        expect(inspection).toBeInstanceOf(Promise)
        const found = await inspection
        clearInterval(ticker)
        expect(ticks).toBeGreaterThan(0)
        // This test process holds the store, and the shell's own pid is never signalable.
        expect(holders(found)).toContainEqual({ pid: process.pid, relation: 'unknown', ports: [] })
      } finally {
        closeSync(store)
        rmSync(dataDir, { recursive: true, force: true })
      }
    }
  )
})

describe('legacy Pi host confirmation', () => {
  const health = (answers: Record<number, unknown>) =>
    (async (url: string) => {
      const port = Number(/:(\d+)\/health$/.exec(String(url))?.[1])
      if (!(port in answers)) throw new Error('connection refused')
      return new Response(JSON.stringify(answers[port]))
    }) as unknown as typeof fetch

  test('only orphan loopback listeners with a health instance id can be confirmed', async () => {
    const confirmed = await confirmLegacyPiHosts(
      [
        { pid: 1001, relation: 'orphan', ports: [3210] },
        { pid: 1002, relation: 'orphan', ports: [3300] },
        { pid: 1003, relation: 'orphan', ports: [3400, 3401] },
        { pid: 1004, relation: 'active', ports: [3500] },
        { pid: 1005, relation: 'unknown', ports: [3600] },
      ],
      health({
        3210: { status: 'ok', metadata: { instanceId: 'dc0a3233-fc51-4cf8-afbd-d816f45c3ab5' } },
        3300: { status: 'ok' },
        3401: { status: 'ok', metadata: { instanceId: '25709278-fcdb-48af-a0b2-29265d27e822' } },
        3500: { status: 'ok', metadata: { instanceId: 'must-not-confirm-active' } },
        3600: { status: 'ok', metadata: { instanceId: 'must-not-confirm-unknown' } },
      })
    )
    expect(confirmed).toEqual([
      { pid: 1001, port: 3210, instanceId: 'dc0a3233-fc51-4cf8-afbd-d816f45c3ab5' },
      { pid: 1003, port: 3401, instanceId: '25709278-fcdb-48af-a0b2-29265d27e822' },
    ])
  })
})

describe('legacy Pi host parsers', () => {
  test('lsof pids, loopback listeners and ps lines', () => {
    expect(parseLsofPids('p86373\np43450\np1\n')).toEqual([86373, 43450, 1])
    expect(parseLsofPids('p123\nf9\np456\nfcwd\n')).toEqual([123, 456])
    expect(parseLsofPids('f9\np123\n')).toBeUndefined()
    expect(parseLsofPids('p123')).toBeUndefined()
    expect(parseLsofPids('p123\nnot-a-pid-record\n')).toBeUndefined()
    expect(parseLsofPids('p0\n')).toBeUndefined()
    expect(
      parseLoopbackPorts('p1\nn127.0.0.1:3210\nn[::1]:3211\nn*:80\nn10.0.0.2:9\nnlocalhost:99999\n')
    ).toEqual([3210, 3211])
    expect(parsePsLine('    1 /bun /app/pi-host.js\n')).toEqual({
      ppid: 1,
      args: '/bun /app/pi-host.js',
    })
    expect(parsePsLine('')).toBeUndefined()
  })
})
