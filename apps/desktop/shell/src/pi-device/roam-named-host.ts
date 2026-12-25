// Read-only selection of independent, named Roam instances. The managed owner
// remains separate and is the only owner allowed to start or stop its instance.
import { createHash, randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { basename, isAbsolute, join, relative } from 'node:path'

import { parseDesktopProfile } from '../desktop-profile'
import type { Scope } from '../dev-runtime/channel/identity'
import { captureOutput } from '../supervision/capture'
import { buildComponentEnv } from '../supervision/process-adapter'
import type { LocalRoamHostBinding } from './roam-identity-binding'
import { roamDirectoryPort } from './roam-private-directory'
import { probeRoamRelease, roamReleaseCommand } from './roam-release'
import { parseStatus, sameScope, type createSelectedRoamHost } from './roam-selected-host'

type Options = Parameters<typeof createSelectedRoamHost>[0]
type Run = NonNullable<Options['run']>
type InstanceDirectory = Readonly<{ path: string; identity: string }>

type NamedRoamRow = Readonly<{
  name: string
  state: 'running' | 'stopped'
  dataDir: string
  port?: number
}>
type NamedRoamDiscovery = Readonly<{ name: string; state: NamedRoamRow['state'] }>

const namedStates = new Set([
  'running',
  'stopped',
  'starting',
  'notAnswering',
  'supervisorNotAnswering',
  'unproven',
  'supervisorUnproven',
  'unknown',
])

function namedPi(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z0-9][a-z0-9_-]{0,31}$/.test(value)
}

function namedObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('invalid Roam named-instance reply')
  }
  return value as Record<string, unknown>
}

function namedPort(port: unknown): port is number {
  return typeof port === 'number' && Number.isInteger(port) && port >= 1 && port <= 65535
}

function namedRows(text: string): NamedRoamRow[] {
  const reply = namedObject(JSON.parse(text))
  if (reply.v !== 1 || !Array.isArray(reply.pis) || Object.keys(reply).length !== 2) {
    throw new Error('unsupported Roam named-instance list')
  }
  const names = new Set<string>()
  const paths = new Set<string>()
  const rows: NamedRoamRow[] = []
  for (const value of reply.pis) {
    const row = namedObject(value)
    const { name, state, dataDir, port, error } = row
    if (
      !namedPi(name) ||
      typeof state !== 'string' ||
      !namedStates.has(state) ||
      typeof dataDir !== 'string' ||
      !isAbsolute(dataDir) ||
      dataDir.length > 4096 ||
      names.has(name) ||
      paths.has(dataDir) ||
      (port !== undefined && !namedPort(port)) ||
      (state === 'unknown'
        ? typeof error !== 'string' || port !== undefined
        : error !== undefined) ||
      Object.keys(row).some((key) => !['name', 'state', 'dataDir', 'port', 'error'].includes(key))
    ) {
      throw new Error('ambiguous or malformed Roam named-instance list')
    }
    names.add(name)
    paths.add(dataDir)
    if (state === 'running' || state === 'stopped') {
      if (state === 'running' && port === undefined) throw new Error('missing Roam running port')
      rows.push({ name, state, dataDir, ...(port === undefined ? {} : { port }) })
    }
  }
  return rows
}

function containsDirectory(parent: string, target: string): boolean {
  const path = relative(parent, target)
  return path === '' || (!isAbsolute(path) && path !== '..' && !path.startsWith('../'))
}

const copyHost = (host: LocalRoamHostBinding) => ({ ...host, scope: { ...host.scope } })

/** @public Explicit, read-only selection of an independently installed, running named Pi.
 * This is not its process owner; there are deliberately no lifecycle or enrollment commands.
 * The backend must still verify native sign-in, workspace mapping, and request scope. */
