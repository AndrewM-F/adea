// Mixed-version Pi host store inspection is deterministic and mocked; these tests never inspect
// or signal a live process.
import { describe, expect, test } from 'bun:test'
import {
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  confirmLegacyPiHosts,
  findLegacyPiHostCandidates,
  windowsDiagnostics,
  windowsPowerShell,
  windowsStoreHoldersScript,
  parseLoopbackPorts,
  lsofDiagnostics,
  parseLsofPids,
  parsePsLine,
  parseProcCmdline,
  parseProcStatPpid,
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
        platform: 'freebsd',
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

const WIN_DATA_DIR = String.raw`C:\Users\me\AppData\Local\Adea CLI\components\pi-host\wsp_X`
const WIN_BUNDLE = String.raw`C:\Program Files\Adea\pi-host\pi-host.js`
const WIN_POWERSHELL = String.raw`C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe`

type WindowsAnswer = Readonly<{ code: number; stdout: string; stderr?: string }> | 'throw'

function windowsInspection(
  answer: WindowsAnswer,
  calls: string[][] = [],
  systemRoot = 'C:\\Windows'
) {
  return findLegacyPiHostCandidates({
    dataDir: WIN_DATA_DIR,
    bundlePath: WIN_BUNDLE,
    platform: 'win32',
    systemRoot,
    storePresence: presentStore,
    command: (argv) => {
      calls.push(argv)
      if (answer === 'throw') throw new Error('spawn ENOENT')
      return answer
    },
  })
}

const decodedScript = (argv: string[]) =>
  Buffer.from(argv[argv.indexOf('-EncodedCommand') + 1]!, 'base64').toString('utf16le')

describe('Pi host store inspection on Windows', () => {
  test('an existing store nobody holds is clear, listed by the Restart Manager from System32', async () => {
    const calls: string[][] = []
    expect(await windowsInspection({ code: 0, stdout: '' }, calls)).toEqual({ status: 'clear' })
    expect(calls).toHaveLength(1)
    const argv = calls[0]!
    expect(argv.slice(0, 7)).toEqual([
      WIN_POWERSHELL,
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-EncodedCommand',
    ])
    expect(argv).toHaveLength(8)
    const script = decodedScript(argv)
    expect(script).toBe(windowsStoreHoldersScript(join(WIN_DATA_DIR, 'control-plane.sqlite')))
    expect(script).toContain('rstrtmgr.dll')
    expect(script).toContain('RmGetList')
  })

  test('every process holding the store blocks launch as an unknown, never-signalled holder', async () => {
    expect(await windowsInspection({ code: 0, stdout: 'p4242\r\np77\r\n' })).toEqual({
      status: 'holders',
      holders: [
        { pid: 4242, relation: 'unknown', ports: [] },
        { pid: 77, relation: 'unknown', ports: [] },
      ],
    })
    // The shell itself holding its store is a holder too, never clear.
    expect(await windowsInspection({ code: 0, stdout: `p${process.pid}\n` })).toEqual({
      status: 'holders',
      holders: [{ pid: process.pid, relation: 'unknown', ports: [] }],
    })
  })

  test('a failed, noisy, malformed or missing listing is unavailable, never clear', async () => {
    const failed = { status: 'unavailable', reason: 'restart_manager_failed' }
    expect(await windowsInspection({ code: 1, stdout: '' })).toEqual(failed)
    expect(await windowsInspection({ code: 0, stdout: '', stderr: 'Add-Type : blocked' })).toEqual(
      failed
    )
    expect(await windowsInspection({ code: 0, stdout: 'p4242' })).toEqual(failed)
    expect(await windowsInspection({ code: 0, stdout: 'clear\n' })).toEqual(failed)
    expect(await windowsInspection({ code: 0, stdout: 'p0\n' })).toEqual(failed)
    expect(await windowsInspection('throw')).toEqual({
      status: 'unavailable',
      reason: 'restart_manager_unavailable',
    })
  })

  test('progress-only CLIXML on stderr is not a diagnostic; an error record is', async () => {
    const progress =
      '#< CLIXML\r\n<Objs Version="1.1.0.1" xmlns="http://schemas.microsoft.com/powershell/2004/04"><Obj S="progress" RefId="0"><TN RefId="0"><T>System.Management.Automation.PSCustomObject</T></TN><MS><I64 N="SourceId">1</I64><PR N="Record"><AV>Preparing modules for first use.</AV></PR></MS></Obj></Objs>'
    const error =
      '#< CLIXML\r\n<Objs Version="1.1.0.1" xmlns="http://schemas.microsoft.com/powershell/2004/04"><S S="Error">Add-Type : blocked_x000D__x000A_</S></Objs>'
    expect(windowsDiagnostics(progress)).toBe('')
    expect(windowsDiagnostics('#< CLIXML\r\n')).toBe('')
    expect(windowsDiagnostics(error)).not.toBe('')
    expect(windowsDiagnostics('#< CLIXML\r\n<Objs>')).not.toBe('')
    expect(windowsDiagnostics('Access is denied.')).toBe('Access is denied.')
    expect(await windowsInspection({ code: 0, stdout: '', stderr: progress })).toEqual({
      status: 'clear',
    })
    expect(await windowsInspection({ code: 0, stdout: '', stderr: error })).toEqual({
      status: 'unavailable',
      reason: 'restart_manager_failed',
    })
  })

  test('without an absolute SystemRoot nothing runs and the store is not clear', async () => {
    for (const root of ['', 'Windows', '\\\\server\\share', 'C:\\Windows\nX']) {
      const calls: string[][] = []
      expect(await windowsInspection({ code: 0, stdout: '' }, calls, root)).toEqual({
        status: 'unavailable',
        reason: 'restart_manager_unavailable',
      })
      expect(calls).toEqual([])
    }
    expect(windowsPowerShell('D:\\WINNT')).toBe(
      String.raw`D:\WINNT\System32\WindowsPowerShell\v1.0\powershell.exe`
    )
  })

  test('the store path reaches PowerShell only as base64, whatever characters it holds', () => {
    const store = 'C:\\Users\\o\'brien "$(calc)" `n; & del\\control-plane.sqlite'
    const script = windowsStoreHoldersScript(store)
    expect(script).not.toContain(store)
    expect(script).not.toContain("o'brien")
    expect(script).not.toContain('$(calc)')
    expect(script).toContain(Buffer.from(store, 'utf16le').toString('base64'))
    // The here-string that carries the C# must close on its own line.
    expect(script).toMatch(/\n'@\n/)
  })
})

type FakeProc = Readonly<{
  fds?: Readonly<Record<string, string>>
  ppid?: number
  cmdline?: string[]
  tcp?: string
}>

/** A procfs-shaped tree: fd entries are symlinks, as /proc/<pid>/fd/<n> are. */
function fakeProc(root: string, procs: Readonly<Record<number, FakeProc>>) {
  for (const [pid, proc] of Object.entries(procs)) {
    const dir = join(root, pid)
    mkdirSync(dir, { recursive: true })
    if (proc.fds) {
      mkdirSync(join(dir, 'fd'))
      for (const [fd, target] of Object.entries(proc.fds)) symlinkSync(target, join(dir, 'fd', fd))
    }
    if (proc.ppid !== undefined)
      writeFileSync(join(dir, 'stat'), `${pid} (b u n) S ${proc.ppid} ${pid} ${pid} 0 -1\n`)
    if (proc.cmdline) writeFileSync(join(dir, 'cmdline'), proc.cmdline.join('\0') + '\0')
    if (proc.tcp !== undefined) {
      mkdirSync(join(dir, 'net'))
      writeFileSync(join(dir, 'net', 'tcp'), proc.tcp)
    }
  }
}

const TCP_HEADER =
  '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n'
// 127.0.0.1:3210 listening on socket inode 5555, and 0.0.0.0:22 on another process's socket.
const TCP_LISTEN =
  TCP_HEADER +
  '   0: 0100007F:0C8A 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 5555 1 0 100 0 0 10 0\n' +
  '   1: 00000000:0016 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 7777 1 0 100 0 0 10 0\n'

describe('Pi host store inspection on Linux without lsof', () => {
  const noLsof: LegacyHostCommand = (argv) => {
    if (argv[0] === 'lsof') throw new Error('spawn lsof ENOENT')
    throw new Error(`unexpected ${argv.join(' ')}`)
  }

  function procFixture(procs: (store: string, decoy: string) => Record<number, FakeProc>) {
    const scratch = mkdtempSync(join(tmpdir(), 'pi-proc-'))
    const dataDir = join(scratch, 'data')
    mkdirSync(dataDir)
    const store = join(dataDir, 'control-plane.sqlite')
    writeFileSync(store, '')
    // Another workspace's store: same file name, different inode, never this store's holder.
    const decoy = join(scratch, 'other', 'control-plane.sqlite')
    mkdirSync(join(scratch, 'other'))
    writeFileSync(decoy, '')
    const procRoot = join(scratch, 'proc')
    mkdirSync(procRoot)
    fakeProc(procRoot, procs(store, decoy))
    return {
      inspect: (command: LegacyHostCommand = noLsof, platform: NodeJS.Platform = 'linux') =>
        findLegacyPiHostCandidates({ dataDir, bundlePath: BUNDLE, procRoot, command, platform }),
      cleanup: () => rmSync(scratch, { recursive: true, force: true }),
    }
  }

  test('reads holders, their parents, commands and loopback listeners from /proc', async () => {
    const bundleArgs = ['/opt/adea/bun', BUNDLE]
    const fixture = procFixture((store, decoy) => ({
      101: {
        fds: { '3': store, '4': 'socket:[5555]', '5': '/dev/null' },
        ppid: 1,
        cmdline: bundleArgs,
        tcp: TCP_LISTEN,
      },
      202: { fds: { '7': store }, ppid: 4242, cmdline: bundleArgs, tcp: TCP_LISTEN },
      303: { fds: { '3': store }, ppid: 1, cmdline: ['sqlite3', store] },
      404: { fds: { '3': decoy }, ppid: 1, cmdline: bundleArgs },
      // An orphan host with no listener of its own (7777 is another process's socket).
      505: {
        fds: { '3': store, '4': 'socket:[9999]' },
        ppid: 1,
        cmdline: bundleArgs,
        tcp: TCP_LISTEN,
      },
      // A process that exited mid-scan, or another user's, has no readable fd directory.
      606: { ppid: 1, cmdline: bundleArgs },
    }))
    try {
      const found = holders(await fixture.inspect())
      expect(found.toSorted((a, b) => a.pid - b.pid)).toEqual([
        { pid: 101, relation: 'orphan', ports: [3210] },
        { pid: 202, relation: 'active', ports: [] },
        { pid: 303, relation: 'unknown', ports: [] },
        { pid: 505, relation: 'orphan', ports: [] },
      ])
    } finally {
      fixture.cleanup()
    }
  })

  test('a store no process holds is clear, and an unreadable /proc is never clear', async () => {
    const fixture = procFixture((_store, decoy) => ({ 101: { fds: { '3': decoy } } }))
    try {
      expect(await fixture.inspect()).toEqual({ status: 'clear' })
    } finally {
      fixture.cleanup()
    }
    const dataDir = mkdtempSync(join(tmpdir(), 'pi-proc-'))
    writeFileSync(join(dataDir, 'control-plane.sqlite'), '')
    try {
      for (const procRoot of [join(dataDir, 'missing'), dataDir]) {
        expect(
          await findLegacyPiHostCandidates({
            dataDir,
            bundlePath: BUNDLE,
            procRoot,
            command: noLsof,
            platform: 'linux',
          })
        ).toEqual({ status: 'unavailable', reason: 'proc_unavailable' })
      }
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  test('lsof stays the listing where it is installed, and macOS still needs it', async () => {
    const fixture = procFixture((store) => ({
      101: { fds: { '3': store }, ppid: 1, cmdline: ['x'] },
    }))
    try {
      // lsof answers: /proc is never read.
      expect(await fixture.inspect(fakeCommand({}))).toEqual({ status: 'clear' })
      expect(await fixture.inspect(noLsof, 'darwin')).toEqual({
        status: 'unavailable',
        reason: 'lsof_unavailable',
      })
    } finally {
      fixture.cleanup()
    }
  })

  test.skipIf(process.platform !== 'linux')(
    'finds this process holding a real store through the real /proc',
    async () => {
      const dataDir = mkdtempSync(join(tmpdir(), 'pi-proc-live-'))
      const store = openSync(join(dataDir, 'control-plane.sqlite'), 'w')
      try {
        const found = await findLegacyPiHostCandidates({
          dataDir,
          bundlePath: BUNDLE,
          command: noLsof,
        })
        expect(holders(found)).toContainEqual({ pid: process.pid, relation: 'unknown', ports: [] })
      } finally {
        closeSync(store)
        rmSync(dataDir, { recursive: true, force: true })
      }
    }
  )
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
    expect(parseProcStatPpid('86373 (bun (pi) host) S 1 86373 86373 0 -1')).toBe(1)
    expect(parseProcStatPpid('garbage')).toBeUndefined()
    expect(parseProcCmdline('/bun\0/app/pi-host.js\0')).toBe('/bun /app/pi-host.js')
    expect(parseProcCmdline('')).toBeUndefined()
  })
})
