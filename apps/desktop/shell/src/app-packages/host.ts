// The App Library's desktop side: which sources and apps there are, installing, updating and
// removing them, serving installed modules to the window, and running app sidecars.
//
// Network: nothing here runs at startup or on a timer (network-policy.ts). Catalogs are read when
// the App Library opens (`refresh`) or an action needs one; revocations apply at that read.
//
// Serving: an installed module is served at `/__apps/<id>/<version>/<path>`, only for a file the
// install recorded, and only after `verify` rehashed whatever changed on disk since the last check.
//
// Sidecars: an app may ship one command run with Adea's own Bun (`adea-app.json` `sidecar`). It
// gets a small environment (no shell secrets), the telemetry opt-outs, its data folder, and for a
// project-scoped sidecar `--root <project>` resolved by the shell from the project's root bookmark,
// never a path the window names. Its first stdout line, a JSON object, is what the app reads
// (`AppSidecarState.info`, e.g. a port). Sidecars stop on uninstall, update and quit.
import { readFileSync } from 'node:fs'
import { extname, join, sep } from 'node:path'

import { withTelemetryOptOut } from '../telemetry-opt-out'
import type { VaultKeyStore } from '../dev-runtime/vault'
import {
  isRevoked,
  latestEntry,
  MAX_CATALOG_BYTES,
  verifyCatalog,
  type CatalogBody,
} from './catalog'
import { fetchJson, SourceFetchError } from './fetch'
import { createAppInstaller, InstallError, type InstalledApp } from './installer'
import { compareSemver, isAppId, isPermissionGrant, type AppPermissionGrant } from './manifest'
import { builtInAppSources, createAppSourceStore, parseAppSource, type AppSource } from './sources'

export type AppSourceStatus =
  | 'ready'
  | 'not_set_up'
  | 'needs_token'
  | 'not_checked'
  | 'unreachable'
  | 'forbidden'
  | 'invalid'

export type AppLibraryApp = Readonly<{
  id: string
  name: string
  publisher: string
  description: string
  kind: 'module' | 'content'
  source: string
  permissions: readonly AppPermissionGrant[]
  /** The newest version this Adea can install from the source, with its download size. */
  available?: Readonly<{ version: string; bytes: number; unpackedBytes: number }>
  installed?: Readonly<{ version: string; grants: readonly AppPermissionGrant[] }>
  updateAvailable: boolean
  /** Set while an install or update downloads. */
  progress?: Readonly<{ bytes: number; total: number }>
}>

export type AppLibraryState = Readonly<{
  sources: readonly Readonly<{
    id: string
    name: string
    kind: AppSource['kind']
    status: AppSourceStatus
    needsToken: boolean
  }>[]
  apps: readonly AppLibraryApp[]
  /** Apps a catalog revoked and this machine removed (data kept), with the catalog's reason. */
  revoked: readonly Readonly<{ id: string; reason: string }>[]
}>

export type LoadableApp = Readonly<{
  id: string
  version: string
  name: string
  sdk: number
  url: string
  grants: readonly AppPermissionGrant[]
}>

export type SidecarState =
  | Readonly<{ status: 'starting' }>
  | Readonly<{ status: 'running'; info: Readonly<Record<string, unknown>> }>
  | Readonly<{ status: 'failed'; message: string }>
  | Readonly<{ status: 'unavailable' }>

/** `stop` asks the sidecar to end (its stdin closes), then terminates it if it hasn't. */
type SidecarProcess = Readonly<{ stop(): void; exited: Promise<unknown> }>

/** A stdio MCP server, as harness launches take it (dev-runtime/harness/mcp-servers.ts). */
export type AppMcpServer = Readonly<{
  name: string
  command: string
  args: readonly string[]
  env: Readonly<Record<string, string>>
}>

type Spawn = (
  argv: readonly string[],
  options: Readonly<{ cwd: string; env: Record<string, string> }>
) => Readonly<{ process: SidecarProcess; firstLine: Promise<string | null> }>

