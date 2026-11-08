// Orphaned Pi hosts from builds before the owner record (adea #1961): only a process that holds
// this exact store, has lost its shell, runs the Pi host bundle and answers /health qualifies.
import { describe, expect, test } from 'bun:test'

import {
  confirmLegacyPiHosts,
  findLegacyPiHostCandidates,
  parseLoopbackPorts,
  parseLsofPids,
  parsePsLine,
  type LegacyHostCommand,
} from '../shell/src/pi-device/legacy-host'

const DATA_DIR = '/Users/me/Library/Application Support/Adea/components/pi-host/wsp_X'
const BUNDLE = '/Applications/Adea.app/Contents/Resources/app/pi-host/pi-host.js'

type Proc = { ppid: number; args: string; listen?: string }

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
    if (argv[0] === 'ps') return { code: 0, stdout: `${proc.ppid} ${proc.args}\n` }
    if (argv[0] === 'lsof')
      return proc.listen
        ? { code: 0, stdout: `p${pid}\n${proc.listen}\n` }
        : { code: 1, stdout: '' }
    throw new Error(`unexpected ${argv.join(' ')}`)
  }
}

const legacyArgs = `/Applications/.Adea.app.framework-update/old/Contents/MacOS/bun ${BUNDLE.replace('/Applications/Adea.app', '/Applications/.Adea.app.framework-update/old')}`

describe('legacy Pi host candidates', () => {
  test('finds an orphan holding the store that runs the bundle and listens on loopback', () => {
    const calls: string[][] = []
    const found = findLegacyPiHostCandidates({
      dataDir: DATA_DIR,
      bundlePath: BUNDLE,
      platform: 'darwin',
      command: fakeCommand(
        { 86373: { ppid: 1, args: legacyArgs, listen: 'n127.0.0.1:3210' } },
        calls
      ),
    })
    expect(found).toEqual([{ pid: 86373, ports: [3210] }])
    // The store is named exactly, after `--`, so a path is never read as an option.
    expect(calls[0]).toEqual([
      'lsof',
      '-n',
      '-P',
      '-F',
      'p',
      '--',
      `${DATA_DIR}/control-plane.sqlite`,
    ])
  })

  test('leaves alone a host whose shell is still running', () => {
    const found = findLegacyPiHostCandidates({
      dataDir: DATA_DIR,
      bundlePath: BUNDLE,
      platform: 'darwin',
      command: fakeCommand({
        43450: { ppid: 43412, args: legacyArgs, listen: 'n127.0.0.1:56909' },
      }),
    })
    expect(found).toEqual([])
  })

  test('leaves alone any other process holding the store (sqlite3, a backup, an editor)', () => {
    const found = findLegacyPiHostCandidates({
      dataDir: DATA_DIR,
      bundlePath: BUNDLE,
      platform: 'darwin',
      command: fakeCommand({
        500: {
          ppid: 1,
          args: `/usr/bin/sqlite3 ${DATA_DIR}/control-plane.sqlite`,
          listen: 'n127.0.0.1:4000',
        },
        501: {
          ppid: 1,
          args: '/usr/local/bin/bun /tmp/other-pi-host.js.bak',
          listen: 'n127.0.0.1:4001',
        },
      }),
    })
    expect(found).toEqual([])
  })

  test('leaves alone an orphan that listens only off loopback, or not at all', () => {
    const found = findLegacyPiHostCandidates({
      dataDir: DATA_DIR,
      bundlePath: BUNDLE,
      platform: 'darwin',
      command: fakeCommand({
        600: { ppid: 1, args: legacyArgs, listen: 'n*:3210' },
        601: { ppid: 1, args: legacyArgs },
      }),
    })
    expect(found).toEqual([])
  })

  test('skips processes the shell accounts for, and the shell itself', () => {
    const found = findLegacyPiHostCandidates({
      dataDir: DATA_DIR,
      bundlePath: BUNDLE,
      platform: 'linux',
      excludePids: [86373],
      command: fakeCommand({ 86373: { ppid: 1, args: legacyArgs, listen: 'n127.0.0.1:3210' } }),
    })
    expect(found).toEqual([])
  })

  test('does nothing when nothing holds the store, lsof is missing, or on Windows', () => {
    expect(
      findLegacyPiHostCandidates({
        dataDir: DATA_DIR,
        bundlePath: BUNDLE,
        platform: 'darwin',
        command: fakeCommand({}),
      })
    ).toEqual([])
    expect(
      findLegacyPiHostCandidates({
        dataDir: DATA_DIR,
        bundlePath: BUNDLE,
        platform: 'darwin',
        command: () => {
          throw new Error('ENOENT lsof')
        },
      })
    ).toEqual([])
    const calls: string[][] = []
    expect(
      findLegacyPiHostCandidates({
        dataDir: DATA_DIR,
        bundlePath: BUNDLE,
        platform: 'win32',
        command: fakeCommand({}, calls),
      })
    ).toEqual([])
    expect(calls).toEqual([])
  })
})

describe('legacy Pi host confirmation', () => {
  const health = (answers: Record<number, unknown>) =>
    (async (url: string) => {
      const port = Number(/:(\d+)\/health$/.exec(String(url))?.[1])
      if (!(port in answers)) throw new Error('connection refused')
      return new Response(JSON.stringify(answers[port]))
    }) as unknown as typeof fetch

  test('keeps a candidate only when its port answers /health with an instance id', async () => {
    const confirmed = await confirmLegacyPiHosts(
      [
        { pid: 1001, ports: [3210] },
        { pid: 1002, ports: [3300] },
        { pid: 1003, ports: [3400, 3401] },
      ],
      health({
        3210: { status: 'ok', metadata: { instanceId: 'dc0a3233-fc51-4cf8-afbd-d816f45c3ab5' } },
        3300: { status: 'ok' },
        3401: { status: 'ok', metadata: { instanceId: '25709278-fcdb-48af-a0b2-29265d27e822' } },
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
    expect(parseLsofPids('p86373\nf12\np43450\np1\npx\n')).toEqual([86373, 43450])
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
