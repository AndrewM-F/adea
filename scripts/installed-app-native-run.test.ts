// The native half of the installed-application acceptance lane, with every
// operating-system effect scripted.
//
// Nothing here installs a bundle, registers it with LaunchServices, launches
// the installed application or opens a URL. The module's `NativeTools` are
// replaced by a script that records the commands it was asked to run and
// answers from a table, and the application is a fake process that writes the
// text a real one would write to its log. The sequencing, the rows, the
// teardown and the entry point's bookkeeping are the shipped code.
//
// The isolation registry is not touched: the entry point's run goes through
// the same gate as production and, with the registry empty, stops at the
// pending rows.
//
// What these cases pin:
//   - every command the lane runs is named, scoped to the disposable install
//     root, and reported through the tools rather than run directly;
//   - a row passes only on the observation that proves it, and each failure
//     mode is recorded against its own row;
//   - every launch is finalized before the verdict, and a stop that fails is
//     counted;
//   - the entry point installs, runs under the gate, removes only the
//     directory it created, and returns an exit code instead of exiting.
import { afterEach, describe, expect, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  createLogFailureLedger,
  INSTALLED_APP_ORIGIN,
  resolveAcceptanceProfile,
  SUPPORTED_ISOLATION_CONTRACTS,
  type AcceptanceCheck,
  type AcceptanceProfile,
  type IsolationEvidence,
  type RunningApp,
} from './installed-app/installed-app-acceptance'
import {
  assertRealToolsAdmitted,
  deregisterFromLaunchServices,
  directoryMode,
  fetchFromInstalledApp,
  installBundle,
  installedAppAnswers,
  installedApplicationPeers,
  launchInstalledApp,
  LSREGISTER,
  realNativeTools,
  registeredCopiesOf,
  registerWithLaunchServices,
  runLaunchedAcceptance,
  runAdmittedNativeEntry,
  runNativeAcceptanceEntry,
  stopInstalledProcesses,
  waitFor,
  type ChildHandle,
  type FetchResponse,
  type NativeTools,
  type SyncOptions,
  type SyncResult,
} from './installed-app/installed-app-native-run'

const scratch: string[] = []
function scratchDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), 'adea-native-run-'))
  scratch.push(directory)
  return directory
}
afterEach(() => {
  for (const directory of scratch.splice(0)) rmSync(directory, { force: true, recursive: true })
})

type Command = Readonly<{ command: string; args: readonly string[]; options?: SyncOptions }>

type ToolScript = {
  /** Answers for `runSync`, by command. Unlisted commands report success with no output. */
  sync?: (command: Command) => SyncResult
  /** Answers for `fetch`, by URL. */
  fetch?: (url: string) => FetchResponse | Promise<FetchResponse>
  /** The process `startChild` returns. */
  child?: () => ChildHandle
}

/** A scripted set of tools, a fake clock that only sleep advances, and the commands seen. */
function scriptedTools(script: ToolScript = {}) {
  let clock = 1_000_000
  const commands: Command[] = []
  const fetched: string[] = []
  const slept: number[] = []
  const tools: NativeTools = {
    runSync: (command, args, options) => {
      const entry = { command, args, options }
      commands.push(entry)
      return script.sync?.(entry) ?? { status: 0, stdout: null }
    },
    startChild: () => {
      if (!script.child) throw new Error('no process was scripted')
      return script.child()
    },
    fetch: async (url) => {
      fetched.push(url)
      if (!script.fetch) throw new Error('connection refused')
      return script.fetch(url)
    },
    sleep: async (ms) => {
      slept.push(ms)
      clock += ms
    },
    now: () => clock,
  }
  return { tools, commands, fetched, slept }
}

const response = (status: number, body = ''): FetchResponse => ({
  ok: status >= 200 && status < 300,
  status,
  text: async () => body,
})

/** A fake application process: it exits and ends its streams when it is signalled. */
function fakeChild(options: { exitsOnSignal?: boolean } = {}) {
  const stdout = Object.assign(new EventEmitter(), { readableEnded: false, destroyed: false })
  const stderr = Object.assign(new EventEmitter(), { readableEnded: false, destroyed: false })
  const signals: string[] = []
  const child = Object.assign(new EventEmitter(), {
    pid: 4242,
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    stdout,
    stderr,
    kill(signal: 'SIGTERM') {
      signals.push(signal)
      if (options.exitsOnSignal === false) return true
      child.exitCode = 0
      child.emit('exit')
      for (const stream of [stdout, stderr]) {
        stream.readableEnded = true
        stream.emit('end')
      }
      return true
    },
  })
  return { child: child as unknown as ChildHandle, stdout, stderr, signals }
}

/** The disposable profile a run would use, with the state directory the app would write. */
function profileWithState(mode = 0o700): AcceptanceProfile {
  const profile = resolveAcceptanceProfile(scratchDirectory())
  mkdirSync(join(profile.data, 'dev-runtime'), { recursive: true })
  chmodSync(join(profile.data, 'dev-runtime'), mode)
  return profile
}

