// One Pi host per store (adea #1961): the host never outlives the shell that started it, and a
// launch stops the instance a previous shell left on the same store before starting its own.
import { afterEach, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  PI_HOST_PARENT_GUARD_SOURCE,
  PI_HOST_PREVIOUS_STOP_MS,
  piHostEnvironment,
  piHostOwnerPath,
  piHostParentGuardPath,
  readPiHostOwner,
  startPiHost,
  type PiHostState,
} from '../shell/src/pi-device/host'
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
    /** What the previous instance's /health says, per probe; 'down' refuses the connection. */
    previousHealth?: () => string | 'down'
    /** Orphans an older build left (process checks passed), and what each port's /health says. */
    legacy?: ReadonlyArray<{ pid: number; ports: number[] }>
    legacyHealth?: (port: number) => string | 'down'
  }> = {}
) {
  const directory = mkdtempSync(join(tmpdir(), 'pi-host-owner-'))
  directories.push(directory)
  const bundle = join(directory, 'pi-host.js')
  writeFileSync(bundle, 'console.log("pi-host")')
  const sha256 = createHash('sha256').update(readFileSync(bundle)).digest('hex')
  const dataDir = join(directory, 'pi-host', 'workspace')
  if (options.previous) {
    mkdirSync(join(directory, 'pi-host'), { recursive: true })
    writeFileSync(piHostOwnerPath(dataDir), JSON.stringify(options.previous))
  }
  let clock = 0
  const launches: Array<{ argv: string[]; env: Record<string, string>; exit: () => void }> = []
  const signals: Array<[number, string]> = []
  const states: PiHostState[] = []
  const timers: Array<{ callback: () => void; ms: number }> = []
  const host = startPiHost({
    bundle: { path: bundle, sha256, release: 'workspace-v8.0.0' },
    dataDir,
    port: 3210,
    pairing,
    identity,
    runtime: '/Applications/Adea.app/bun',
    spawn: (argv, env) => {
      let exit!: () => void
      const exited = new Promise<number>((resolve) => (exit = () => resolve(143)))
      launches.push({ argv, env, exit })
      return { exited, kill: () => exit(), pid: 5000 + launches.length }
    },
    legacyHosts: () => options.legacy ?? [],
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
        return new Response('{}', { status: 503 })
      const health = options.previousHealth?.() ?? 'down'
      if (health === 'down') throw new Error('connection refused')
      return new Response(JSON.stringify({ status: 'ok', metadata: { instanceId: health } }))
    }) as unknown as typeof fetch,
    signal: (pid, name) => signals.push([pid, name]),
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
  })
  return { host, dataDir, directory, launches, signals, states, timers }
}

