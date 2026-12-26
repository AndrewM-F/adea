// One Pi host per store (adea #1961): a recorded host is left alone until it is proven gone.
import { afterEach, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import {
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
  PI_HOST_PARENT_GUARD_SOURCE,
  PI_HOST_PREVIOUS_STOP_MS,
  PI_HOST_READY_TIMEOUT_MS,
  piHostEnvironment,
  piHostOwnerPath,
  piHostErrorCode,
  piHostParentGuardPath,
  readPiHostOwner,
  startPiHost,
  type PiHostState,
} from '../shell/src/pi-device/host'
import type { LegacyPiHostHolder, LegacyStoreInspection } from '../shell/src/pi-device/legacy-host'
import { derivePiDeviceIdentity } from '../shell/src/pi-device/identity'
import { deriveLocalPiDevicePairing } from '../shell/src/pi-device/local-pairing'

const seed = Buffer.alloc(32, 11)
const identity = derivePiDeviceIdentity(seed)
const pairing = deriveLocalPiDevicePairing(seed, identity)
const PREVIOUS = { instanceId: '0b6f1c2e-5d4b-4c3a-9b8a-7f6e5d4c3b2a', pid: 4242, port: 63484 }

const directories: string[] = []
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})
const settle = () => new Promise((resolve) => setTimeout(resolve, 5))

function harness(
  options: Readonly<{
    previous?: object
    root?: string
    onSpawn?: () => void
    beforeOwnerPublish?: () => void
    storeOwnershipProtocol?: 1
    childPid?: number
    readyStatus?: number
    killDoesNotExit?: boolean
    killThrows?: boolean
    onSignal?: () => void
    /** What the previous instance's /health says, per probe; 'down' refuses the connection. */
    previousHealth?: () => string | 'down'
    previousGone?: () => boolean
    /** When the process with the recorded id started, relative to the record being written. */
    previousStartedAfterMs?: number
    /** Mock store holders and what each orphan port's /health says. */
    legacy?: ReadonlyArray<LegacyPiHostHolder>
    /** Optional explicit scanner result for active, unknown, or unavailable cases. */
    legacyHosts?: () => LegacyStoreInspection | Promise<LegacyStoreInspection>
    legacyHealth?: (port: number) => string | 'down'
    legacyGone?: (pid: number) => boolean
  }> = {}
) {
  const directory = options.root ?? mkdtempSync(join(tmpdir(), 'pi-host-owner-'))
  if (!options.root) directories.push(directory)
  const bundle = join(directory, 'pi-host.js')
  writeFileSync(bundle, 'console.log("pi-host")')
  const sha256 = createHash('sha256').update(readFileSync(bundle)).digest('hex')
  const dataDir = join(directory, 'pi-host', 'workspace')
  if (options.previous) {
    mkdirSync(join(directory, 'pi-host'), { recursive: true })
    writeFileSync(piHostOwnerPath(dataDir), JSON.stringify(options.previous))
  }
  let clock = 0
  const launches: Array<{
    argv: string[]
    env: Record<string, string>
    exit: () => void
    failExit: () => void
    onLine?: (line: string) => void
    onErrorLine?: (line: string) => void
  }> = []
  const signals: Array<[number, string]> = []
  let killAttempts = 0
  const states: PiHostState[] = []
  const timers: Array<{ callback: () => void; ms: number }> = []
  const host = startPiHost({
    bundle: {
      path: bundle,
      sha256,
      release: 'workspace-v8.0.0',
      ...(options.storeOwnershipProtocol ? { storeOwnershipProtocol: 1 } : {}),
    },
    dataDir,
    port: 3210,
    pairing,
    identity,
    runtime: '/Applications/Adea.app/bun',
    spawn: (argv, env, _stdin, onLine, onErrorLine) => {
      options.onSpawn?.()
      let exit!: () => void
      let failExit!: () => void
      const exited = new Promise<number>((resolve, reject) => {
        exit = () => resolve(143)
        failExit = () => reject(new Error('exit status unavailable'))
      })
      launches.push({ argv, env, exit, failExit, onLine, onErrorLine })
      return {
        exited,
        kill: () => {
          killAttempts += 1
          if (options.killThrows) throw new Error('signal refused')
          if (!options.killDoesNotExit) exit()
        },
        pid: options.childPid ?? 5000 + launches.length,
      }
    },
    legacyHosts:
      options.legacyHosts ??
      (() => {
        const holders = (options.legacy ?? []).filter((holder) => {
          const gone =
            holder.pid === PREVIOUS.pid
              ? (options.previousGone?.() ?? false)
              : (options.legacyGone?.(holder.pid) ?? false)
          return !gone
        })
        return holders.length > 0 ? { status: 'holders', holders } : { status: 'clear' }
      }),
    fetchImpl: (async (url: string) => {
      const legacyPort = /:(\d+)\/health$/.exec(String(url))?.[1]
      if (
        options.legacyHealth &&
        legacyPort &&
        options.legacy?.some((orphan) => orphan.ports.includes(Number(legacyPort)))
      ) {
        const health = options.legacyHealth(Number(legacyPort))
        if (health === 'down') throw new Error('connection refused')
        return new Response(JSON.stringify({ status: 'ok', metadata: { instanceId: health } }))
      }
      if (!String(url).endsWith(`:${PREVIOUS.port}/health`))
        return new Response('{}', { status: options.readyStatus ?? 503 })
      const health = options.previousHealth?.() ?? 'down'
      if (health === 'down') throw new Error('connection refused')
      return new Response(JSON.stringify({ status: 'ok', metadata: { instanceId: health } }))
    }) as unknown as typeof fetch,
    signal: (pid, name) => {
      signals.push([pid, name])
      options.onSignal?.()
    },
    processGone: (pid) =>
      pid === PREVIOUS.pid
        ? (options.previousGone?.() ?? false)
        : (options.legacyGone?.(pid) ?? false),
    processStartedAt: (pid) =>
      pid === PREVIOUS.pid && options.previousStartedAfterMs !== undefined
        ? Date.now() + options.previousStartedAfterMs
        : undefined,
    now: () => clock,
    // Probe timers are recorded; the previous-instance poll advances the clock and runs at once.
    setTimer: (callback, ms) => {
      if (ms === 250) {
        clock += ms
        queueMicrotask(callback)
        return undefined
      }
      timers.push({ callback, ms })
      return undefined
    },
    clearTimer: () => undefined,
    onState: (state) => states.push(state),
    ...(options.beforeOwnerPublish ? { beforeOwnerPublish: options.beforeOwnerPublish } : {}),
  })
  return {
    host,
    dataDir,
    directory,
    launches,
    signals,
    states,
    timers,
    advance: (ms: number) => {
      clock += ms
    },
    killAttempts: () => killAttempts,
  }
}