describe('waiting is bounded, and a timeout is a failure', () => {
  test('returns true as soon as the probe does', async () => {
    const { tools, slept } = scriptedTools()
    let attempts = 0
    const found = await waitFor(async () => ++attempts === 3, 60_000, 'a thing', tools)
    expect(found).toBe(true)
    expect(attempts).toBe(3)
    expect(slept).toEqual([500, 500])
  })

  test('a probe that throws is treated as not ready yet', async () => {
    const { tools } = scriptedTools()
    let attempts = 0
    const found = await waitFor(
      async () => {
        attempts += 1
        if (attempts < 2) throw new Error('refused')
        return true
      },
      60_000,
      'a thing',
      tools
    )
    expect(found).toBe(true)
  })

  test('gives up at the bound and says what it was waiting for', async () => {
    const { tools, slept } = scriptedTools()
    const found = await waitFor(async () => false, 2_000, 'the thing to happen', tools)
    expect(found).toBe(false)
    expect(slept).toEqual([500, 500, 500, 500])
  })
})

describe('a directory mode is read as the owner sees it', () => {
  test('reports the permission bits, and null for a path that is not there', () => {
    const directory = scratchDirectory()
    chmodSync(directory, 0o700)
    expect(directoryMode(directory)).toBe('700')
    expect(directoryMode(join(directory, 'absent'))).toBeNull()
  })
})

describe('the install copies the bundle into the disposable root only', () => {
  test('runs ditto between the candidate and the installed copy', () => {
    const profile = resolveAcceptanceProfile(scratchDirectory())
    const { tools, commands } = scriptedTools({
      sync: () => {
        mkdirSync(profile.installedApp, { recursive: true })
        return { status: 0, stdout: null }
      },
    })
    installBundle('/candidate/Adea-dev.app', profile, tools)
    expect(commands).toEqual([
      {
        command: '/usr/bin/ditto',
        args: ['/candidate/Adea-dev.app', profile.installedApp],
        options: { stdio: 'inherit' },
      },
    ])
    expect(existsSync(profile.installRoot)).toBe(true)
  })

  test('a copy that fails is an error naming where it should have been', () => {
    const profile = resolveAcceptanceProfile(scratchDirectory())
    const { tools } = scriptedTools({ sync: () => ({ status: 1, stdout: null }) })
    expect(() => installBundle('/candidate/Adea-dev.app', profile, tools)).toThrow(
      `the candidate bundle was not installed at ${profile.installedApp}`
    )
  })

  test('a copy that reports success but left nothing behind is an error too', () => {
    const profile = resolveAcceptanceProfile(scratchDirectory())
    const { tools } = scriptedTools({ sync: () => ({ status: 0, stdout: null }) })
    expect(() => installBundle('/candidate/Adea-dev.app', profile, tools)).toThrow(
      'was not installed'
    )
  })
})

describe('the LaunchServices registration is explicit and reversible', () => {
  test('registers and deregisters exactly the installed copy', () => {
    const { tools, commands } = scriptedTools({ sync: () => ({ status: 0, stdout: '' }) })
    expect(registerWithLaunchServices('/run/Applications/Adea-dev.app', tools)).toBe(true)
    deregisterFromLaunchServices('/run/Applications/Adea-dev.app', tools)
    expect(commands).toEqual([
      {
        command: LSREGISTER,
        args: ['-f', '/run/Applications/Adea-dev.app'],
        options: { capture: true },
      },
      {
        command: LSREGISTER,
        args: ['-u', '/run/Applications/Adea-dev.app'],
        options: { stdio: 'ignore' },
      },
    ])
  })

  test('a registration that fails is reported as false', () => {
    const { tools } = scriptedTools({ sync: () => ({ status: 1, stdout: null }) })
    expect(registerWithLaunchServices('/run/Applications/Adea-dev.app', tools)).toBe(false)
  })

  test('stopping is scoped to the disposable path, never the bundle identifier', () => {
    const { tools, commands } = scriptedTools()
    stopInstalledProcesses('/run/Applications/Adea-dev.app', tools)
    expect(commands).toEqual([
      {
        command: '/usr/bin/pkill',
        args: ['-f', '/run/Applications/Adea-dev.app'],
        options: { stdio: 'ignore' },
      },
    ])
  })
})

describe('the registered copies come from the LaunchServices dump', () => {
  const dump = [
    'header',
    'bundle id: 1',
    'identifier:      dev.adea.desktop',
    'path:            /Users/operator/build/Adea-dev.app (0x1a)',
    'bundle id: 2',
    'identifier:      dev.other.app',
    'path:            /Applications/Other.app (0x1b)',
    'bundle id: 3',
    'identifier:      dev.adea.desktop',
    'path:            /Users/operator/stale/Adea-dev.app (0x1c)',
    'bundle id: 4',
    'identifier:      dev.adea.desktop',
    'path:            /Users/operator/build/Adea-dev.app (0x1d)',
    'bundle id: 5',
    'identifier:      dev.adea.desktop',
    'no path here',
  ].join('\n')

  test('lists each copy of the identifier once and skips other applications', () => {
    const { tools } = scriptedTools({ sync: () => ({ status: 0, stdout: dump }) })
    expect(registeredCopiesOf('dev.adea.desktop', tools)).toEqual([
      '/Users/operator/build/Adea-dev.app',
      '/Users/operator/stale/Adea-dev.app',
    ])
  })

  test('a dump that could not be read lists nothing', () => {
    const { tools } = scriptedTools({ sync: () => ({ status: 1, stdout: null }) })
    expect(registeredCopiesOf('dev.adea.desktop', tools)).toEqual([])
  })
})