describe('Pi host parent guard', () => {
  test('every launch preloads the guard, written beside the store', () => {
    const { host, dataDir, launches } = harness()
    expect(launches).toHaveLength(1)
    const guard = piHostParentGuardPath(dataDir)
    expect(launches[0]!.argv).toEqual([
      '/Applications/Adea.app/bun',
      '--preload',
      guard,
      expect.stringMatching(/pi-host\.js$/),
    ])
    expect(readFileSync(guard, 'utf8')).toBe(PI_HOST_PARENT_GUARD_SOURCE)
    host.stop()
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
      join(directory, 'shell.mjs'),
      `import { writeFileSync } from 'node:fs'
const child = Bun.spawn([process.execPath, '--preload', ${JSON.stringify(guard)}, ${JSON.stringify(join(directory, 'host.mjs'))}], { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' })
writeFileSync(${JSON.stringify(childPid)}, String(child.pid))
setInterval(() => {}, 1000)
`
    )
    const shell = Bun.spawn([process.execPath, join(directory, 'shell.mjs')], {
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
    await Bun.sleep(300)
    shell.kill('SIGKILL')
    await shell.exited
    expect(await waitFor(() => existsSync(marker), 5_000)).toBe(true)
    expect(readFileSync(marker, 'utf8')).toBe('SIGTERM')
  }, 15_000)
})

describe('Pi host store ownership', () => {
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

  test('stops a previous instance that answers with its recorded id, then starts', async () => {
    let answers = 2
    const { host, launches, signals, dataDir } = harness({
      previous: PREVIOUS,
      previousHealth: () => (answers-- > 0 ? PREVIOUS.instanceId : 'down'),
    })
    expect(launches).toHaveLength(0)
    await settle()
    await settle()
    expect(signals).toEqual([[PREVIOUS.pid, 'SIGTERM']])
    expect(launches).toHaveLength(1)
    expect(readPiHostOwner(dataDir)?.instanceId).toBe(launches[0]!.env.INSTANCE_ID!)
    host.stop()
  })

  test('never signals a recorded pid whose port does not answer with that instance id', async () => {
    for (const previousHealth of [
      () => 'down',
      () => 'f0000000-0000-4000-8000-000000000000',
    ] as const) {
      const { host, launches, signals } = harness({ previous: PREVIOUS, previousHealth })
      await settle()
      expect(signals).toEqual([])
      expect(launches).toHaveLength(1)
      host.stop()
    }
    // A malformed record is no evidence at all: start at once.
    const malformed = harness({ previous: { ...PREVIOUS, pid: 1 } })
    expect(malformed.launches).toHaveLength(1)
    expect(malformed.signals).toEqual([])
    malformed.host.stop()
  })

  test('starts nothing on a store a previous instance keeps holding', async () => {
    const { host, launches, signals, states, timers } = harness({
      previous: PREVIOUS,
      previousHealth: () => PREVIOUS.instanceId,
    })
    for (let index = 0; index < PI_HOST_PREVIOUS_STOP_MS / 250 + 4; index += 1) await settle()
    expect(signals).toEqual([[PREVIOUS.pid, 'SIGTERM']])
    expect(launches).toHaveLength(0)
    expect(states).toEqual(['store_held'])
    // Asked again later rather than starting a second host on the store.
    expect(timers.map((timer) => timer.ms)).toEqual([30_000])
    host.stop()
  })
})

describe('Pi host legacy orphans (no owner record)', () => {
  const ORPHAN = { pid: 86373, ports: [3211] }
  const ORPHAN_ID = 'dc0a3233-fc51-4cf8-afbd-d816f45c3ab5'

  test('stops an orphan that answers /health, waits for it to go, then starts', async () => {
    let answers = 2
    const { host, launches, signals } = harness({
      legacy: [ORPHAN],
      legacyHealth: () => (answers-- > 0 ? ORPHAN_ID : 'down'),
    })
    expect(launches).toHaveLength(0)
    for (let index = 0; index < 6; index += 1) await settle()
    expect(signals).toEqual([[ORPHAN.pid, 'SIGTERM']])
    expect(launches).toHaveLength(1)
    host.stop()
  })

  test('never signals a candidate whose port does not answer as a Pi host', async () => {
    const { host, launches, signals } = harness({ legacy: [ORPHAN], legacyHealth: () => 'down' })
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
    expect(timers.map((timer) => timer.ms)).toEqual([30_000])
    host.stop()
  })

  test('the recorded owner is released first, then the orphans', async () => {
    let previous = 1
    let orphan = 1
    const { host, launches, signals } = harness({
      previous: PREVIOUS,
      previousHealth: () => (previous-- > 0 ? PREVIOUS.instanceId : 'down'),
      legacy: [ORPHAN],
      legacyHealth: () => (orphan-- > 0 ? ORPHAN_ID : 'down'),
    })
    for (let index = 0; index < 8; index += 1) await settle()
    expect(signals).toEqual([
      [PREVIOUS.pid, 'SIGTERM'],
      [ORPHAN.pid, 'SIGTERM'],
    ])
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