describe('Pi host parent guard', () => {
  test('every launch preloads the guard, written beside the store', () => {
    const { host, dataDir, launches } = harness()
    expect(launches).toHaveLength(1)
    const guard = piHostParentGuardPath(dataDir)
    expect(launches[0]!.argv).toEqual([
      '/Applications/Adea.app/bun',
      '--no-install',
      '--preload',
      guard,
      expect.stringMatching(/pi-host\.js$/),
    ])
    expect(readFileSync(guard, 'utf8')).toBe(PI_HOST_PARENT_GUARD_SOURCE)
    // The process that spawns it names itself, for a host still loading when that process dies.
    expect(launches[0]!.env.PI_HOST_PARENT_PID).toBe(String(process.pid))
    host.stop()
  })

  test('a launch the disk or the system refuses is tried again, not given up', () => {
    // A folder where the guard file goes, and a file where the store's folder goes: neither can be
    // written, as on a full disk. Then the system itself refuses the process.
    const blocked = [
      (root: string) => {
        const guard = piHostParentGuardPath(join(root, 'pi-host', 'workspace'))
        mkdirSync(guard, { recursive: true })
        return () => rmSync(guard, { recursive: true })
      },
      (root: string) => {
        writeFileSync(join(root, 'pi-host'), '')
        return () => rmSync(join(root, 'pi-host'))
      },
      () => () => undefined,
    ]
    for (const [index, block] of blocked.entries()) {
      const root = mkdtempSync(join(tmpdir(), 'pi-host-blocked-'))
      directories.push(root)
      const free = block(root)
      let refusals = index === 2 ? 1 : 0
      const context = harness({
        root,
        onSpawn: () => {
          if (refusals-- > 0) throw new Error('EAGAIN: resource temporarily unavailable')
        },
      })
      expect(context.launches).toHaveLength(0)
      expect(context.states).toEqual(['exited'])
      free()
      expect(context.timers.map((timer) => timer.ms)).toEqual([1_000])
      context.timers[0]!.callback()
      expect(context.launches).toHaveLength(1)
      expect(context.states).toEqual(['exited', 'running'])
      void context.host.stop()
    }
  })

  test('a host whose shell is killed outright stops itself through SIGTERM', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'pi-host-guard-'))
    directories.push(directory)
    const guard = join(directory, 'parent-guard.mjs')
    const marker = join(directory, 'terminated')
    const childPid = join(directory, 'child.pid')
    writeFileSync(guard, PI_HOST_PARENT_GUARD_SOURCE)
    // Stands in for the pi-host: its graceful shutdown runs on SIGTERM.
    writeFileSync(
      join(directory, 'host.mjs'),
      `import { writeFileSync } from 'node:fs'
process.on('SIGTERM', () => { writeFileSync(${JSON.stringify(marker)}, 'SIGTERM'); process.exit(0) })
setInterval(() => {}, 1000)
`
    )
    // Stands in for the shell: starts the host the way startPiHost does, then never exits itself.
    writeFileSync(
      join(directory, 'shell.ts'),
      `import { writeFileSync } from 'node:fs'
const child = Bun.spawn([process.execPath, '--preload', ${JSON.stringify(guard)}, ${JSON.stringify(join(directory, 'host.mjs'))}], { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' })
writeFileSync(${JSON.stringify(childPid)}, String(child.pid))
setInterval(() => {}, 1000)
`
    )
    const shell = Bun.spawn([process.execPath, join(directory, 'shell.ts')], {
      stdout: 'ignore',
      stderr: 'ignore',
    })
    const waitFor = async (check: () => boolean, ms: number) => {
      const deadline = Date.now() + ms
      while (!check() && Date.now() < deadline) await Bun.sleep(50)
      return check()
    }
    expect(await waitFor(() => existsSync(childPid), 5_000)).toBe(true)
    // Give the guard its first look at the parent, then end the shell with no chance to clean up.
    // The guard reports nothing when it has looked, so this is a fixed head start; a kill before
    // it would still be caught, only by the guard's start-up check instead of its poll.
    await Bun.sleep(300)
    shell.kill('SIGKILL')
    await shell.exited
    expect(await waitFor(() => existsSync(marker), 5_000)).toBe(true)
    expect(readFileSync(marker, 'utf8')).toBe('SIGTERM')
  }, 15_000)

  test('a host still loading when its shell dies stops too: the shell it was named is not its parent', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'pi-host-guard-'))
    directories.push(directory)
    const guard = join(directory, 'parent-guard.mjs')
    writeFileSync(guard, PI_HOST_PARENT_GUARD_SOURCE)
    writeFileSync(join(directory, 'host.mjs'), 'setInterval(() => {}, 1000)')
    const gone = Bun.spawn([process.execPath, '--version'], { stdout: 'ignore' })
    await gone.exited
    // This process is the host's parent, as init is after the shell died; the named one is gone.
    const host = Bun.spawn([process.execPath, '--preload', guard, join(directory, 'host.mjs')], {
      env: { PATH: process.env.PATH ?? '', PI_HOST_PARENT_PID: String(gone.pid) },
      stdout: 'ignore',
      stderr: 'ignore',
    })
    await host.exited
    expect(host.signalCode).toBe('SIGTERM')
  }, 15_000)
})