describe('the sockets observed are the connected peers of the installed application', () => {
  const listing = [
    'COMMAND PID USER FD TYPE DEVICE SIZE/OFF NODE NAME',
    'adea 11 op 5u IPv4 0x1 0t0 TCP 127.0.0.1:4789 (LISTEN)',
    'adea 11 op 6u IPv4 0x2 0t0 TCP 127.0.0.1:4789->127.0.0.1:50001 (ESTABLISHED)',
    'adea 12 op 7u IPv4 0x3 0t0 TCP 127.0.0.1:50002->127.0.0.1:4789 (ESTABLISHED)',
    'adea 12 op 8u IPv4 0x4 0t0 TCP 127.0.0.1:50002->127.0.0.1:4789 (ESTABLISHED)',
    'adea 12 op 9u IPv4 0x5 0t0 TCP *:0',
  ].join('\n')

  test('lists each peer once, sorted, and ignores listening sockets', () => {
    const { tools, commands } = scriptedTools({
      sync: ({ command }) =>
        command === '/usr/bin/pgrep'
          ? { status: 0, stdout: '11\n\n12\n' }
          : { status: 0, stdout: listing },
    })
    expect(installedApplicationPeers('/run/Adea-dev.app', tools)).toEqual([
      '127.0.0.1:4789 (ESTABLISHED)',
      '127.0.0.1:50001 (ESTABLISHED)',
    ])
    expect(commands[1]?.args).toEqual(['-nP', '-iTCP', '-a', '-p', '11', '12'])
  })

  test('no process means no peer, and no lsof is run', () => {
    const { tools, commands } = scriptedTools({ sync: () => ({ status: 1, stdout: '' }) })
    expect(installedApplicationPeers('/run/Adea-dev.app', tools)).toEqual([])
    expect(commands).toHaveLength(1)
  })

  test('a listing that could not be read means no peer', () => {
    const { tools } = scriptedTools({
      sync: ({ command }) =>
        command === '/usr/bin/pgrep' ? { status: 0, stdout: '11\n' } : { status: 1, stdout: null },
    })
    expect(installedApplicationPeers('/run/Adea-dev.app', tools)).toEqual([])
  })
})

describe('the installed application is asked over its own origin', () => {
  test('a fetch carries the same-origin headers a browser would send', async () => {
    const seen: { url: string; init: unknown }[] = []
    const tools: NativeTools = {
      ...scriptedTools().tools,
      fetch: async (url, init) => {
        seen.push({ url, init })
        return response(200, 'body')
      },
    }
    expect(await fetchFromInstalledApp('/api/workspaces', tools)).toEqual({
      status: 200,
      body: 'body',
    })
    expect(seen[0]?.url).toBe(`${INSTALLED_APP_ORIGIN}/api/workspaces`)
    expect(seen[0]?.init).toEqual({
      headers: {
        origin: INSTALLED_APP_ORIGIN,
        referer: `${INSTALLED_APP_ORIGIN}/`,
        'sec-fetch-dest': 'document',
        'sec-fetch-site': 'same-origin',
      },
    })
  })

  test('the origin answers when it responds with success, and not otherwise', async () => {
    expect(await installedAppAnswers(scriptedTools({ fetch: () => response(200) }).tools)).toBe(
      true
    )
    expect(await installedAppAnswers(scriptedTools({ fetch: () => response(503) }).tools)).toBe(
      false
    )
  })

  test('an origin that refuses the connection rejects, so the wait treats it as not ready', async () => {
    await expect(installedAppAnswers(scriptedTools().tools)).rejects.toThrow('connection refused')
  })
})