/** Environment names a sidecar keeps from the shell's; everything else (tokens, keys) stays out. */
const SIDECAR_ENV_KEEP = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'LANG',
  'LC_ALL',
  'TMPDIR',
  'TEMP',
  'TMP',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'SystemRoot',
  'XDG_RUNTIME_DIR',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_CACHE_HOME',
]

const SIDECAR_READY_MS = 20_000
/** How long a sidecar has to exit after its stdin closes before it is terminated. */
const SIDECAR_STOP_GRACE_MS = 3_000

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.wasm': 'application/wasm',
}

export const APP_ROUTE_PREFIX = '/__apps/'

function notFound(): Response {
  return new Response(null, { status: 404 })
}

/** Install refusals reach the window as their bare code. */
function refusal(error: unknown): never {
  if (error instanceof InstallError) throw new Error(error.code)
  throw error
}

function sidecarEnv(base: Readonly<Record<string, string | undefined>>): Record<string, string> {
  const env: Record<string, string> = {}
  for (const name of SIDECAR_ENV_KEEP) {
    const value = base[name]
    if (value !== undefined) env[name] = value
  }
  return env
}

/**
 * Bun.spawn with stdout read up to the first newline; stderr is dropped. Stdin stays an open pipe:
 * closing it is how a sidecar is asked to stop.
 */
function bunSpawn(
  argv: readonly string[],
  options: Readonly<{ cwd: string; env: Record<string, string> }>
): ReturnType<Spawn> {
  const child = Bun.spawn([...argv], {
    cwd: options.cwd,
    env: options.env,
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'ignore',
  })
  let exited = false
  void child.exited.then(() => (exited = true))
  const stop = () => {
    if (exited) return
    try {
      void child.stdin.end()
    } catch {
      // Already closed.
    }
    const timer = setTimeout(() => {
      if (!exited) child.kill()
    }, SIDECAR_STOP_GRACE_MS)
    timer.unref?.()
  }
  const firstLine = (async () => {
    const decoder = new TextDecoder()
    let buffer = ''
    for await (const chunk of child.stdout) {
      buffer += decoder.decode(chunk, { stream: true })
      const newline = buffer.indexOf('\n')
      if (newline >= 0) return buffer.slice(0, newline)
      if (buffer.length > 64 * 1024) return null
    }
    return null
  })()
  return { process: { stop, exited: child.exited }, firstLine }
}

/** Reads a sidecar's `stdio` MCP server from its ready line, or undefined. */
function stdioServer(info: Readonly<Record<string, unknown>>) {
  const stdio = info.stdio
  if (!stdio || typeof stdio !== 'object' || Array.isArray(stdio)) return undefined
  const { command, args, env } = stdio as Record<string, unknown>
  if (typeof command !== 'string' || command === '') return undefined
  if (args !== undefined && !(Array.isArray(args) && args.every((arg) => typeof arg === 'string')))
    return undefined
  if (
    env !== undefined &&
    (typeof env !== 'object' ||
      env === null ||
      Array.isArray(env) ||
      !Object.values(env).every((value) => typeof value === 'string'))
  )
    return undefined
  return {
    command,
    args: (args as string[] | undefined) ?? [],
    env: (env as Record<string, string> | undefined) ?? {},
  }
}

export type AppPackagesHost = ReturnType<typeof createAppPackagesHost>