export function createNamedRoamHostSelection(options: Options) {
  const platform = process.platform
  const directories = roamDirectoryPort()
  const identity = options.identity
  let profileRoot: string | undefined
  let rootIdentity: string | undefined
  let command: readonly [string, string] | undefined
  try {
    if (
      (platform === 'linux' || platform === 'darwin') &&
      directories &&
      isAbsolute(options.dataDir) &&
      (options.layout !== 'mac-payload' || (platform === 'darwin' && process.arch === 'arm64'))
    ) {
      profileRoot = realpathSync(options.dataDir)
      rootIdentity = directories.identity(profileRoot, 'profile')
      command = roamReleaseCommand(platform, options.releaseRoot, options.layout)
    }
  } catch {
    // No eligible private profile or release.
  }

  const run: Run =
    options.run ??
    ((argv) => {
      const runtime = process.env.XDG_RUNTIME_DIR
      return captureOutput(argv, {
        timeoutMs: 30_000,
        maxBytes: 64 * 1024,
        env: buildComponentEnv(
          process.env,
          runtime && isAbsolute(runtime) ? { XDG_RUNTIME_DIR: runtime } : {}
        ),
      })
    })
  let revision = 0
  let disposed = false
  let busy = false
  let selected:
    | { name: string; instance: InstanceDirectory; launch: string; host: LocalRoamHostBinding }
    | undefined

  const invalidate = () => {
    revision++
    selected = undefined
  }
  const unsubscribe = identity.onBindingChanged(invalidate)
  const scope = () => {
    if (
      !profileRoot ||
      !rootIdentity ||
      !command ||
      !directories ||
      directories.identity(profileRoot, 'profile') !== rootIdentity
    ) {
      throw new Error('Roam profile unavailable')
    }
    const current = identity.currentScope()
    identity.assertCommandScope(current)
    identity.assertLocalNodeEligible()
    return { ...current }
  }
  const guard = (started: number, expected: Scope) => {
    if (disposed || revision !== started || !sameScope(expected, scope())) {
      throw new Error('Roam named selection changed')
    }
  }

  function privateInstance(row: NamedRoamRow): InstanceDirectory {
    if (
      !profileRoot ||
      !directories ||
      basename(row.dataDir) !== row.name ||
      containsDirectory(profileRoot, row.dataDir) ||
      containsDirectory(row.dataDir, profileRoot)
    ) {
      throw new Error('Roam named instance overlaps the active managed profile')
    }
    const id = directories.identity(row.dataDir, 'private')
    return {
      path: row.dataDir,
      identity: createHash('sha256')
        .update(`named\0${row.name}\0${row.dataDir}\0${id}`)
        .digest('hex'),
    }
  }

  const invoke = async (...args: string[]) => {
    if (!command) throw new Error('Roam runtime unavailable')
    return run([...command, ...args])
  }

  async function query(...args: string[]) {
    const result = await invoke(...args)
    if (result.exitCode !== 0) throw new Error('Roam named-instance query refused')
    return result.stdout
  }

  async function list(started: number, expected: Scope) {
    if (!profileRoot || (platform !== 'linux' && platform !== 'darwin')) {
      throw new Error('Roam profile unavailable')
    }
    const verified = await probeRoamRelease(
      {
        ...options,
        platform,
        instanceRoot: join(
          profileRoot,
          'roam',
          parseDesktopProfile(options.profile ?? undefined) ?? 'default'
        ),
      },
      run
    )
    guard(started, expected)
    const rows = namedRows(await query('list', '--json'))
    guard(started, expected)
    return { rows, version: verified.roam }
  }

  async function observe(name: string, started: number, expected: Scope) {
    const { rows, version } = await list(started, expected)
    const row = rows.find((candidate) => candidate.name === name && candidate.state === 'running')
    if (!row) return undefined
    const instance = privateInstance(row)
    const paths = namedObject(JSON.parse(await query('paths', '--pi', name, '--json')))
    guard(started, expected)
    if (
      paths.data !== instance.path ||
      paths.sources !== join(instance.path, 'plugin-sources') ||
      paths.copies !== join(instance.path, 'plugin-copies') ||
      privateInstance(row).identity !== instance.identity
    )
      return undefined
    const result = await invoke('status', '--pi', name)
    guard(started, expected)
    const observed = parseStatus(result, instance.path, version)
    if (
      !observed ||
      observed === 'stopped' ||
      observed.port !== row.port ||
      privateInstance(row).identity !== instance.identity
    )
      return undefined
    return { instance, observed }
  }

  async function exclusive<T>(
    fallback: T,
    work: (started: number, expected: Scope) => Promise<T>
  ): Promise<T> {
    if (busy || disposed) return fallback
    busy = true
    const started = revision
    try {
      const expected = scope()
      return await work(started, expected)
    } catch {
      invalidate()
      return fallback
    } finally {
      busy = false
    }
  }

  return {
    discover: () =>
      exclusive<NamedRoamDiscovery[] | undefined>(undefined, async (started, expected) => {
        const { rows } = await list(started, expected)
        const visible: NamedRoamDiscovery[] = []
        for (const row of rows) {
          try {
            privateInstance(row)
            visible.push({ name: row.name, state: row.state })
          } catch {
            // Do not expose unowned or managed aliases, nor native filesystem paths.
          }
        }
        guard(started, expected)
        return visible
      }),
    claim(name: string) {
      // A new explicit selection cancels the previous one, even if the new name is refused.
      invalidate()
      if (!namedPi(name)) return Promise.resolve(undefined)
      return exclusive<LocalRoamHostBinding | undefined>(undefined, async (started, expected) => {
        const next = await observe(name, started, expected)
        guard(started, expected)
        if (!next) return undefined
        const host = {
          instanceId: next.instance.identity,
          generation: randomUUID(),
          port: next.observed.port,
          scope: { ...expected },
        }
        selected = { name, instance: next.instance, launch: next.observed.launch, host }
        return copyHost(host)
      })
    },
    refresh: () =>
      exclusive<LocalRoamHostBinding | undefined>(undefined, async (started, expected) => {
        const previous = selected
        if (!previous || !sameScope(previous.host.scope, expected)) {
          invalidate()
          return undefined
        }
        const next = await observe(previous.name, started, expected)
        guard(started, expected)
        if (
          !next ||
          next.instance.identity !== previous.instance.identity ||
          next.observed.launch !== previous.launch ||
          next.observed.port !== previous.host.port
        ) {
          // Even a restarted Pi on the same port needs a new explicit selection.
          invalidate()
          return undefined
        }
        return copyHost(previous.host)
      }),
    currentHost(): LocalRoamHostBinding | undefined {
      if (busy || disposed || !selected) return undefined
      try {
        if (
          !sameScope(selected.host.scope, scope()) ||
          privateInstance({
            name: selected.name,
            dataDir: selected.instance.path,
            state: 'running',
            port: selected.host.port,
          }).identity !== selected.instance.identity
        ) {
          invalidate()
          return undefined
        }
        return copyHost(selected.host)
      } catch {
        invalidate()
        return undefined
      }
    },
    release: invalidate,
    dispose() {
      if (disposed) return
      disposed = true
      invalidate()
      unsubscribe()
    },
  }
}