describe('a launch writes its own log and finalizes before the verdict', () => {
  test('a synchronous child-start failure is propagated', () => {
    const profile = resolveAcceptanceProfile(scratchDirectory())
    mkdirSync(profile.root, { recursive: true })
    const { tools } = scriptedTools()
    expect(() =>
      launchInstalledApp(profile, createLogFailureLedger(), 1, {
        ...tools,
        startChild: () => {
          throw new Error('synthetic start failure')
        },
      })
    ).toThrow('synthetic start failure')
  })
  test('real launch refuses before opening a log when native lease is absent', () => {
    const profile = resolveAcceptanceProfile(scratchDirectory())
    expect(() => launchInstalledApp(profile, createLogFailureLedger(), 1, realNativeTools)).toThrow(
      'native acceptance lease is missing'
    )
    expect(existsSync(join(profile.root, 'installed-app-1.log'))).toBe(false)
  })
  test('tees both streams into the launch log and starts the launcher in the run directory', async () => {
    const profile = resolveAcceptanceProfile(scratchDirectory())
    mkdirSync(profile.root, { recursive: true })
    const { child, stdout, stderr, signals } = fakeChild()
    const started: {
      command: string
      cwd: string
      home: string | undefined
      data: string | undefined
    }[] = []
    const { tools } = scriptedTools({
      child: () => child,
    })
    const recording: NativeTools = {
      ...tools,
      startChild: (command, options) => {
        started.push({
          command,
          cwd: options.cwd,
          home: options.env.HOME,
          data: options.env.ADEA_DATA_DIR,
        })
        return child
      },
    }
    const ledger = createLogFailureLedger()
    const app = launchInstalledApp(profile, ledger, 2, recording)
    stdout.emit('data', Buffer.from('out line\n'))
    stderr.emit('data', Buffer.from('err line\n'))
    expect(app.pid).toBe(4242)
    expect(app.logPath).toBe(join(profile.root, 'installed-app-2.log'))
    expect(started).toEqual([
      {
        command: join(profile.installedApp, 'Contents', 'MacOS', 'launcher'),
        cwd: profile.root,
        home: profile.home,
        data: profile.data,
      },
    ])
    await app.stop()
    await app.stop()
    expect(signals).toEqual(['SIGTERM'])
    expect(readFileSync(app.logPath, 'utf8')).toBe('out line\nerr line\n')
    expect(app.logWriteFailures()).toBe(0)
    expect(app.teardownProblems?.()).toEqual([])
  })

  test('a launcher without a pid is recorded as -1, and a kill that throws is tolerated', async () => {
    const profile = resolveAcceptanceProfile(scratchDirectory())
    mkdirSync(profile.root, { recursive: true })
    const { child, stdout, stderr } = fakeChild()
    stdout.readableEnded = true
    stderr.readableEnded = true
    const detached = Object.assign(child, {
      pid: undefined,
      kill: () => {
        throw new Error('already gone')
      },
      exitCode: 0,
    })
    const app = launchInstalledApp(
      profile,
      createLogFailureLedger(),
      1,
      scriptedTools({ child: () => detached }).tools
    )
    expect(app.pid).toBe(-1)
    await app.stop()
  })
})

describe('the real tools are thin wrappers', () => {
  test('runSync reports a status and captures output only when asked', () => {
    const quiet = realNativeTools.runSync('/bin/sh', ['-c', 'echo seen; exit 3'], {
      stdio: 'ignore',
    })
    expect(quiet).toEqual({ status: 3, stdout: null })
    const captured = realNativeTools.runSync('/bin/sh', ['-c', 'echo seen'], { capture: true })
    expect(captured).toEqual({ status: 0, stdout: 'seen\n' })
    const bounded = realNativeTools.runSync('/bin/sh', ['-c', 'echo seen'], {
      capture: true,
      maxBuffer: 1024,
    })
    expect(bounded.stdout).toBe('seen\n')
    expect(realNativeTools.runSync('/bin/sh', ['-c', 'exit 0']).status).toBe(0)
  })

  test('a command that does not exist reports no status and no output', () => {
    const result = realNativeTools.runSync('/nonexistent/adea-tool', [], { capture: true })
    expect(result.status).toBeNull()
    expect(result.stdout).toBeNull()
  })

  test('sleep waits and now reads the clock', async () => {
    const before = realNativeTools.now()
    await realNativeTools.sleep(20)
    // Timers may fire a millisecond early against the wall clock; the wait is still real.
    expect(realNativeTools.now() - before).toBeGreaterThanOrEqual(15)
  })

  test('fetch is the platform fetch', async () => {
    const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('ok') })
    try {
      const reply = await realNativeTools.fetch(`http://127.0.0.1:${server.port}/`)
      expect(reply.status).toBe(200)
      expect(await reply.text()).toBe('ok')
    } finally {
      await server.stop(true)
    }
  })

  test('startChild starts the named executable with the given environment', async () => {
    const child = realNativeTools.startChild('/bin/echo', {
      cwd: tmpdir(),
      env: { PATH: process.env.PATH },
    })
    await new Promise((resolve) => child.once('exit', () => resolve(undefined)))
    expect(child.exitCode).toBe(0)
  })
})

/** Evidence the empty registry does not honour; scripted tools need none. */
const SCRIPTED_EVIDENCE: IsolationEvidence = {
  profilePath: '/Users/operator/Library/Application Support/dev.adea.desktop/dev',
  realRoot: '/Users/operator/Library/Application Support/dev.adea.desktop',
}

/** The rows of one launched run, by id. */
function rowsOf(checks: readonly AcceptanceCheck[]): Record<string, AcceptanceCheck> {
  return Object.fromEntries(checks.map((entry) => [entry.id, entry]))
}

