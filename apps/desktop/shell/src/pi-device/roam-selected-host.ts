// Backend-only owner for the active desktop profile's managed Roam directory.
// The verified release is supplied by its existing packaging owner. Roam's
// CLI and supervisor own worker/process lifecycle; this adapter never signals
// a PID, reads a store, discovers independent installs, or emits owner links.
import { createHash, randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'

import { parseDesktopProfile } from '../desktop-profile'
import type { DesktopIdentityAuthority, Scope } from '../dev-runtime/channel/identity'
import { windowsSystemEnv } from '../env-path'
import { captureOutput, type Captured } from '../supervision/capture'
import { buildComponentEnv } from '../supervision/process-adapter'
import { roamDirectoryPort } from './roam-private-directory'
import { probeRoamRelease, roamReleaseCommand, type StagedRoamRelease } from './roam-release'

export type LocalRoamHostBinding = Readonly<{
  // Trusted shell's verified instance identity and current launch generation;
  // the port alone cannot identify an instance.
  instanceId: string
  generation: string
  port: number
  scope: Scope
}>

type Run = (argv: readonly string[]) => Promise<Captured>
type LocalIdentity = Pick<
  DesktopIdentityAuthority,
  'currentScope' | 'assertCommandScope' | 'assertLocalNodeEligible' | 'onBindingChanged'
>

type Options = Readonly<{
  // The trusted shell profile and data-directory owner supplies these values,
  // never renderer commands; no independent discovery/adoption or fallback.
  profile: string | null
  dataDir: string
  identity: LocalIdentity
  // A launch owner may supply its existing isolated process capture port.
  run?: Run
}> &
  StagedRoamRelease

type InstanceDirectory = Readonly<{ path: string; identity: string }>
type RunningStatus = Readonly<{ port: number; launch: string }>
type Observation =
  | { kind: 'fresh' }
  | { kind: 'stopped'; instance: InstanceDirectory }
  | { kind: 'running'; instance: InstanceDirectory; observed: RunningStatus }
  | { kind: 'unavailable' }

type Discovery = Readonly<{ name: string; state: Observation['kind'] }>
const unavailable = { kind: 'unavailable' } as const

function sameScope(a: Scope, b: Scope): boolean {
  return (
    a.accountId === b.accountId &&
    a.workspaceId === b.workspaceId &&
    a.runtimeNodeId === b.runtimeNodeId
  )
}

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT'
}

function positiveInteger(value: string | undefined, maximum: number): number | undefined {
  if (!value || !/^[1-9][0-9]*$/.test(value)) return undefined
  const n = Number(value)
  return Number.isSafeInteger(n) && n <= maximum ? n : undefined
}

// Roam's released `list --json` is versioned but only lists standard named
// installations, not explicit --dir instances, and omits launch/version identity.
// `status --json` is unsupported. Accept only the precise status shape confirmed
// by the resolved release and fail closed on change (no internal socket protocol).
// Roam adds to that shape after trouble, and an instance that had some must still start: why the
// last start failed, until one works; the failed starts before this one; and plugins that fail.
export function parseStatus(
  result: Captured,
  directory: string,
  version: string
): RunningStatus | 'stopped' | undefined {
  const lines = result.stdout.replace(/\r\n/g, '\n').trimEnd().split('\n')
  if (
    result.exitCode === 1 &&
    lines[0] === 'not running' &&
    lines[1] === `  data directory  ${directory}` &&
    (lines.length === 2 ||
      /^ {2}last start {6}failed \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(lines[2] ?? ''))
  )
    return 'stopped'
  if (result.exitCode !== 0 || lines[0] !== 'running') return undefined
  if (
    !/^(?: {2}failed starts {3}\S.*\n)?(?: {2}failing {9}\S.*\n)?$/.test(
      lines
        .slice(8)
        .map((line) => `${line}\n`)
        .join('')
    )
  )
    return undefined
  const names = ['data directory', 'port', 'pid', 'supervisor', 'workers', 'version', 'started']
  const values = names.map((name, i) => {
    const prefix = `  ${name.padEnd(16)}`
    return lines[i + 1]?.startsWith(prefix) ? lines[i + 1]?.slice(prefix.length) : undefined
  })
  const [dataDir, portText, pidText, supervisorText, workers, actualVersion, started] = values
  const port = positiveInteger(portText, 65535)
  const pid = positiveInteger(pidText, 0x7fff_ffff)
  const supervisor = positiveInteger(supervisorText, 0x7fff_ffff)
  if (
    dataDir !== directory ||
    port === undefined ||
    pid === undefined ||
    supervisor === undefined ||
    pid === supervisor ||
    !workers ||
    !/^(?:none|[1-9][0-9]*(?: [1-9][0-9]*)*)$/.test(workers) ||
    actualVersion !== version ||
    !started ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(started) ||
    !Number.isFinite(Date.parse(started))
  )
    return undefined
  return { port, launch: `${pid}:${supervisor}:${started}` }
}