/**
 * A launcher script: the same startPiHost on the store under `root`, in its own process, printing
 * how many hosts it spawned. Its child pid is argv[3]. It exits without stopping, so its record
 * stays as a live host's would.
 */
function writeLauncher(root: string): string {
  const source = (path: string) => JSON.stringify(join(import.meta.dir, path))
  const launcher = join(root, 'launcher.ts')
  writeFileSync(
    launcher,
    `import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { startPiHost } from ${source('../shell/src/pi-device/host')}
import { derivePiDeviceIdentity } from ${source('../shell/src/pi-device/identity')}
import { deriveLocalPiDevicePairing } from ${source('../shell/src/pi-device/local-pairing')}
const root = process.argv[2]
const bundle = join(root, 'pi-host.js')
const identity = derivePiDeviceIdentity(Buffer.alloc(32, 11))
let spawned = 0
startPiHost({
  bundle: { path: bundle, sha256: createHash('sha256').update(readFileSync(bundle)).digest('hex'), release: 'workspace-v8.0.0' },
  dataDir: join(root, 'pi-host', 'workspace'),
  port: 3210,
  identity,
  pairing: deriveLocalPiDevicePairing(Buffer.alloc(32, 11), identity),
  runtime: '/Applications/Adea.app/bun',
  spawn: () => {
    spawned += 1
    return { exited: new Promise<number>(() => undefined), kill: () => undefined, pid: Number(process.argv[3] ?? 7001) }
  },
  legacyHosts: () => ({ status: 'clear' }),
  fetchImpl: (async () => { throw new Error('connection refused') }) as unknown as typeof fetch,
  signal: () => undefined,
  processGone: () => false,
  setTimer: () => undefined,
  clearTimer: () => undefined,
  errorLog: () => undefined,
})
console.log(JSON.stringify({ spawned }))
process.exit(0)
`
  )
  return launcher
}

/** Runs a launcher to completion, in its own process; the number of hosts it spawned. */
function runLauncher(launcher: string, root: string, pid: number): number {
  const result = Bun.spawnSync(
    [process.execPath, '--conditions=development', launcher, root, String(pid)],
    { stdout: 'pipe', stderr: 'pipe' }
  )
  if (result.exitCode !== 0) throw new Error(result.stderr.toString())
  return JSON.parse(result.stdout.toString().trim()).spawned
}