/** A scripted application that serves, writes the given log and records its launches. */
function scriptedRun(
  options: {
    log?: string
    serves?: boolean
    document?: { status: number; body: string }
    bridge?: { status: number; body: string }
    /** The status the cloud proxy answers, given whether the cloud is down. */
    proxy?: (cloudDown: boolean) => number
    stateMode?: number
    stopFails?: boolean
    peers?: string
    dump?: string
    withCloud?: boolean
    uiRows?: AcceptanceCheck[]
  } = {}
) {
  const profile = profileWithState(options.stateMode)
  const added: AcceptanceCheck[] = []
  const checks: AcceptanceCheck[] = []
  const launches: number[] = []
  const opened: string[] = []
  const events: string[] = []
  let cloudDown = false
  const script = scriptedTools({
    sync: ({ command, args }) => {
      if (command === '/usr/bin/pgrep') return { status: 0, stdout: '11\n' }
      if (command === '/usr/sbin/lsof') {
        return {
          status: 0,
          stdout:
            options.peers ??
            'COMMAND PID\nadea 11 TCP 127.0.0.1:4789->127.0.0.1:50001 (ESTABLISHED)',
        }
      }
      if (command === LSREGISTER && args[0] === '-dump') {
        return {
          status: 0,
          stdout:
            options.dump ??
            `bundle id: 1\nidentifier: dev.adea.desktop\npath: ${profile.installedApp} (0x1)\nbundle id: 2\nidentifier: dev.adea.desktop\npath: /Users/operator/stale/Adea-dev.app (0x2)\nbundle id: 3\nidentifier: dev.adea.desktop\npath: /Users/operator/stale/Adea-dev.zip (0x3)`,
        }
      }
      return { status: 0, stdout: '' }
    },
    fetch: (url) => {
      if (url.endsWith('/api/workspaces')) {
        return response(options.proxy?.(cloudDown) ?? (cloudDown ? 502 : 401))
      }
      return response(options.serves === false ? 503 : 200)
    },
  })
  const launch = (nextProfile: AcceptanceProfile, _ledger: unknown, index: number): RunningApp => {
    launches.push(index)
    const logPath = join(nextProfile.root, `installed-app-${index}.log`)
    writeFileSync(logPath, options.log ?? 'queued the adea://auth/callback handoff\n')
    return {
      pid: 100 + index,
      logPath,
      logWriteFailures: () => 0,
      stop: async () => {
        events.push(`stop ${index}`)
        if (options.stopFails && index === 2) throw new Error('would not stop')
      },
    }
  }
  const dependencies = {
    launch,
    fetchFromApp: async (path: string) => {
      if (path === '/') {
        return (
          options.document ?? { status: 200, body: '<script src="/__adea/bridge.js"></script>' }
        )
      }
      if (path === '/__adea/bridge.js') return options.bridge ?? { status: 200, body: 'bridge' }
      return { status: options.proxy?.(cloudDown) ?? (cloudDown ? 502 : 401), body: '' }
    },
    openUrl: (url: string) => {
      opened.push(url)
    },
    ...(options.uiRows ? { runUiRows: async () => options.uiRows ?? [] } : {}),
    ...(options.withCloud
      ? {
          stopCloud: async () => {
            cloudDown = true
            events.push('cloud stopped')
            return true
          },
          startCloud: async () => {
            cloudDown = false
            events.push('cloud started')
            return true
          },
        }
      : {}),
  }
  const run = () =>
    runLaunchedAcceptance(
      {
        bundle: '/Users/operator/build/Adea-dev.app',
        profile,
        isolationEvidence: SCRIPTED_EVIDENCE,
        checks,
        add: (entry) => {
          checks.push(entry)
          added.push(entry)
        },
        dependencies,
      },
      script.tools
    )
  return { run, profile, checks, launches, opened, events, ...script }
}

describe('a launched run proves each row on its own observation', () => {
  test('a healthy application passes every row it can prove', async () => {
    const scripted = scriptedRun({ withCloud: true })
    const run = await scripted.run()
    const rows = rowsOf(run.checks)
    for (const id of [
      'installed-application-serves-its-own-client',
      'the-served-client-is-the-installed-build',
      'the-installed-bridge-is-served',
      'the-installed-cloud-proxy-answers',
      'the-operating-system-hands-the-callback-to-the-installed-app',
      'the-installed-application-traffic-stayed-on-the-loopback-interface',
      'the-installed-application-relaunches-with-its-own-state',
      'the-installed-application-survives-an-unreachable-cloud',
      'the-installed-application-recovers-when-the-cloud-returns',
      'the-run-log-recorded-everything',
    ]) {
      expect(rows[id]?.status, id).toBe('pass')
    }
    expect(scripted.launches).toEqual([1, 2])
    expect(scripted.events).toEqual([
      'stop 1',
      'cloud stopped',
      'cloud started',
      'stop 1',
      'stop 2',
    ])
  })

  test('the operating system is handed a callback that carries the run marker, naming the installed copy', async () => {
    const scripted = scriptedRun()
    await scripted.run()
    expect(scripted.opened).toHaveLength(1)
    expect(scripted.opened[0]).toMatch(
      /^adea:\/\/auth\/callback\?code=acceptanceMarker\d+&state=acceptanceMarker\d+&nonce=acceptanceMarker\d+$/
    )
    const registered = scripted.commands.filter(
      (entry) => entry.command === LSREGISTER && entry.args[0] === '-f'
    )
    expect(registered.map((entry) => entry.args[1])).toEqual([scripted.profile.installedApp])
  })

  test('the artifact names competing registrations without carrying a machine path', async () => {
    const scripted = scriptedRun()
    const run = await scripted.run()
    const artifact = run.artifact as {
      competingCopies: string[]
      bundle: string
      profileRoot: string
      logWriteFailures: number
    }
    expect(artifact.competingCopies).toEqual(['/Users/operator/stale/Adea-dev.app'])
    expect(artifact.profileRoot).toBe('<disposable profile root>')
    expect(artifact.logWriteFailures).toBe(0)
    expect(JSON.stringify(run.artifact)).not.toContain(scripted.profile.root)
  })

  test('processes of the disposable install root are stopped at the end', async () => {
    const scripted = scriptedRun()
    await scripted.run()
    const last = scripted.commands.at(-1)
    expect(last?.command).toBe('/usr/bin/pkill')
    expect(last?.args).toEqual(['-f', scripted.profile.installedApp])
  })
})