export function createAppPackagesHost(
  options: Readonly<{
    /** `<data>/apps`. */
    root: string
    releaseBase: string
    vault: VaultKeyStore
    adeaVersion: string
    /** A project's root folder from its root bookmark id, or undefined when it isn't one. */
    resolveProjectRoot?: (projectId: string) => string | undefined
    fetch?: typeof fetch
    now?: () => number
    execPath?: string
    env?: Readonly<Record<string, string | undefined>>
    spawn?: Spawn
    /** Built-in sources; Adea's own by default. */
    builtInSources?: readonly AppSource[]
  }>
) {
  const installer = createAppInstaller({
    root: options.root,
    fetch: options.fetch,
    now: options.now ? () => new Date(options.now!()) : undefined,
  })
  installer.recover()
  const sources = createAppSourceStore({
    root: options.root,
    builtIn: options.builtInSources ?? builtInAppSources(options.releaseBase),
    vault: options.vault,
  })
  const catalogs = new Map<string, CatalogBody>()
  const statuses = new Map<string, AppSourceStatus>()
  const progress = new Map<string, { bytes: number; total: number }>()
  const revoked: { id: string; reason: string }[] = []
  const sidecars = new Map<
    string,
    {
      app: string
      root?: string
      state: SidecarState
      process?: SidecarProcess
      ready: Promise<SidecarState>
    }
  >()

  function sourceStatus(source: AppSource): AppSourceStatus {
    if (source.keys.length === 0) return 'not_set_up'
    if (source.auth && !sources.auth(source)) return 'needs_token'
    return statuses.get(source.id) ?? 'not_checked'
  }

  async function refreshSource(source: AppSource): Promise<void> {
    const early = sourceStatus(source)
    if (early === 'not_set_up' || early === 'needs_token') return
    let raw: unknown
    try {
      raw = await fetchJson(source.catalogUrl, {
        fetch: options.fetch,
        auth: sources.auth(source),
        authOrigin: new URL(source.catalogUrl).origin,
        timeoutMs: 20_000,
        maxBytes: MAX_CATALOG_BYTES,
      })
    } catch (error) {
      statuses.set(
        source.id,
        error instanceof SourceFetchError && error.code === 'forbidden'
          ? 'forbidden'
          : 'unreachable'
      )
      return
    }
    const verified = verifyCatalog(raw, {
      source: source.id,
      keys: source.keys,
      now: options.now?.(),
      lastSequence: installer.lastSequence(source.id),
    })
    if (!verified.ok) {
      statuses.set(source.id, 'invalid')
      return
    }
    const catalog = verified.value.catalog
    installer.recordSequence(source.id, catalog.sequence)
    catalogs.set(source.id, catalog)
    statuses.set(source.id, 'ready')
    for (const app of installer.list()) {
      if (app.source !== source.id) continue
      const revocation = isRevoked(catalog, app.id, app.version)
      if (!revocation) continue
      stopSidecars(app.id)
      installer.uninstall(app.id, { keepData: true })
      revoked.push({ id: app.id, reason: revocation.reason })
    }
  }

  /** Reads every source's catalog. Called when the App Library opens and by actions. */
  async function refresh(): Promise<AppLibraryState> {
    await Promise.all(sources.list().map((source) => refreshSource(source)))
    return state()
  }

  function state(): AppLibraryState {
    const installed = new Map(installer.list().map((app) => [app.id, app]))
    const apps = new Map<string, AppLibraryApp>()
    for (const source of sources.list()) {
      const catalog = catalogs.get(source.id)
      if (!catalog) continue
      for (const id of new Set(catalog.apps.map((entry) => entry.id))) {
        if (apps.has(id)) continue
        const entry = latestEntry(catalog, id, options.adeaVersion)
        if (!entry) continue
        const mine = installed.get(id)
        if (mine && mine.source !== source.id) continue
        apps.set(id, {
          id,
          name: entry.name,
          publisher: entry.publisher,
          description: entry.description,
          kind: entry.kind,
          source: source.id,
          permissions: entry.permissions,
          available: {
            version: entry.version,
            bytes: entry.bytes,
            unpackedBytes: entry.unpackedBytes,
          },
          ...(mine ? { installed: { version: mine.version, grants: mine.grants } } : {}),
          updateAvailable: mine !== undefined && compareSemver(entry.version, mine.version) > 0,
          ...(progress.has(id) ? { progress: { ...progress.get(id)! } } : {}),
        })
      }
    }
    for (const app of installed.values()) {
      if (apps.has(app.id)) continue
      apps.set(app.id, {
        id: app.id,
        name: app.manifest.name,
        publisher: app.manifest.publisher,
        description: app.manifest.description,
        kind: app.manifest.kind,
        source: app.source,
        permissions: app.manifest.permissions,
        installed: { version: app.version, grants: app.grants },
        updateAvailable: false,
      })
    }
    return {
      sources: sources.list().map((source) => ({
        id: source.id,
        name: source.name,
        kind: source.kind,
        status: sourceStatus(source),
        needsToken: source.auth !== undefined,
      })),
      apps: [...apps.values()].toSorted((left, right) => left.name.localeCompare(right.name)),
      revoked: [...revoked],
    }
  }

  async function catalogFor(
    sourceId: string
  ): Promise<{ source: AppSource; catalog: CatalogBody }> {
    const source = sources.get(sourceId)
    if (!source) throw new Error('source_not_found')
    if (!catalogs.has(source.id)) await refreshSource(source)
    const catalog = catalogs.get(source.id)
    if (!catalog) throw new Error(`source_${sourceStatus(source)}`)
    return { source, catalog }
  }

  async function installFrom(
    sourceId: string,
    id: string,
    grants: readonly AppPermissionGrant[]
  ): Promise<InstalledApp> {
    const { source, catalog } = await catalogFor(sourceId)
    const entry = latestEntry(catalog, id, options.adeaVersion)
    if (!entry) throw new Error('app_not_available')
    progress.set(id, { bytes: 0, total: entry.bytes })
    try {
      return await installer.install({
        entry,
        source: source.id,
        catalogUrl: source.catalogUrl,
        auth: sources.auth(source),
        grants,
        onProgress: (bytes, total) => progress.set(id, { bytes, total }),
      })
    } finally {
      progress.delete(id)
    }
  }

  async function install(
    input: Readonly<{ source: string; id: string; grants: readonly AppPermissionGrant[] }>
  ): Promise<AppLibraryState> {
    if (installer.get(input.id)) throw new Error('already_installed')
    await installFrom(input.source, input.id, input.grants)
    return state()
  }

  /** Installs the newest version; grants the user gave carry over where the new version asks too. */
  async function update(id: string): Promise<AppLibraryState> {
    const current = installer.get(id)
    if (!current) throw new Error('not_installed')
    const { catalog } = await catalogFor(current.source)
    const entry = latestEntry(catalog, id, options.adeaVersion)
    if (!entry || compareSemver(entry.version, current.version) <= 0) return state()
    stopSidecars(id)
    await installFrom(
      current.source,
      id,
      current.grants.filter((grant) => entry.permissions.includes(grant))
    )
    return state()
  }

  function uninstall(id: string, keepData: boolean): AppLibraryState {
    stopSidecars(id)
    installer.uninstall(id, { keepData })
    return state()
  }

  function setGrants(id: string, grants: readonly AppPermissionGrant[]): AppLibraryState {
    installer.setGrants(id, grants)
    // A sidecar started under wider grants doesn't keep running under narrower ones.
    stopSidecars(id)
    return state()
  }

  function addSource(raw: unknown, token: string | null): AppLibraryState {
    const source = parseAppSource(raw)
    if (!source) throw new Error('source_invalid')
    sources.add(source, token)
    catalogs.delete(source.id)
    statuses.delete(source.id)
    return state()
  }

  function removeSource(id: string): AppLibraryState {
    if (installer.list().some((app) => app.source === id)) throw new Error('source_in_use')
    sources.remove(id)
    catalogs.delete(id)
    statuses.delete(id)
    return state()
  }

  /** Installed module apps whose files still verify, for the window to import. */
  function loadable(): readonly LoadableApp[] {
    return installer.list().flatMap((app) => {
      const entry = app.manifest.module?.entry
      if (app.manifest.kind !== 'module' || !entry || app.manifest.sdk === undefined) return []
      if (!installer.verify(app.id).ok) return []
      return [
        {
          id: app.id,
          version: app.version,
          name: app.manifest.name,
          sdk: app.manifest.sdk,
          url: `${APP_ROUTE_PREFIX}${app.id}/${app.version}/${entry}`,
          grants: app.grants,
        },
      ]
    })
  }

  /** Answers `/__apps/<id>/<version>/<path>`; any other path or an unverified file is a 404. */
  function serve(pathname: string): Response {
    if (!pathname.startsWith(APP_ROUTE_PREFIX)) return notFound()
    const [id, version, ...rest] = pathname.slice(APP_ROUTE_PREFIX.length).split('/')
    const path = rest.join('/')
    if (!id || !isAppId(id) || !version || !path) return notFound()
    const app = installer.get(id)
    if (!app || app.version !== version || !Object.hasOwn(app.files, path)) return notFound()
    if (!installer.verify(id).ok) return notFound()
    const body = readFileSync(join(installer.packageDir(id, version), ...path.split('/')))
    return new Response(body, {
      headers: {
        'content-type': CONTENT_TYPES[extname(path).toLowerCase()] ?? 'application/octet-stream',
        'x-content-type-options': 'nosniff',
        'cache-control': 'no-cache',
      },
    })
  }

  /** One sidecar per project for project-scoped ones, one per app otherwise. */
  function sidecarKey(id: string, project: string | undefined): string {
    const scoped = installer.get(id)?.manifest.sidecar?.scope === 'project'
    return `${id}\u0000${scoped ? (project ?? '') : ''}`
  }

  function sidecarState(id: string, project?: string): SidecarState {
    return sidecars.get(sidecarKey(id, project))?.state ?? { status: 'unavailable' }
  }

  /** Starts (or returns) the app's sidecar; resolves once it reported ready, failed or timed out. */
  function startSidecar(id: string, project?: string): Promise<SidecarState> {
    const app = installer.get(id)
    const sidecar = app?.manifest.sidecar
    if (!app || !sidecar) return Promise.resolve({ status: 'unavailable' })
    const key = sidecarKey(id, project)
    const existing = sidecars.get(key)
    if (existing && existing.state.status !== 'failed') return existing.ready
    if (!installer.verify(id).ok)
      return Promise.resolve({ status: 'failed', message: 'files_changed' })
    let root: string | undefined
    if (sidecar.scope === 'project') {
      if (!app.grants.includes('project-files') || !project)
        return Promise.resolve({ status: 'unavailable' })
      root = options.resolveProjectRoot?.(project)
      if (!root) return Promise.resolve({ status: 'unavailable' })
    }
    const dir = installer.packageDir(app.id, app.version)
    const [entry, ...args] = sidecar.command
    const argv = [
      options.execPath ?? process.execPath,
      '--no-install',
      join(dir, ...entry!.split('/')),
      ...args,
      ...(root ? ['--root', root] : []),
    ]
    const env = withTelemetryOptOut({
      ...sidecarEnv(options.env ?? process.env),
      ADEA_APP_ID: app.id,
      ADEA_APP_DATA_DIR: installer.dataDir(app.id),
      ADEA_APP_GRANTS: app.grants.join(','),
    })
    const record: {
      app: string
      root?: string
      state: SidecarState
      process?: SidecarProcess
      ready: Promise<SidecarState>
    } = {
      app: app.id,
      ...(root ? { root } : {}),
      state: { status: 'starting' },
      ready: Promise.resolve({ status: 'starting' }),
    }
    sidecars.set(key, record)
    let started: ReturnType<Spawn>
    try {
      started = (options.spawn ?? bunSpawn)(argv, { cwd: dir, env })
    } catch (error) {
      record.state = { status: 'failed', message: (error as Error).message }
      return Promise.resolve(record.state)
    }
    record.process = started.process
    void started.process.exited.then(() => {
      if (sidecars.get(key) !== record) return
      record.state = { status: 'failed', message: 'exited' }
    })
    const timeout = new Promise<null>((resolve) => {
      const timer = setTimeout(() => resolve(null), SIDECAR_READY_MS)
      void started.firstLine.finally(() => clearTimeout(timer))
    })
    record.ready = Promise.race([started.firstLine, timeout]).then((line) => {
      if (record.state.status !== 'starting') return record.state
      let info: unknown
      try {
        info = line === null ? undefined : JSON.parse(line)
      } catch {
        info = undefined
      }
      if (!info || typeof info !== 'object' || Array.isArray(info)) {
        record.state = {
          status: 'failed',
          message: line === null ? 'no_ready_line' : 'bad_ready_line',
        }
        record.process?.stop()
      } else {
        record.state = { status: 'running', info: info as Record<string, unknown> }
      }
      return record.state
    })
    return record.ready
  }

  function stopSidecar(id: string, project?: string): void {
    const key = sidecarKey(id, project)
    const record = sidecars.get(key)
    sidecars.delete(key)
    record?.process?.stop()
  }

  /**
   * Stdio MCP servers that running sidecars offer (`stdio` in their ready line), for a harness
   * launch in `cwd`: an app's own, or a project sidecar's when `cwd` is inside its project. Only
   * apps granted `mcp-server`.
   */
  function mcpServers(cwd: string | undefined): readonly AppMcpServer[] {
    const servers: AppMcpServer[] = []
    for (const record of sidecars.values()) {
      if (record.state.status !== 'running') continue
      if (record.root !== undefined) {
        if (!cwd || !(cwd === record.root || cwd.startsWith(`${record.root}${sep}`))) continue
      }
      if (!installer.get(record.app)?.grants.includes('mcp-server')) continue
      const stdio = stdioServer(record.state.info)
      if (stdio) servers.push({ name: record.app.replaceAll('.', '-'), ...stdio })
    }
    return servers
  }

  function stopSidecars(id?: string): void {
    for (const [key, record] of sidecars) {
      if (id !== undefined && !key.startsWith(`${id}\u0000`)) continue
      sidecars.delete(key)
      record.process?.stop()
    }
  }

  return Object.freeze({
    state,
    refresh,
    install,
    update,
    uninstall,
    setGrants,
    addSource,
    removeSource,
    loadable,
    serve,
    sidecarState,
    startSidecar,
    stopSidecar,
    mcpServers,
    /** Stops every sidecar; the shell's quit path calls this. */
    terminateOnExit: () => stopSidecars(),
  })
}