describe('Pi host store ownership', () => {
  test('an unconfirmed handshake stops the child and never retries before its exit', async () => {
    const { host, launches, timers, states, killAttempts, dataDir } = harness({
      storeOwnershipProtocol: 1,
      readyStatus: 200,
      killDoesNotExit: true,
    })
    try {
      launches[0]!.onLine?.('{malformed')
      timers.find((timer) => timer.ms === PI_HOST_READY_TIMEOUT_MS)!.callback()
      expect(killAttempts()).toBe(1)
      expect(states).toContain('store_held')
      expect(launches).toHaveLength(1)
      expect(host.ready()).toBe(false)
      // A delayed handshake must not revive a child after termination was requested.
      const instanceId = launches[0]!.env.INSTANCE_ID!
      writeFileSync(piHostOwnerPath(dataDir), JSON.stringify({ instanceId, pid: 5001, port: 3210 }))
      launches[0]!.onLine?.(
        JSON.stringify({ event: 'pi_host.store.owned', metadata: { instanceId } })
      )
      timers.find((timer) => timer.ms === 100)!.callback()
      await settle()
      expect(host.ready()).toBe(false)
      expect(states.at(-1)).toBe('store_held')
      expect(launches).toHaveLength(1)
      launches[0]!.exit()
      await settle()
      timers.find((timer) => timer.ms === 1_000)!.callback()
      expect(launches).toHaveLength(2)
      launches[1]!.exit()
      await settle()
    } finally {
      for (const launch of launches) launch.exit()
      await host.stop()
    }
  })

  test('a lock-aware loser cannot overwrite or clear the winning owner', async () => {
    const root = mkdtempSync(join(tmpdir(), 'pi-host-protocol-'))
    directories.push(root)
    const first = harness({ root, childPid: 5001, storeOwnershipProtocol: 1, readyStatus: 200 })
    const second = harness({ root, childPid: 5002, storeOwnershipProtocol: 1, readyStatus: 200 })
    try {
      expect(readPiHostOwner(first.dataDir)).toBeUndefined()
      expect(first.launches[0]!.env.PI_HOST_STORE_OWNERSHIP_PROTOCOL).toBe('1')
      const firstId = first.launches[0]!.env.INSTANCE_ID!
      const secondId = second.launches[0]!.env.INSTANCE_ID!
      // A notice without the matching record is not enough to establish ownership.
      first.launches[0]!.onLine?.(
        JSON.stringify({ event: 'pi_host.store.owned', metadata: { instanceId: firstId } })
      )
      first.timers[0]!.callback()
      await settle()
      expect(first.host.ready()).toBe(false)
      // Simulate the winning host's atomic publication and its post-lock handshake.
      writeFileSync(
        piHostOwnerPath(first.dataDir),
        JSON.stringify({ instanceId: firstId, pid: 5001, port: 3210 })
      )
      first.launches[0]!.onLine?.(
        JSON.stringify({ event: 'pi_host.store.owned', metadata: { instanceId: firstId } })
      )
      await settle()
      expect(first.host.ready()).toBe(true)
      // The competing host has no lock and cannot claim the winner's record.
      second.launches[0]!.onLine?.(
        JSON.stringify({ event: 'pi_host.store.owned', metadata: { instanceId: secondId } })
      )
      await settle()
      expect(second.host.ready()).toBe(false)
      second.launches[0]!.exit()
      await settle()
      expect(readPiHostOwner(first.dataDir)).toEqual({ instanceId: firstId, pid: 5001, port: 3210 })
    } finally {
      await first.host.stop()
      await second.host.stop()
    }
  })

  test('concurrent launchers cannot start two hosts for one store', () => {
    const root = mkdtempSync(join(tmpdir(), 'pi-host-owner-race-'))
    directories.push(root)
    let second: ReturnType<typeof harness> | undefined
    const first = harness({
      root,
      // Pause the first launcher at spawn, before it has written its owner record.
      onSpawn: () => {
        second = harness({ root })
      },
    })
    try {
      expect(first.launches.length + (second?.launches.length ?? 0)).toBe(1)
    } finally {
      first.host.stop()
      second?.host.stop()
    }
  })

  test('a launcher in another process cannot take a reservation that is being published', () => {
    const root = mkdtempSync(join(tmpdir(), 'pi-host-owner-xproc-'))
    directories.push(root)
    // Launcher B: the same startPiHost on the same store, in its own process, reporting whether
    // it reached spawn. It exits without stopping, so its record stays as a live host's would.
    const launcherB = writeLauncher(root)
    let launcherBSpawned: number | undefined
    // Launcher A pauses after staging its reservation and before publishing it, and B runs to
    // completion in that window.
    const first = harness({
      root,
      beforeOwnerPublish: () => {
        launcherBSpawned = runLauncher(launcherB, root, 7001)
      },
    })
    try {
      expect(launcherBSpawned).toBeDefined()
      expect(first.launches.length + launcherBSpawned!).toBe(1)
      // Whoever won owns the record, published whole.
      const owner = readPiHostOwner(first.dataDir)
      expect(owner?.pid).toBe(first.launches.length === 1 ? 5001 : 7001)
      // No staged or quarantined records are left behind.
      expect(
        readdirSync(join(root, 'pi-host')).filter(
          (name) =>
            name !== 'workspace' && !name.endsWith('.owner.json') && name !== 'parent-guard.mjs'
        )
      ).toEqual([])
    } finally {
      first.host.stop()
    }
  }, 30_000)

  /** A store under a fresh root whose owner record is left malformed, as a pre-fix build could. */
  function malformedStore(prefix: string) {
    const root = mkdtempSync(join(tmpdir(), prefix))
    directories.push(root)
    mkdirSync(join(root, 'pi-host'), { recursive: true })
    const dataDir = join(root, 'pi-host', 'workspace')
    writeFileSync(piHostOwnerPath(dataDir), '{')
    return { root, dataDir }
  }
  /** Everything beside the store but the record and the fixtures: nothing staged is left behind. */
  const leftovers = (root: string) =>
    readdirSync(join(root, 'pi-host')).filter(
      (name) =>
        name !== 'workspace' &&
        !name.endsWith('.owner.json') &&
        name !== 'parent-guard.mjs' &&
        name !== 'launcher.ts'
    )

  test('a malformed owner record is refused and left exactly as it is', () => {
    const { root, dataDir } = malformedStore('pi-host-owner-malformed-')
    const refused = harness({ root })
    try {
      expect(refused.launches).toEqual([])
      expect(refused.signals).toEqual([])
      expect(refused.states).toContain('owner_record_malformed')
      // Never renamed, removed or rewritten; and it is looked at again later.
      expect(readFileSync(piHostOwnerPath(dataDir), 'utf8')).toBe('{')
      expect(refused.timers.length).toBeGreaterThan(0)
      expect(leftovers(root)).toEqual([])
    } finally {
      refused.host.stop()
    }
  })

  test('concurrent launchers facing a malformed record both refuse and neither starts a host', () => {
    const { root, dataDir } = malformedStore('pi-host-owner-malformed-race-')
    const launcher = writeLauncher(root)
    let other: number | undefined
    // The other launcher runs in its own process while this one is about to publish.
    const first = harness({
      root,
      beforeOwnerPublish: () => {
        other = runLauncher(launcher, root, 7001)
      },
    })
    try {
      expect(other).toBe(0)
      expect(first.launches).toEqual([])
      expect(first.states).toContain('owner_record_malformed')
      expect(readFileSync(piHostOwnerPath(dataDir), 'utf8')).toBe('{')
      expect(leftovers(root)).toEqual([])
    } finally {
      first.host.stop()
    }
  }, 30_000)

  test('once the person removes the malformed record, exactly one launcher wins', () => {
    const { root, dataDir } = malformedStore('pi-host-owner-malformed-removed-')
    rmSync(piHostOwnerPath(dataDir))
    const launcher = writeLauncher(root)
    let other: number | undefined
    const first = harness({
      root,
      beforeOwnerPublish: () => {
        other = runLauncher(launcher, root, 7001)
      },
    })
    try {
      expect(first.launches.length + other!).toBe(1)
      expect(readPiHostOwner(dataDir)?.pid).toBe(first.launches.length === 1 ? 5001 : 7001)
      expect(leftovers(root)).toEqual([])
    } finally {
      first.host.stop()
    }
  }, 30_000)

  test('records the instance it launched and clears it when that instance exits', async () => {
    const { host, dataDir, launches } = harness()
    const owner = readPiHostOwner(dataDir)
    expect(owner).toEqual({ instanceId: launches[0]!.env.INSTANCE_ID!, pid: 5001, port: 3210 })
    expect(owner!.instanceId).toMatch(/^[0-9a-f-]{36}$/)
    launches[0]!.exit()
    await settle()
    expect(readPiHostOwner(dataDir)).toBeUndefined()
    host.stop()
  })

  test('a restart that cannot start its process is tried again', async () => {
    let attempts = 0
    const { host, dataDir, launches, timers, states } = harness({
      // The holder listing is a child process on a real machine, so the launch ends off its call.
      legacyHosts: () => Promise.resolve({ status: 'clear' }),
      onSpawn: () => {
        attempts += 1
        if (attempts === 2) throw new Error('spawn EAGAIN')
      },
    })
    const unhandled: unknown[] = []
    const seen = (error: unknown) => void unhandled.push(error)
    process.on('unhandledRejection', seen)
    try {
      await settle()
      expect(launches).toHaveLength(1)
      launches[0]!.exit()
      await settle()
      timers.at(-1)!.callback()
      await settle()
      expect(attempts).toBe(2)
      expect(states.at(-1)).toBe('exited')
      expect(readPiHostOwner(dataDir)).toBeUndefined()
      // The failed start scheduled another.
      timers.at(-1)!.callback()
      await settle()
      expect(launches).toHaveLength(2)
      expect(states.at(-1)).toBe('running')
      expect(unhandled).toEqual([])
    } finally {
      process.off('unhandledRejection', seen)
      await host.stop()
    }
  })

  test('a restart whose files cannot be written, as on a full disk, is tried again', async () => {
    const { host, dataDir, launches, timers, states } = harness()
    const guard = piHostParentGuardPath(dataDir)
    try {
      expect(launches).toHaveLength(1)
      launches[0]!.exit()
      await settle()
      // A directory in its place refuses the write as a full disk does.
      rmSync(guard)
      mkdirSync(guard)
      const restart = timers.at(-1)!
      restart.callback()
      await settle()
      expect(launches).toHaveLength(1)
      // Another try is scheduled, not only the one that just failed.
      expect(timers.at(-1)).not.toBe(restart)
      expect(host.notReadyReason?.()).toBe('PI_HOST_START_FAILED')
      // There is room again: the next try starts the host.
      rmSync(guard, { recursive: true })
      timers.at(-1)!.callback()
      await settle()
      expect(launches).toHaveLength(2)
      expect(states.at(-1)).toBe('running')
    } finally {
      await host.stop()
    }
  })

  test('stop is idempotent and resolves only after the host exits', async () => {
    const { host, launches, dataDir, timers, killAttempts } = harness({ killDoesNotExit: true })
    const stopping = host.stop()
    expect(host.stop()).toBe(stopping)
    expect(killAttempts()).toBe(1)
    timers.find((timer) => timer.ms === 10_000)!.callback()
    expect(await stopping).toBe(false)
    expect(readPiHostOwner(dataDir)).toBeDefined()
    const retry = host.stop()
    expect(killAttempts()).toBe(2)
    launches[0]!.exit()
    expect(await retry).toBe(true)
    expect(readPiHostOwner(dataDir)).toBeUndefined()
  })

  test('a failed signal waits for exit and leaves ownership held on timeout', async () => {
    const { host, launches, dataDir, timers, killAttempts } = harness({ killThrows: true })
    const stopping = host.stop()
    timers.find((timer) => timer.ms === 10_000)!.callback()
    expect(await stopping).toBe(false)
    expect(readPiHostOwner(dataDir)).toBeDefined()
    const retry = host.stop()
    expect(killAttempts()).toBe(2)
    launches[0]!.exit()
    expect(await retry).toBe(true)
  })

  test('an exit error keeps ownership recorded and is not treated as confirmation', async () => {
    const { host, launches, dataDir, states } = harness({ killDoesNotExit: true })
    const stopping = host.stop()
    launches[0]!.failExit()
    expect(await stopping).toBe(false)
    await settle()
    expect(readPiHostOwner(dataDir)).toBeDefined()
    expect(states).toContain('store_held')
    expect(await host.stop()).toBe(false)
  })

  test('leaves a responsive recorded owner alone and retries after it exits', async () => {
    let alive = true
    const { host, launches, signals, dataDir, timers } = harness({
      previous: PREVIOUS,
      previousHealth: () => (alive ? PREVIOUS.instanceId : 'down'),
      previousGone: () => !alive,
    })
    expect(launches).toHaveLength(0)
    await settle()
    expect(signals).toEqual([])
    expect(launches).toHaveLength(0)
    alive = false
    // Retry the recorded store-held timer after the previous process has exited.
    expect(timers.map((timer) => timer.ms)).toEqual([1_000])
    timers[0]!.callback()
    await settle()
    expect(launches).toHaveLength(1)
    expect(readPiHostOwner(dataDir)?.instanceId).toBe(launches[0]!.env.INSTANCE_ID!)
    host.stop()
  })

  test('a store another host holds is looked at every second at first, then every 30 seconds', async () => {
    let alive = true
    const { host, launches, signals, timers, advance } = harness({
      previous: PREVIOUS,
      previousHealth: () => (alive ? PREVIOUS.instanceId : 'down'),
      previousGone: () => !alive,
    })
    await settle()
    const look = async () => {
      const { callback, ms } = timers.at(-1)!
      advance(ms)
      callback()
      await settle()
    }
    for (let index = 0; index < 16; index += 1) await look()
    expect(timers.map((timer) => timer.ms)).toEqual([
      ...Array.from({ length: 15 }, () => 1_000),
      30_000,
      30_000,
    ])
    expect(launches).toHaveLength(0)
    expect(signals).toEqual([])
    alive = false
    await look()
    expect(launches).toHaveLength(1)
    host.stop()
  })

  test('starts only when an unresponsive recorded process is proven gone', async () => {
    for (const previousHealth of [
      () => 'down',
      () => 'f0000000-0000-4000-8000-000000000000',
    ] as const) {
      const { host, launches, signals } = harness({
        previous: PREVIOUS,
        previousHealth,
        previousGone: () => true,
      })
      await settle()
      expect(signals).toEqual([])
      expect(launches).toHaveLength(1)
      host.stop()
    }
    // A malformed record is never evidence of an owner, and never removed: nothing starts or
    // is signalled until the person removes it.
    const malformed = harness({ previous: { ...PREVIOUS, pid: 1 } })
    expect(malformed.launches).toHaveLength(0)
    expect(malformed.signals).toEqual([])
    expect(malformed.states).toContain('owner_record_malformed')
    malformed.host.stop()
  })

  test('an unresponsive recorded process that may still exist keeps the store held', async () => {
    const { host, launches, signals, states, timers } = harness({
      previous: PREVIOUS,
      previousHealth: () => 'down',
    })
    for (let index = 0; index < PI_HOST_PREVIOUS_STOP_MS / 250 + 4; index += 1) await settle()
    expect(signals).toEqual([])
    expect(launches).toHaveLength(0)
    expect(states).toEqual(['store_held'])
    // Asked again later rather than starting a second host on the store.
    expect(timers.map((timer) => timer.ms)).toEqual([1_000])
    host.stop()
  })

  test('a recorded id that now belongs to a later process does not hold the store', async () => {
    const held: LegacyPiHostHolder = { pid: 77, relation: 'unknown', ports: [] }
    for (const [previousStartedAfterMs, legacy, started] of [
      [60_000, [], 1],
      // The recorded host itself: it started before it was recorded.
      [-1_000, [], 0],
      // Another process still has the store open.
      [60_000, [held], 0],
    ] as const) {
      const { host, launches, signals } = harness({
        previous: PREVIOUS,
        previousStartedAfterMs,
        legacy: [...legacy],
      })
      await settle()
      expect(launches).toHaveLength(started)
      expect(signals).toEqual([])
      host.stop()
    }
  })

  test('recovers a recorded owner only when independently confirmed as an orphan', async () => {
    let alive = true
    const { host, launches, signals } = harness({
      previous: PREVIOUS,
      previousGone: () => !alive,
      previousHealth: () => (alive ? PREVIOUS.instanceId : 'down'),
      legacy: [{ pid: PREVIOUS.pid, relation: 'orphan', ports: [PREVIOUS.port] }],
      legacyHealth: () => (alive ? PREVIOUS.instanceId : 'down'),
      onSignal: () => {
        alive = false
      },
    })
    for (let index = 0; index < 6; index += 1) await settle()
    expect(signals).toEqual([[PREVIOUS.pid, 'SIGTERM']])
    expect(launches).toHaveLength(1)
    host.stop()
  })
})