describe('a launched run records each failure against its own row', () => {
  test('an application that never answers fails the first row and skips the rows that need it', async () => {
    const scripted = scriptedRun({ serves: false })
    const run = await scripted.run()
    const rows = rowsOf(run.checks)
    expect(rows['installed-application-serves-its-own-client']?.status).toBe('fail')
    expect(rows['the-served-client-is-the-installed-build']).toBeUndefined()
    expect(rows['the-installed-bridge-is-served']).toBeUndefined()
    expect(rows['the-installed-application-relaunches-with-its-own-state']?.status).toBe('fail')
    expect(scripted.opened).toEqual([])
  })

  test('a document without the bridge script, and a bridge that is empty, fail their rows', async () => {
    const scripted = scriptedRun({
      document: { status: 200, body: '<html></html>' },
      bridge: { status: 200, body: '' },
    })
    const rows = rowsOf((await scripted.run()).checks)
    expect(rows['the-served-client-is-the-installed-build']?.status).toBe('fail')
    expect(rows['the-served-client-is-the-installed-build']?.actual).toContain('does not carry')
    expect(rows['the-installed-bridge-is-served']?.status).toBe('fail')
  })

  test('a proxy that answers 502 or 500 fails the proxy row', async () => {
    for (const status of [502, 500]) {
      const rows = rowsOf((await scriptedRun({ proxy: () => status }).run()).checks)
      expect(rows['the-installed-cloud-proxy-answers']?.status).toBe('fail')
    }
  })

  test('a refused callback is still an answer, and its typed reason is recorded', async () => {
    const rows = rowsOf(
      (await scriptedRun({ log: 'refused an adea://auth/callback (state-mismatch)\n' }).run())
        .checks
    )
    const callback = rows['the-operating-system-hands-the-callback-to-the-installed-app']
    expect(callback?.status).toBe('pass')
    expect(callback?.actual).toContain('state-mismatch')
  })

  test('a callback that is never answered fails its row', async () => {
    const rows = rowsOf((await scriptedRun({ log: 'nothing relevant\n' }).run()).checks)
    const callback = rows['the-operating-system-hands-the-callback-to-the-installed-app']
    expect(callback?.status).toBe('fail')
    expect(callback?.actual).toContain('never answered')
  })

  test('a callback file written by the application counts as an answer', async () => {
    const scripted = scriptedRun({ log: 'nothing relevant\n' })
    mkdirSync(join(scripted.profile.data, 'desktop-state'), { recursive: true })
    writeFileSync(join(scripted.profile.data, 'desktop-state', 'auth-callback.json'), '{}')
    const rows = rowsOf((await scripted.run()).checks)
    expect(rows['the-operating-system-hands-the-callback-to-the-installed-app']?.status).toBe(
      'pass'
    )
  })

  test('a refusal with no typed reason is recorded as unknown', async () => {
    const rows = rowsOf(
      (await scriptedRun({ log: 'refused an adea://auth/callback\n' }).run()).checks
    )
    expect(rows['the-operating-system-hands-the-callback-to-the-installed-app']?.actual).toContain(
      'unknown'
    )
  })

  test('a peer off the loopback interface fails the traffic row', async () => {
    const rows = rowsOf(
      (
        await scriptedRun({
          peers: 'COMMAND PID\nadea 11 TCP 127.0.0.1:50001->93.184.216.34:443 (ESTABLISHED)',
        }).run()
      ).checks
    )
    expect(rows['the-installed-application-traffic-stayed-on-the-loopback-interface']?.status).toBe(
      'fail'
    )
  })

  test('no peer at all leaves the traffic row pending, never a pass', async () => {
    const rows = rowsOf((await scriptedRun({ peers: 'COMMAND PID' }).run()).checks)
    const traffic = rows['the-installed-application-traffic-stayed-on-the-loopback-interface']
    expect(traffic?.status).toBe('pending')
    expect(traffic?.ok).toBe(false)
  })

  test('a state directory that is not owner-only fails the relaunch row', async () => {
    const rows = rowsOf((await scriptedRun({ stateMode: 0o755 }).run()).checks)
    const relaunch = rows['the-installed-application-relaunches-with-its-own-state']
    expect(relaunch?.status).toBe('fail')
    expect(relaunch?.actual).toContain('755')
  })

  test('a state directory that is absent is recorded as absent', async () => {
    const scripted = scriptedRun()
    rmSync(join(scripted.profile.data, 'dev-runtime'), { recursive: true })
    const rows = rowsOf((await scripted.run()).checks)
    expect(rows['the-installed-application-relaunches-with-its-own-state']?.actual).toContain(
      'absent'
    )
  })

  test('a cloud that keeps answering while it is down fails the survival row, and a cloud that never returns fails recovery', async () => {
    const rows = rowsOf((await scriptedRun({ withCloud: true, proxy: () => 502 }).run()).checks)
    expect(rows['the-installed-application-survives-an-unreachable-cloud']?.status).toBe('pass')
    expect(rows['the-installed-application-recovers-when-the-cloud-returns']?.status).toBe('fail')
    const answering = rowsOf(
      (await scriptedRun({ withCloud: true, proxy: () => 200 }).run()).checks
    )
    expect(answering['the-installed-application-survives-an-unreachable-cloud']?.status).toBe(
      'fail'
    )
  })

  test('without both cloud controls the recovery rows are not produced', async () => {
    const rows = rowsOf((await scriptedRun().run()).checks)
    expect(rows['the-installed-application-survives-an-unreachable-cloud']).toBeUndefined()
    expect(rows['the-installed-application-recovers-when-the-cloud-returns']).toBeUndefined()
  })

  test('a launch that will not stop is counted and keeps the log row from passing', async () => {
    const run = await scriptedRun({ stopFails: true }).run()
    const rows = rowsOf(run.checks)
    expect(rows['the-run-log-recorded-everything']?.status).not.toBe('pass')
    expect((run.artifact as { logWriteFailures: number }).logWriteFailures).toBeGreaterThan(0)
  })

  test('the UI rows are appended to the run when a runner is given', async () => {
    const uiRow: AcceptanceCheck = {
      id: 'ui-chat-view-opens',
      expected: 'the chat view opens',
      actual: 'it opened',
      ok: true,
      status: 'pass',
      evidence: 'installed-app-origin',
    }
    const rows = rowsOf((await scriptedRun({ uiRows: [uiRow] }).run()).checks)
    expect(rows['ui-chat-view-opens']).toEqual(uiRow)
  })
})