function grantsFrom(value: unknown): AppPermissionGrant[] {
  if (!Array.isArray(value) || !value.every(isPermissionGrant)) throw new Error('grants_invalid')
  return [...new Set(value)]
}

function stringArg(args: Record<string, unknown> | undefined, name: string): string {
  const value = args?.[name]
  if (typeof value !== 'string' || value === '') throw new Error(`${name}_invalid`)
  return value
}

function optionalString(args: Record<string, unknown> | undefined, name: string) {
  const value = args?.[name]
  return typeof value === 'string' && value !== '' ? value : undefined
}

/** The window's `app_packages_*` commands over one host. */
export function appPackagesCommands(
  host: AppPackagesHost
): Record<string, (args?: Record<string, unknown>) => unknown> {
  return {
    app_packages_state: () => host.state(),
    app_packages_refresh: () => host.refresh(),
    app_packages_install: (args) =>
      host
        .install({
          source: stringArg(args, 'source'),
          id: stringArg(args, 'id'),
          grants: grantsFrom(args?.grants),
        })
        .catch(refusal),
    app_packages_update: (args) => host.update(stringArg(args, 'id')).catch(refusal),
    app_packages_uninstall: (args) => {
      try {
        return host.uninstall(stringArg(args, 'id'), args?.keepData !== false)
      } catch (error) {
        return refusal(error)
      }
    },
    app_packages_set_grants: (args) =>
      host.setGrants(stringArg(args, 'id'), grantsFrom(args?.grants)),
    app_packages_add_source: (args) =>
      host.addSource(args?.source, optionalString(args, 'token') ?? null),
    app_packages_remove_source: (args) => host.removeSource(stringArg(args, 'id')),
    app_packages_loadable: () => host.loadable(),
    app_packages_sidecar_start: (args) =>
      host.startSidecar(stringArg(args, 'id'), optionalString(args, 'project')),
    app_packages_sidecar_state: (args) =>
      host.sidecarState(stringArg(args, 'id'), optionalString(args, 'project')),
    app_packages_sidecar_stop: (args) =>
      host.stopSidecar(stringArg(args, 'id'), optionalString(args, 'project')),
  }
}