describe('Pi host legacy orphans (no owner record)', () => {
  const ORPHAN = { pid: 86373, relation: 'orphan' as const, ports: [3211] }
  const ORPHAN_ID = 'dc0a3233-fc51-4cf8-afbd-d816f45c3ab5'

  test('stops an orphan that answers /health, waits for it to go, then starts', async () => {
    let exited = false
    let inspections = 0
    const { host, launches, signals } = harness({
      legacy: [ORPHAN],
      legacyHosts: () => {
        inspections += 1
        return exited ? { status: 'clear' } : { status: 'holders', holders: [ORPHAN] }
      },
      legacyHealth: () => ORPHAN_ID,
      legacyGone: () => exited,
      onSignal: () => {
        exited = true
      },
    })
    expect(launches).toHaveLength(0)
    for (let index = 0; index < 6; index += 1) await settle()
    expect(signals).toEqual([[ORPHAN.pid, 'SIGTERM']])
    expect(inspections).toBeGreaterThanOrEqual(2)
    expect(launches).toHaveLength(1)
    host.stop()
  })

  test('never signals or replaces a host whose shell is still running', async () => {
    const active = { ...ORPHAN, relation: 'active' as const }
    const { host, launches, signals, states, timers } = harness({
      legacyHosts: () => ({ status: 'holders', holders: [active] }),
      legacyGone: () => false,
    })
    for (let index = 0; index < PI_HOST_PREVIOUS_STOP_MS / 250 + 6; index += 1) await settle()
    expect(signals).toEqual([])
    expect(launches).toHaveLength(0)
    expect(states).toEqual(['store_held'])
    expect(timers.map((timer) => timer.ms)).toEqual([1_000])
    await host.stop()
  })

  test('never signals or replaces an unknown store holder', async () => {
    const unknown = { ...ORPHAN, relation: 'unknown' as const }
    const { host, launches, signals, states, timers } = harness({
      legacyHosts: () => ({ status: 'holders', holders: [unknown] }),
      legacyGone: () => false,
    })
    for (let index = 0; index < PI_HOST_PREVIOUS_STOP_MS / 250 + 6; index += 1) await settle()
    expect(signals).toEqual([])
    expect(launches).toHaveLength(0)
    expect(states).toEqual(['store_held'])
    expect(timers.map((timer) => timer.ms)).toEqual([1_000])
    // Named for serve's line and `adea status`, with the holder, not a guess at a damaged store.
    expect(host.notReadyReason?.()).toBe(`PI_HOST_STORE_HELD: in use by pid ${ORPHAN.pid}`)
    await host.stop()
  })

  test('the code a refusing host names is why it is not ready, until it is ready', async () => {
    const refusing = harness({ readyStatus: 503 })
    expect(refusing.launches).toHaveLength(1)
    expect(refusing.host.notReadyReason?.()).toBeUndefined()
    refusing.launches[0]!.onLine?.(
      JSON.stringify({
        level: 50,
        code: 'PI_HOST_DATA_DIRECTORY_NOT_PRIVATE',
        msg: 'C:\\Users\\me\\AppData grants BUILTIN\\Users read',
      })
    )
    // Only the code: the message names local paths and accounts.
    expect(refusing.host.notReadyReason?.()).toBe('PI_HOST_DATA_DIRECTORY_NOT_PRIVATE')
    await refusing.host.stop()

    // The same from a plain stderr line, the other way a host reports a refusal.
    const stderr = harness({ readyStatus: 503 })
    stderr.launches[0]!.onErrorLine?.('PI_HOST_DATA_DIRECTORY_NOT_PRIVATE: grant Users read')
    expect(stderr.host.notReadyReason?.()).toBe('PI_HOST_DATA_DIRECTORY_NOT_PRIVATE')
    await stderr.host.stop()

    const recovering = harness({ readyStatus: 200 })
    recovering.launches[0]!.onLine?.(
      JSON.stringify({ level: 'error', msg: 'PI_HOST_DATA_DIRECTORY_NOT_PRIVATE: fix the ACL' })
    )
    expect(recovering.host.notReadyReason?.()).toBe('PI_HOST_DATA_DIRECTORY_NOT_PRIVATE')
    recovering.timers.find((timer) => timer.ms !== 30_000)!.callback()
    await settle()
    expect(recovering.host.ready()).toBe(true)
    expect(recovering.host.notReadyReason?.()).toBeUndefined()
    // A ready host's warning (a refused turn) is not a reason it is not ready.
    recovering.launches[0]!.onLine?.(JSON.stringify({ level: 40, code: 'PI_HOST_TURN_REFUSED' }))
    expect(recovering.host.notReadyReason?.()).toBeUndefined()
    await recovering.host.stop()
  })

  test('reads a Pi host error code from a JSON field or its text, and nothing else', () => {
    expect(piHostErrorCode('{"level":50,"code":"PI_HOST_X_Y"}')).toBe('PI_HOST_X_Y')
    expect(piHostErrorCode('{"level":50,"code":"rm -rf"}')).toBeUndefined()
    expect(piHostErrorCode('refused: PI_HOST_DATA_DIRECTORY_NOT_PRIVATE (icacls ...)')).toBe(
      'PI_HOST_DATA_DIRECTORY_NOT_PRIVATE'
    )
    expect(piHostErrorCode('no code here')).toBeUndefined()
  })

  test('a host that dies because its port is taken reads as PI_HOST_PORT_IN_USE', () => {
    const fatal = (code: string) =>
      JSON.stringify({
        level: 'error',
        event: 'service.fatal',
        details: { source: 'startup', cause: [{ name: 'Error', code }] },
      })
    expect(piHostErrorCode(fatal('EADDRINUSE'))).toBe('PI_HOST_PORT_IN_USE')
    // Another startup failure names no port, and a cause outside a fatal event is not read.
    expect(piHostErrorCode(fatal('EACCES'))).toBeUndefined()
    expect(
      piHostErrorCode(
        JSON.stringify({ level: 'warn', details: { cause: [{ code: 'EADDRINUSE' }] } })
      )
    ).toBeUndefined()
  })

  test('a holder listing that answers later starts the host once it says clear, or holds on failure', async () => {
    let answer!: (inspection: LegacyStoreInspection) => void
    const clear = harness({
      legacyHosts: () => new Promise((resolve) => (answer = resolve)),
    })
    expect(clear.launches).toHaveLength(0)
    answer({ status: 'clear' })
    await settle()
    expect(clear.launches).toHaveLength(1)
    clear.host.stop()

    const failed = harness({ legacyHosts: () => Promise.reject(new Error('lsof failed')) })
    await settle()
    expect(failed.launches).toHaveLength(0)
    expect(failed.states).toEqual(['store_held'])
    failed.host.stop()
  })

  test('does not launch when handle enumeration is unavailable or throws', () => {
    const unsupported = harness({
      legacyHosts: () => ({ status: 'unavailable', reason: 'unsupported_platform' }),
    })
    expect(unsupported.launches).toHaveLength(0)
    expect(unsupported.signals).toEqual([])
    expect(unsupported.states).toEqual(['store_held'])
    expect(unsupported.timers.map((timer) => timer.ms)).toEqual([30_000])
    // Named to the shell, so serve says why the host cannot start instead of guessing at the store.
    expect(unsupported.host.notReadyReason?.()).toBe(
      'PI_HOST_STORE_INSPECTION_UNAVAILABLE: unsupported_platform'
    )
    unsupported.host.stop()
    expect(unsupported.host.notReadyReason?.()).toBeUndefined()

    const failed = harness({
      legacyHosts: () => {
        throw new Error('lsof failed')
      },
    })
    expect(failed.launches).toHaveLength(0)
    expect(failed.signals).toEqual([])
    expect(failed.states).toEqual(['store_held'])
    // A listing that threw is named as such, not as a damaged store.
    expect(failed.host.notReadyReason?.()).toBe(
      'PI_HOST_STORE_INSPECTION_UNAVAILABLE: store_inspection_failed'
    )
    failed.host.stop()
  })

  test('never signals a candidate whose port does not answer as a Pi host', async () => {
    const { host, launches, signals } = harness({
      legacy: [ORPHAN],
      legacyHealth: () => 'down',
      legacyGone: () => true,
    })
    for (let index = 0; index < 4; index += 1) await settle()
    expect(signals).toEqual([])
    expect(launches).toHaveLength(1)
    host.stop()
  })

  test('starts nothing while an orphan keeps answering after SIGTERM', async () => {
    const { host, launches, signals, states, timers } = harness({
      legacy: [ORPHAN],
      legacyHealth: () => ORPHAN_ID,
    })
    for (let index = 0; index < PI_HOST_PREVIOUS_STOP_MS / 250 + 6; index += 1) await settle()
    expect(signals).toEqual([[ORPHAN.pid, 'SIGTERM']])
    expect(launches).toHaveLength(0)
    expect(states).toEqual(['store_held'])
    expect(timers.map((timer) => timer.ms)).toEqual([1_000])
    host.stop()
  })

  test('keeps the store held when health goes down but the orphan has not exited', async () => {
    let signalled = false
    const { host, launches, signals, states } = harness({
      legacy: [ORPHAN],
      legacyHealth: () => (signalled ? 'down' : ORPHAN_ID),
      legacyGone: () => false,
      onSignal: () => {
        signalled = true
      },
    })
    for (let index = 0; index < PI_HOST_PREVIOUS_STOP_MS / 250 + 6; index += 1) await settle()
    expect(signals).toEqual([[ORPHAN.pid, 'SIGTERM']])
    expect(launches).toHaveLength(0)
    expect(states).toEqual(['store_held'])
    await host.stop()
  })

  test('keeps an unresponsive candidate held without signalling it', async () => {
    const { host, launches, signals, states } = harness({
      legacy: [ORPHAN],
      legacyHealth: () => 'down',
      legacyGone: () => false,
    })
    for (let index = 0; index < PI_HOST_PREVIOUS_STOP_MS / 250 + 6; index += 1) await settle()
    expect(signals).toEqual([])
    expect(launches).toHaveLength(0)
    expect(states).toEqual(['store_held'])
    await host.stop()
  })

  test('the recorded owner is released first, then the orphans', async () => {
    let exited = false
    const { host, launches, signals } = harness({
      previous: PREVIOUS,
      previousHealth: () => 'down',
      previousGone: () => true,
      legacy: [ORPHAN],
      legacyHealth: () => ORPHAN_ID,
      legacyGone: () => exited,
      onSignal: () => {
        exited = true
      },
    })
    for (let index = 0; index < 8; index += 1) await settle()
    expect(signals).toEqual([[ORPHAN.pid, 'SIGTERM']])
    expect(launches).toHaveLength(1)
    host.stop()
  })
})

describe('Pi host provenance', () => {
  test('reports the pinned release and the exact bundle digest', () => {
    const sha256 = 'c'.repeat(64)
    const env = piHostEnvironment({
      dataDir: '/data/pi',
      port: 3210,
      pairing,
      localServicePublicKey: identity.localServicePublicKey,
      bundle: { path: '/app/pi-host.js', sha256, release: 'workspace-v8.0.0' },
      inherited: {},
    })
    expect(env.SERVICE_VERSION).toBe('workspace-v8.0.0')
    expect(env.COMMIT_SHA).toBe(`sha256:${sha256}`)
    const unpinned = piHostEnvironment({
      dataDir: '/data/pi',
      port: 3210,
      pairing,
      localServicePublicKey: identity.localServicePublicKey,
      bundle: { path: '/tmp/pi-host.js', sha256 },
      inherited: {},
    })
    expect(unpinned.SERVICE_VERSION).toBe('unreleased')
  })
})