describe('a launched run uses the real launch, fetch and open when none is injected', () => {
  test('starts the launcher, asks the origin, and hands the URL to `open` with the installed copy', async () => {
    const profile = profileWithState()
    const { child } = fakeChild()
    const checks: AcceptanceCheck[] = []
    const opened: Command[] = []
    let launched = false
    const script = scriptedTools({
      child: () => {
        launched = true
        return child
      },
      fetch: () => response(200, '<script src="/__adea/bridge.js"></script>'),
      sync: (command) => {
        if (command.command === 'open') opened.push(command)
        return { status: 0, stdout: '' }
      },
    })
    // The scripted launcher writes nothing; the log is filled by the process stream.
    const run = runLaunchedAcceptance(
      {
        bundle: '/Users/operator/build/Adea-dev.app',
        profile,
        isolationEvidence: SCRIPTED_EVIDENCE,
        checks,
        add: (entry) => checks.push(entry),
        dependencies: {},
      },
      script.tools
    )
    // Once the launch has happened, have the process write what the app would.
    const launchDeadline = Date.now() + 2_000
    const hasLaunched = () => launched
    while (!hasLaunched()) {
      if (Date.now() > launchDeadline) throw new Error('timed out waiting for the launch')
      await Bun.sleep(1)
    }
    ;(child.stdout as unknown as EventEmitter).emit(
      'data',
      Buffer.from('queued the adea://auth/callback handoff\n')
    )
    const result = await run
    const rows = rowsOf(result.checks)
    expect(rows['installed-application-serves-its-own-client']?.status).toBe('pass')
    expect(rows['the-served-client-is-the-installed-build']?.status).toBe('pass')
    expect(opened).toHaveLength(1)
    expect(opened[0]?.args.slice(0, 2)).toEqual(['-a', profile.installedApp])
    expect(script.fetched[0]).toBe(`${INSTALLED_APP_ORIGIN}/`)
  }, 30_000)
})