/** @public Selected, profile-owned local Roam lifecycle; opt-in backend only. */
export function createSelectedRoamHost(options: Options) {
  const name = parseDesktopProfile(options.profile ?? undefined) ?? 'default'
  const platform = process.platform
  // Each system proves private storage its own way; one without a proof is refused.
  const directories = roamDirectoryPort()
  // The official Mac payload is darwin-arm64. Treat it only as the
  // independently verified staged copy; never infer a layout or use PATH.
  const supported =
    (platform === 'darwin' || platform === 'linux' || platform === 'win32') &&
    !!directories &&
    (options.layout !== 'mac-payload' || (platform === 'darwin' && process.arch === 'arm64'))
  const identity = options.identity
  let root: string | undefined
  let rootIdentity: string | undefined
  let generation = 0
  let busy = false
  let disposed = false
  let selected: { host: LocalRoamHostBinding; launch: string } | undefined
  try {
    if (
      directories &&
      supported &&
      isAbsolute(options.dataDir) &&
      isAbsolute(options.releaseRoot)
    ) {
      root = realpathSync(options.dataDir)
      rootIdentity = directories.identity(root, 'profile')
    }
  } catch {
    // An absent, uncertain, or foreign profile is unavailable; never recreate it here.
  }
  const managedRoot = root ? join(root, 'roam') : undefined
  const directory = managedRoot ? join(managedRoot, name) : undefined
  const invalidate = () => {
    generation++
    selected = undefined
  }
  const unsubscribe = identity.onBindingChanged(invalidate)
  const scope = (): Scope => {
    const current = identity.currentScope()
    identity.assertCommandScope(current)
    identity.assertLocalNodeEligible()
    return { ...current }
  }
  const guard = (started: number, expected: Scope) => {
    if (disposed || started !== generation || !sameScope(expected, scope())) {
      throw new Error('Roam selection changed')
    }
  }
  const command = (() => {
    if (!supported) return undefined
    try {
      return roamReleaseCommand(platform, options.releaseRoot, options.layout)
    } catch {
      return undefined
    }
  })()
  const run: Run =
    options.run ??
    ((argv) => {
      const runtime = process.env.XDG_RUNTIME_DIR
      const env = buildComponentEnv(process.env, {
        ...windowsSystemEnv(),
        ...(runtime && isAbsolute(runtime) ? { XDG_RUNTIME_DIR: runtime } : {}),
      })
      return captureOutput(argv, {
        timeoutMs: 180_000,
        maxBytes: 64 * 1024,
        env,
        windowsHide: true,
      })
    })

  function instance(): InstanceDirectory | undefined {
    if (!root || !rootIdentity || !managedRoot || !directory || !command || !directories) {
      throw new Error('Roam private profile unavailable')
    }
    if (directories.identity(root, 'profile') !== rootIdentity)
      throw new Error('Roam profile replaced')
    for (const path of [managedRoot, directory]) {
      try {
        directories.identity(path, 'private')
      } catch (error) {
        if (!missing(error)) throw error
        return undefined
      }
    }
    const id = directories.identity(directory, 'private')
    return {
      path: directory,
      identity: createHash('sha256').update(`${name}\0${directory}\0${id}`).digest('hex'),
    }
  }

  function createFresh(): InstanceDirectory {
    if (!root || !rootIdentity || !managedRoot || !directory || !directories || instance()) {
      throw new Error('Roam instance is no longer fresh')
    }
    if (directories.identity(root, 'profile') !== rootIdentity)
      throw new Error('Roam profile replaced')
    try {
      directories.identity(managedRoot, 'private')
    } catch (error) {
      if (!missing(error)) throw error
      directories.create(managedRoot)
    }
    // Exclusive create: a concurrent external adoption is not ours to start.
    directories.create(directory)
    const result = instance()
    if (!result) throw new Error('Roam instance disappeared')
    return result
  }

  const invoke = (target: string, ...args: string[]) => {
    if (!command) throw new Error('Roam runtime unavailable')
    return run([...command, ...args, '--dir', target])
  }

  async function observe(started: number, expected: Scope): Promise<Observation> {
    if (
      !directory ||
      !command ||
      (platform !== 'linux' && platform !== 'darwin' && platform !== 'win32')
    )
      return unavailable
    const before = instance()
    const verified = await probeRoamRelease(
      {
        platform,
        releaseRoot: options.releaseRoot,
        instanceRoot: directory,
        manifest: options.manifest,
        packageMetadata: options.packageMetadata,
        layout: options.layout,
        payloadMetadata: options.payloadMetadata,
      },
      run
    )
    guard(started, expected)
    const after = instance()
    if (before?.identity !== after?.identity) return unavailable
    if (!after) return { kind: 'fresh' }
    const result = await invoke(directory, 'status')
    guard(started, expected)
    if (instance()?.identity !== after.identity) return unavailable
    const observed = parseStatus(result, directory, verified.roam)
    if (observed === 'stopped') return { kind: 'stopped', instance: after }
    if (!observed) return unavailable
    return { kind: 'running', instance: after, observed }
  }

  function assign(observation: Observation, expected: Scope): LocalRoamHostBinding | undefined {
    if (observation.kind !== 'running') {
      selected = undefined
      return undefined
    }
    const { instance: found, observed } = observation
    if (
      !selected ||
      selected.host.instanceId !== found.identity ||
      selected.launch !== observed.launch ||
      selected.host.port !== observed.port ||
      !sameScope(selected.host.scope, expected)
    ) {
      selected = {
        host: {
          instanceId: found.identity,
          generation: randomUUID(),
          port: observed.port,
          scope: { ...expected },
        },
        launch: observed.launch,
      }
    }
    return { ...selected.host, scope: { ...selected.host.scope } }
  }

  async function exclusive<T>(
    fallback: T,
    work: (started: number, expected: Scope) => Promise<T>
  ): Promise<T> {
    if (busy || disposed) return fallback
    busy = true
    const started = generation
    try {
      const expected = scope()
      return await work(started, expected)
    } catch {
      selected = undefined
      return fallback
    } finally {
      busy = false
    }
  }

  const refresh = () =>
    exclusive<LocalRoamHostBinding | undefined>(undefined, async (started, expected) => {
      const observation = await observe(started, expected)
      guard(started, expected)
      return assign(observation, expected)
    })
  const discover = () =>
    exclusive<Discovery>({ name, state: 'unavailable' }, async (started, expected) => {
      const observation = await observe(started, expected)
      guard(started, expected)
      assign(observation, expected)
      return { name, state: observation.kind }
    })

  const start = () =>
    exclusive<LocalRoamHostBinding | undefined>(undefined, async (started, expected) => {
      const previous = await observe(started, expected)
      guard(started, expected)
      if (previous.kind === 'running') return assign(previous, expected)
      selected = undefined
      if (previous.kind !== 'fresh' && previous.kind !== 'stopped') return undefined
      const target = previous.kind === 'fresh' ? createFresh() : instance()
      if (
        !target ||
        (previous.kind === 'stopped' && target.identity !== previous.instance.identity)
      )
        return undefined
      // A native start may print a private owner link. Capture only the exit code;
      // never return, parse, or log its output; the sign-in contract is separate.
      const result = await invoke(target.path, 'start', '--port', '0')
      guard(started, expected)
      if (result.exitCode !== 0 || instance()?.identity !== target.identity) return undefined
      const next = await observe(started, expected)
      guard(started, expected)
      return assign(next, expected)
    })

  const restart = () =>
    exclusive<LocalRoamHostBinding | undefined>(undefined, async (started, expected) => {
      const previous = await observe(started, expected)
      guard(started, expected)
      selected = undefined
      if (previous.kind !== 'running') return undefined
      const result = await invoke(previous.instance.path, 'restart', '--port', '0')
      guard(started, expected)
      if (result.exitCode !== 0 || instance()?.identity !== previous.instance.identity)
        return undefined
      const next = await observe(started, expected)
      guard(started, expected)
      if (next.kind !== 'running' || next.observed.launch === previous.observed.launch)
        return undefined
      return assign(next, expected)
    })

  async function stopSelected(started: number, expected: Scope): Promise<boolean> {
    const previous = await observe(started, expected)
    guard(started, expected)
    selected = undefined
    if (previous.kind === 'fresh' || previous.kind === 'stopped') return true
    if (previous.kind !== 'running') return false
    const result = await invoke(previous.instance.path, 'stop', '--wait', '10')
    guard(started, expected)
    if (result.exitCode !== 0 || instance()?.identity !== previous.instance.identity) return false
    const next = await observe(started, expected)
    guard(started, expected)
    return next.kind === 'stopped'
  }

  const dispose = () => {
    if (disposed) return
    disposed = true
    invalidate()
    unsubscribe()
  }

  const stop = () => exclusive(false, stopSelected)
  // Retire this owner inside the same lifecycle operation as the confirmed
  // stop, before another start can be admitted. An unconfirmed stop must be
  // reported, not silently treated as a successful quit.
  const quit = () =>
    exclusive(false, async (started, expected) => {
      if (!(await stopSelected(started, expected))) return false
      dispose()
      return true
    })

  return {
    currentHost(): LocalRoamHostBinding | undefined {
      if (disposed || busy || !selected) return undefined
      try {
        if (
          !sameScope(selected.host.scope, scope()) ||
          instance()?.identity !== selected.host.instanceId
        ) {
          invalidate()
          return undefined
        }
        return { ...selected.host, scope: { ...selected.host.scope } }
      } catch {
        invalidate()
        return undefined
      }
    },
    refresh,
    discover,
    start,
    restart,
    stop,
    quit,
    // Background choice: release backend ownership and invalidate admission;
    // supervisor remains running. Quit uses explicit successful stop first.
    dispose,
  }
}