describe('the admitted entry installs, runs under the gate, and returns the exit code', () => {
  const realRoot = '/Users/operator/Library/Application Support/dev.adea.desktop'
  const evidence: IsolationEvidence = { profilePath: `${realRoot}/dev`, realRoot }

  test('with scripted tools, a run the registry does not honour stops at the pending rows and exits non-zero', async () => {
    const parent = scratchDirectory()
    const artifact = join(parent, 'out', 'run.json')
    const { tools, commands } = scriptedTools({
      sync: ({ command, args }) => {
        if (command === '/usr/bin/ditto') mkdirSync(args[1] ?? '', { recursive: true })
        return { status: 0, stdout: '' }
      },
    })
    const result = await runAdmittedNativeEntry(
      {
        bundle: '/candidate/Adea-dev.app',
        profileParent: parent,
        artifactPath: artifact,
        evidence,
        stopCloudCommand: undefined,
        startCloudCommand: undefined,
      },
      tools
    )
    expect(result).toEqual({ exitCode: 1 })
    const recorded = JSON.parse(readFileSync(artifact, 'utf8')) as {
      launched: boolean
      launchServices: { identifier: string; competingCopies: string[] }
      applicationSupport: { touchedByThisRun: boolean; root: string }
      competingCopies?: unknown
    }
    expect(recorded.launched).toBe(false)
    expect(recorded.launchServices.competingCopies).toEqual([])
    expect(recorded.applicationSupport.touchedByThisRun).toBe(false)
    expect('competingCopies' in recorded).toBe(false)
    // Nothing was launched or opened: the commands are install, register, stop, deregister.
    expect(commands.map((entry) => entry.command)).toEqual([
      '/usr/bin/ditto',
      LSREGISTER,
      '/usr/bin/pkill',
      LSREGISTER,
    ])
  })

  test('removes only the directory it created, and leaves the artifact behind', async () => {
    const parent = scratchDirectory()
    const { tools } = scriptedTools({
      sync: ({ command, args }) => {
        if (command === '/usr/bin/ditto') mkdirSync(args[1] ?? '', { recursive: true })
        return { status: 0, stdout: '' }
      },
    })
    await runAdmittedNativeEntry(
      {
        bundle: '/candidate/Adea-dev.app',
        profileParent: parent,
        artifactPath: undefined,
        evidence,
        stopCloudCommand: 'stop-the-cloud',
        startCloudCommand: 'start-the-cloud',
      },
      tools
    )
    const left = readdirSync(parent)
    expect(left).toHaveLength(1)
    expect(left[0]).toMatch(/installed-app-acceptance\.json$/)
  })

  test('an install that fails stops before anything is registered', async () => {
    const parent = scratchDirectory()
    const { tools, commands } = scriptedTools({ sync: () => ({ status: 1, stdout: null }) })
    await expect(
      runAdmittedNativeEntry(
        {
          bundle: '/candidate/Adea-dev.app',
          profileParent: parent,
          artifactPath: undefined,
          evidence,
          stopCloudCommand: undefined,
          startCloudCommand: undefined,
        },
        tools
      )
    ).rejects.toThrow('was not installed')
    expect(commands.map((entry) => entry.command)).toEqual(['/usr/bin/ditto'])
  })
})

describe('the entry point checks the gate before any native effect', () => {
  const realRoot = '/Users/operator/Library/Application Support/dev.adea.desktop'
  const entryInput = (parent: string) => ({
    bundle: '/candidate/Adea-dev.app',
    profileParent: parent,
    artifactPath: join(parent, 'out', 'run.json'),
    evidence: { profilePath: `${realRoot}/dev`, realRoot } satisfies IsolationEvidence,
    stopCloudCommand: 'stop-the-cloud',
    startCloudCommand: 'start-the-cloud',
  })

  test('the registry is empty, so nothing can be honoured', () => {
    expect(SUPPORTED_ISOLATION_CONTRACTS).toEqual([])
  })

  test('with the empty registry no command runs, no directory is made and no artifact is written', async () => {
    const parent = scratchDirectory()
    const { tools, commands, fetched, slept } = scriptedTools({
      child: () => fakeChild().child,
      fetch: () => response(200),
    })
    const result = await runNativeAcceptanceEntry(entryInput(parent), tools)
    expect(result.exitCode).toBe(1)
    expect(result.refused).toContain('supported native profile isolation contract')
    expect(commands).toEqual([])
    expect(fetched).toEqual([])
    expect(slept).toEqual([])
    expect(readdirSync(parent)).toEqual([])
  })

  test('a claimed label is not evidence, so it is refused with the same zero effects', async () => {
    const parent = scratchDirectory()
    const { tools, commands } = scriptedTools()
    const input = entryInput(parent)
    const result = await runNativeAcceptanceEntry(
      {
        ...input,
        evidence: {
          profilePath: '/private/tmp/adea-acceptance-run/native-profile',
          realRoot,
          claimed: { id: 'per-run-native-root', environment: {} },
        },
      },
      tools
    )
    expect(result.exitCode).toBe(1)
    expect(result.refused).toContain('not a supported native profile isolation contract')
    expect(commands).toEqual([])
    expect(readdirSync(parent)).toEqual([])
  })

  test('the real tools are refused before any effect, by the entry and by both post-gate functions', async () => {
    const parent = scratchDirectory()
    const input = entryInput(parent)
    // The admitted half does not decide admission, so it refuses the real tools itself.
    await expect(runAdmittedNativeEntry(input, realNativeTools)).rejects.toThrow(
      'the real native tools are refused'
    )
    const profile = resolveAcceptanceProfile(join(parent, 'run'))
    await expect(
      runLaunchedAcceptance(
        {
          bundle: '/candidate/Adea-dev.app',
          profile,
          isolationEvidence: input.evidence,
          checks: [],
          add: () => undefined,
          dependencies: {},
        },
        realNativeTools
      )
    ).rejects.toThrow('the real native tools are refused')
    expect(readdirSync(parent)).toEqual([])
  })

  test('scripted tools are not subject to the real-tools refusal', () => {
    const { tools } = scriptedTools()
    expect(() => assertRealToolsAdmitted(tools, SCRIPTED_EVIDENCE)).not.toThrow()
    expect(() => assertRealToolsAdmitted(realNativeTools, SCRIPTED_EVIDENCE)).toThrow(
      'supported native profile isolation contract'
    )
  })
})
