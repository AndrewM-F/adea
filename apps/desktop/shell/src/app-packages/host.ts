// The App Library's desktop side: which sources and apps there are, installing, updating and
// removing them, serving installed modules to the window, and running app sidecars.
//
// Catalogs are read when the App Library opens, on an install action, or before loading an
// installed app (at most once a day per relevant source). There is no scheduled catalog polling.
//
// Sources: anyone can add a catalog, signed or not, and install a single package from a link or a
// local folder. There is no review: an app is `verified` only when it comes from a source whose
// signature checked; everything else installs as unverified after the owner's consent. Adea's own
// catalog keeps its say over every source: an id (or id and version) it revokes is removed
// wherever it was installed from, and can't be installed again.
//
// Serving: an installed module is served at `/__apps/<id>/<version>/<path>`, only for a file the
// install recorded, and only after `verify` rehashed whatever changed on disk since the last check.
//
// Sidecars: an app may ship one command run with Adea's own Bun (`adea-app.json` `sidecar`). It
// gets a small environment (no shell secrets; the proxy and CA variables pass through), the
// telemetry opt-outs, its data folder and storage file, its `secret` settings as
// `ADEA_APP_SECRET_<KEY>` (read from the OS credential store at each start, never written to a
// file), and for a project-scoped sidecar `--root <project>` resolved by the shell from the
// project's root bookmark, never a path the window names. Its first stdout line, a JSON object, is
// what the app reads (`AppSidecarState.info`, e.g. a port). Sidecars stop on uninstall, update,
// turning the app off, and quit; `restartSidecar` starts a fresh one (new settings and secrets).
//
// Agents: an app-scoped sidecar of an app granted `mcp-server` that the owner has not turned off is
// started without its view, so harness launches get its server: lazily by the first launch that
// asks (`mcpServers`), and at startup (`startMcpSidecars`) only when the network policy allows
// background work. Turning an app off (`setEnabled`) stops it and keeps it from being offered.
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { chmod, readdir, rm } from 'node:fs/promises'
import { basename, extname, isAbsolute, join, relative, sep } from 'node:path'

import { writeFileDurably } from '../durable-file'
import { readStateFile } from '../state-file'
import { isRecord } from '../is-record'
import { isolatedBunArgs } from '../isolated-bun'
import { withTelemetryOptOut } from '../telemetry-opt-out'
import type { VaultKeyStore } from '../dev-runtime/vault'
import {
  downloadableUrl,
  isRevoked,
  latestEntry,
  MAX_CATALOG_BYTES,
  MAX_CATALOG_ICON_BYTES,
  verifyCatalog,
  type CatalogBody,
  type CatalogEntry,
  type CatalogRevocation,
} from './catalog'
import { fetchBytes, fetchJson, SourceFetchError } from './fetch'
import { appRuntime, framePath, frameResponse, type AppRuntime } from './frame'
import {
  createAppInstaller,
  InstallError,
  type InstallRefusal,
  isDiskFull,
  type InstalledApp,
  type StagedPackage,
} from './installer'
import { linkedWorktree, type LinkedWorktree } from './linked-worktree'
import {
  compareSemver,
  isAppId,
  isPackagePath,
  isPermissionGrant,
  isSidecarCommand,
  type AppManifestSetting,
  type AppPermissionGrant,
} from './manifest'
import { packTarGz } from './pack'
import {
  folderFingerprint,
  folderGone,
  personalAppFolders,
  watchPersonalApps,
  writePersonalAppsGuide,
} from './personal-apps'
import { resolveSandboxTools, resolveSrtWin } from './sandbox-tools'
import {
  createSidecarSandbox,
  sidecarCacheDir,
  SidecarSandboxSkipped,
  sidecarRunsUnsandboxed,
  type SidecarSandbox,
  type WindowsSandboxState,
} from './sidecar-sandbox'
import { APP_STORAGE_FILE, createAppStorage } from './storage'
import {
  builtInAppSources,
  createAppSourceStore,
  LINK_SOURCE_ID,
  LOCAL_SOURCE_ID,
  parseAppSource,
  sourceFromCatalogLink,
  type AppSource,
} from './sources'
import {
  linkRepository,
  THIRD_PARTY_SOURCE_ID,
  thirdPartyReleaseRepository,
} from './third-party-origin'
import {
  appPolicyPath,
  createAppTrustStore,
  policyAllows,
  publisherKey,
  readAppPolicy,
  UNMANAGED_POLICY,
  type AppPolicy,
} from './trust'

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
  /** A catalog source's id, or `link` / `local` for a package installed from a link or folder. */
  source: string
  /** True only for an app from a source whose catalog signature checked. */
  verified: boolean
  /** Where a link or folder install came from. */
  origin?: string
  /** The catalog's icon for the app, served by the shell at `/__apps/_icons/...`. */
  icon?: string
  /** `glyph` for an SVG (one colour, drawn in the theme's text colour), `image` for a PNG. */
  iconKind?: 'glyph' | 'image'
  permissions: readonly AppPermissionGrant[]
  /** The newest version this Adea can install from the source, with its download size. */
  available?: Readonly<{ version: string; bytes: number; unpackedBytes: number }>
  installed?: Readonly<{ version: string; grants: readonly AppPermissionGrant[] }>
  /**
   * What the installed version asked for: an update that asks for more lists the difference
   * before it applies.
   */
  installedPermissions?: readonly AppPermissionGrant[]
  /** Set for an installed downloaded app: whether the owner gave it Full access. */
  fullAccess?: boolean
  /** `page`: in Adea's window (Adea's and the owner's own apps, or Full access); else a frame. */
  runtime: AppRuntime
  /**
   * False when the install dialog asks the owner to trust the publisher (the first unverified
   * download from that publisher); installing records the trust.
   */
  publisherTrusted: boolean
  updateAvailable: boolean
  /** The installed files changed or are missing, so the app doesn't load. */
  damaged?: true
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
  /** The organization's app policy, when one is installed on this computer. */
  policy: Readonly<{ managed: boolean; fullAccess: boolean; invalid?: true }>
  /**
   * Safe mode: every app but Adea's own is off. `forced` when ADEA was started with it
   * (`--safe-mode`), so the App Library can't turn it off.
   */
  safeMode: Readonly<{ on: boolean; forced: boolean }>
  /**
   * Windows: whether downloaded apps' helpers run in the sandbox account (`ready`), or wait for
   * the one-time setup (`needs-setup`, App Library › Set up the Windows sandbox). Absent elsewhere
   * and until known.
   */
  windowsSandbox?: WindowsSandboxState
  /** Apps a catalog revoked and this machine removed (data kept), with the catalog's reason. */
  revoked: readonly Readonly<{
    id: string
    name?: string
    reason: string
    removedByAdea?: true
    /** The App Library has said so. */
    seen?: true
  }>[]
  /** Personal app folders as they are now that didn't install (a last good install stays). */
  personalSkipped: readonly PersonalAppSkip[]
}>

/** A personal app's folder name and why it didn't install; `detail` names the file or field. */
export type PersonalAppSkip = Readonly<{
  folder: string
  reason: InstallRefusal | 'id_taken' | 'adea_too_old' | 'policy' | 'revoked'
  detail?: string
}>

/** A link or folder package staged for the owner's consent (`installStaged` or `discardStaged`). */
export type AppPackagePreview = Readonly<{ token: string; app: AppLibraryApp }>

/** What a pasted link turned out to be: a catalog (added as a source) or one package (staged). */
export type AppLinkResult =
  | Readonly<{ kind: 'source'; state: AppLibraryState }>
  | Readonly<{ kind: 'package'; preview: AppPackagePreview }>

export type LoadableApp = Readonly<{
  id: string
  version: string
  name: string
  sdk: number
  url: string
  /** The app's stylesheet, linked while the app is loaded. */
  css?: string
  /** Where the app's own package files are served (`host.assetUrl`). */
  base: string
  grants: readonly AppPermissionGrant[]
  /** Settings the manifest declares (`adea-app.json` `settings`). */
  settings?: readonly AppManifestSetting[]
  /** In the window (Adea's and the owner's own apps) or in a sandboxed frame (all others). */
  runtime: AppRuntime
  /** The frame document a framed app's views load (`runtime: 'frame'`). */
  frame?: string
  /** The package's icon file, when it has one. */
  icon?: string
  /** Optional monochrome SVG icon used on the siderail. */
  railIcon?: string
  /** Installed, and no window has turned it on in its rail yet. */
  justInstalled?: boolean
}>

export type SidecarState =
  | Readonly<{ status: 'starting' }>
  | Readonly<{ status: 'running'; info: Readonly<Record<string, unknown>> }>
  | Readonly<{ status: 'failed'; message: string }>
  | Readonly<{ status: 'unavailable' }>

/**
 * `stop` asks the sidecar to end (its stdin closes), then terminates and at last kills it if it
 * hasn't. `stop(true)` terminates it at once, for a shell that can't wait.
 */
type SidecarProcess = Readonly<{ stop(now?: boolean): void; exited: Promise<unknown> }>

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
  // A sidecar behind a proxy or a TLS-inspecting gateway reaches its hosts the way Adea does.
  'HTTPS_PROXY',
  'HTTP_PROXY',
  'NO_PROXY',
  'https_proxy',
  'http_proxy',
  'no_proxy',
  'NODE_EXTRA_CA_CERTS',
  'SSL_CERT_FILE',
  // Where the person's shell and its history are.
  'SHELL',
  'ZDOTDIR',
  'HISTFILE',
]

/**
 * More names a sidecar keeps for a tool it was granted (every one, when it runs without the sandbox
 * and can read them all): where the person keeps that tool's settings and which profile or service
 * they picked. Never a name that holds a secret.
 */
const GRANT_ENV_KEEP: Readonly<Record<string, readonly string[]>> = {
  'config:aws': [
    'AWS_PROFILE',
    'AWS_REGION',
    'AWS_DEFAULT_REGION',
    'AWS_CONFIG_FILE',
    'AWS_SHARED_CREDENTIALS_FILE',
  ],
  'config:azure': ['AZURE_CONFIG_DIR'],
  'config:kube': ['KUBECONFIG'],
  'config:docker': ['DOCKER_CONFIG', 'DOCKER_CONTEXT'],
  'config:android': ['ANDROID_HOME', 'ANDROID_SDK_ROOT', 'ANDROID_USER_HOME'],
  'config:gh': ['GH_CONFIG_DIR', 'GH_HOST'],
  'socket:docker': ['DOCKER_HOST', 'DOCKER_CONTEXT'],
}

const SIDECAR_READY_MS = 20_000
const SIDECAR_READY_BYTES = 64 * 1024
/** How long a harness launch waits for app sidecars it started to report ready. */
const LAUNCH_SIDECAR_WAIT_MS = 5_000
const REVOCATION_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000
const REVOCATION_LOAD_TIMEOUT_MS = 3_000

/** The OS credential-store service app secrets are kept under (one entry per app and key). */
export const APP_SECRET_SERVICE = 'com.adea.desktop.app-secrets'
/** The app's storage key that lists the names (never the values) of its stored secrets. */
const SECRET_INDEX_KEY = 'adea:secrets'
/** Whose app the stored secrets were given to, written when that app is removed or replaced. */
const SECRET_AUTHOR_KEY = 'adea:secret-author'
const SECRET_KEY = /^[A-Za-z][A-Za-z0-9_]{0,63}$/
const SECRET_MAX_BYTES = 16 * 1024
/** Apps the owner turned off: their sidecars are not started for agents. */
const APPS_OFF_FILE = 'apps-off.json'
/** Personal app folders whose app the owner uninstalled, with the fingerprint each had then. */
const PERSONAL_REMOVED_FILE = 'personal-removed.json'
/** Present while safe mode is on (the App Library's switch); survives restarts until turned off. */
const SAFE_MODE_FILE = 'safe-mode'
/**
 * What the window hears when personal apps change on disk, to load them again.
 * @public The test-suite personal apps tests import this.
 */
export const APP_PACKAGES_CHANGED_EVENT = 'app-packages-changed'

/**
 * The variable a sidecar reads secret `key` from: `apiKey` and `api_key` are both
 * `ADEA_APP_SECRET_API_KEY`. The App SDK's `appSecretEnvName` (sidecar.ts) is the same function.
 */
function appSecretEnvName(key: string): string {
  return `ADEA_APP_SECRET_${key.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toUpperCase()}`
}
/** How long a sidecar has to exit after its stdin closes before it is terminated. */
const SIDECAR_STOP_GRACE_MS = 3_000
/** How long a terminated sidecar has to go before it is killed (it may ignore the signal). */
const SIDECAR_KILL_GRACE_MS = 2_000
/** How long an install or uninstall waits for them: both graces, and a moment to be killed. */
const SIDECAR_END_WAIT_MS = 6_000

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
/** Catalog icons: `/__apps/_icons/<source>/<id>/<version>` (`_icons` is never an app id). */
export const APP_ICON_ROUTE_PREFIX = `${APP_ROUTE_PREFIX}_icons/`
const ICON_TYPES = new Set(['.png', '.svg'])
const SVG_DOCUMENT_POLICY = "sandbox; default-src 'none'; style-src 'unsafe-inline'"
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

function sha256Of(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex')
}

function sourceConfig(source: AppSource): string {
  return sha256Of(Buffer.from(JSON.stringify([source.catalogUrl, source.auth, source.keys])))
}

function cwdWithin(cwd: string, root: string): boolean {
  // A whole drive (`D:\`) or `/` already ends with the separator.
  return cwd === root || cwd.startsWith(root.endsWith(sep) ? root : `${root}${sep}`)
}

/** A folder's real path, which git's own files name; as given when it can't be read. */
function realFolder(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

/** A project's folder in a git worktree of its repository, and the `.git` folder it shares. */
type ProjectWorktree = Readonly<{ root: string; gitDir: string }>

/**
 * The folder a project at `root` has for an agent in `cwd`: the project's own, or its folder in
 * the worktree the agent works in. Undefined when the agent isn't in the project.
 */
function projectFolderFor(
  root: string,
  cwd: string,
  tree: LinkedWorktree | undefined
): string | undefined {
  if (tree && cwdWithin(root, tree.main) && !cwdWithin(root, tree.root)) {
    const folder = join(tree.root, relative(tree.main, root))
    return cwdWithin(realFolder(cwd), folder) ? folder : undefined
  }
  return cwdWithin(cwd, root) ? root : undefined
}

/** Deletes a folder, its read-only parts too (Go keeps its module cache read-only). */
async function removeFolder(dir: string): Promise<void> {
  try {
    await rm(dir, { recursive: true, force: true })
  } catch {
    const entries = await readdir(dir, { recursive: true, withFileTypes: true })
    for (const entry of entries)
      if (entry.isDirectory()) await chmod(join(entry.parentPath, entry.name), 0o700)
    await rm(dir, { recursive: true, force: true })
  }
}

function notFound(): Response {
  return new Response(null, { status: 404 })
}

/** Install refusals reach the window as their bare code. */
function refusal(error: unknown): never {
  if (error instanceof InstallError) throw new Error(error.code)
  if (isDiskFull(error)) throw new Error('disk_full')
  throw error
}

function readOffList(path: string): string[] {
  const raw = readStateFile(path, [])
  return Array.isArray(raw) ? raw.filter(isAppId) : []
}

/** The uninstalled personal app folders (`PERSONAL_REMOVED_FILE`). */
function readRemovedFolders(path: string): Map<string, string> {
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as unknown
    if (isRecord(raw))
      return new Map(
        Object.entries(raw).filter(
          (entry): entry is [string, string] => typeof entry[1] === 'string'
        )
      )
  } catch {
    // None yet, or unreadable: every folder installs.
  }
  return new Map()
}

function sidecarEnv(
  base: Readonly<Record<string, string | undefined>>,
  grants: readonly string[]
): Record<string, string> {
  const env: Record<string, string> = {}
  const granted = grants.flatMap((grant) => GRANT_ENV_KEEP[grant] ?? [])
  for (const name of [...SIDECAR_ENV_KEEP, ...granted]) {
    const value = base[name]
    if (value !== undefined) env[name] = value
  }
  return env
}

/**
 * Bun.spawn with stdout's first line returned; stderr is dropped. Stdout is read to its end and
 * the rest discarded, so a sidecar that keeps logging never blocks on a full pipe. Stdin stays an
 * open pipe: closing it is how a sidecar is asked to stop.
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
  const terminate = () => {
    if (!exited) child.kill()
  }
  const after = (ms: number, run: () => void) => {
    const timer = setTimeout(run, ms)
    void child.exited.then(() => clearTimeout(timer))
    timer.unref?.()
  }
  const stop = (now = false) => {
    if (exited) return
    if (now) return terminate()
    try {
      void child.stdin.end()
    } catch {
      // Already closed.
    }
    after(SIDECAR_STOP_GRACE_MS, terminate)
    after(SIDECAR_STOP_GRACE_MS + SIDECAR_KILL_GRACE_MS, () => {
      if (!exited) child.kill('SIGKILL')
    })
  }
  const { promise: firstLine, resolve: answer } = Promise.withResolvers<string | null>()
  void (async () => {
    let chunks: Uint8Array[] | undefined = []
    let bytes = 0
    try {
      for await (const chunk of child.stdout) {
        // After the ready line every chunk is read and dropped.
        if (!chunks) continue
        const newline = chunk.indexOf(0x0a)
        const data = newline === -1 ? chunk : chunk.subarray(0, newline)
        bytes += data.byteLength
        if (bytes > SIDECAR_READY_BYTES) {
          answer(null)
          chunks = undefined
          continue
        }
        chunks.push(data)
        if (newline !== -1) {
          answer(Buffer.concat(chunks, bytes).toString('utf8'))
          chunks = undefined
        }
      }
    } catch {
      // The pipe closed under us: the sidecar is gone.
    }
    answer(null)
  })()
  return { process: { stop, exited: child.exited }, firstLine }
}

function isProcessText(value: unknown): value is string {
  return typeof value === 'string' && !value.includes('\0')
}

/**
 * Reads a sidecar's `stdio` MCP server from its ready line, or undefined. `bun` is Adea's own.
 * @public The tests import this.
 */
export function stdioServer(info: Readonly<Record<string, unknown>>, bun: string) {
  const stdio = info.stdio
  if (!stdio || typeof stdio !== 'object' || Array.isArray(stdio)) return undefined
  const { command, args, env } = stdio as Record<string, unknown>
  if (!isProcessText(command) || command === '') return undefined
  if (args !== undefined && !(Array.isArray(args) && args.every(isProcessText))) return undefined
  if (
    env !== undefined &&
    (typeof env !== 'object' ||
      env === null ||
      Array.isArray(env) ||
      !Object.entries(env).every(
        ([name, value]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && isProcessText(value)
      ))
  )
    return undefined
  const given = (args as string[] | undefined) ?? []
  // A harness starts this in its project's folder, whose Bun config is not the app's.
  const script = given.findIndex((arg) => !arg.startsWith('-'))
  const named = given.slice(0, script).some((arg) => arg.startsWith('--config='))
  // `bun x` takes no such flags, and runs the package's program rather than a script here.
  const isolate = command === bun && !named && given[script] !== 'x'
  return {
    command,
    args: isolate ? [...isolatedBunArgs(), ...given] : given,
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
    /** Settles, soon and either way, once `env` holds the login shell's PATH; sidecars wait for it. */
    envReady?: Promise<void>
    platform?: NodeJS.Platform
    spawn?: Spawn
    /** Built-in sources; Adea's own by default. */
    builtInSources?: readonly AppSource[]
    /** The credential-store service app secrets use; `APP_SECRET_SERVICE` by default. */
    secretService?: string
    /**
     * The OS sandbox downloaded apps' sidecars run in. Created for the real spawn by default; a
     * custom `spawn` gets none unless one is given, and null turns it off.
     */
    sidecarSandbox?: SidecarSandbox | null
    /**
     * The organization's policy file; the platform's (`appPolicyPath`) by default, null for none.
     */
    policyPath?: string | null
    /**
     * The owner's personal apps folder (`~/.adea/apps`, personal-apps.ts): each app folder in it
     * installs as their own and installs again when it changes. None by default.
     */
    personalRoot?: string | null
    /** Started with safe mode (`--safe-mode`): only Adea's own apps load or run. */
    safeMode?: boolean
    /** How long a download may bring nothing in before it is given up (tests shorten it). */
    stalledMs?: number
    /** Tells every window something changed (`APP_PACKAGES_CHANGED_EVENT`). */
    publish?: (event: string, payload: unknown) => void
  }>
) {
  const sandbox =
    options.sidecarSandbox !== undefined
      ? options.sidecarSandbox
      : options.spawn
        ? null
        : createSidecarSandbox({
            appsRoot: options.root,
            findTools: () => resolveSandboxTools({ entryDir: import.meta.dir }),
            findSrtWin: () => resolveSrtWin({ entryDir: import.meta.dir }),
            ...(options.execPath ? { execPath: options.execPath } : {}),
          })
  let windowsSandbox: WindowsSandboxState | undefined
  void sandbox?.windows
    ?.status()
    .then((next) => {
      windowsSandbox = next
    })
    .catch(() => undefined)
  const installer = createAppInstaller({
    root: options.root,
    fetch: options.fetch,
    now: options.now ? () => new Date(options.now!()) : undefined,
    stalledMs: options.stalledMs,
  })
  try {
    installer.recover()
  } catch (error) {
    // ADEA starts without its installed apps rather than not at all; their files stay.
    console.warn(`[app-packages] installed apps were not read: ${(error as Error).message}`)
  }
  const sources = createAppSourceStore({
    root: options.root,
    builtIn: options.builtInSources ?? builtInAppSources(options.releaseBase),
    vault: options.vault,
  })
  const storage = createAppStorage((id) =>
    isAppId(id) && installer.get(id) ? installer.dataDir(id) : undefined
  )
  const secretService = options.secretService ?? APP_SECRET_SERVICE
  const offFile = join(options.root, APPS_OFF_FILE)
  const off = new Set<string>(readOffList(offFile))
  /** Installed, but no window has put them in its rail yet. */
  const justInstalled = new Set<string>()
  const trust = createAppTrustStore(options.root)
  const policyPath =
    options.policyPath === undefined
      ? appPolicyPath(process.platform, options.env ?? process.env)
      : options.policyPath
  const policy: AppPolicy = policyPath ? readAppPolicy(policyPath) : UNMANAGED_POLICY
  const safeModeFile = join(options.root, SAFE_MODE_FILE)
  let safeModeOn = options.safeMode === true || existsSync(safeModeFile)
  const personalRoot = options.personalRoot ?? null
  /** Each personal app folder's fingerprint when it was last installed (or left out). */
  const personalSeen = new Map<string, string>()
  /** The personal app folders that didn't install, and what the windows were last told of them. */
  const personalSkips = new Map<string, PersonalAppSkip>()
  let personalSkipsTold = '[]'
  /** The reads of the personal apps folder, one after another. */
  let personalSync: Promise<readonly string[]> = Promise.resolve([])
  /** Pasted catalogs still being read: each is stored as a source once it gave a catalog. */
  const addingSources = new Map<string, AppSource>()
  const personalRemovedFile = join(options.root, PERSONAL_REMOVED_FILE)
  /** Folders whose app the owner uninstalled: they install again once their files change. */
  const personalRemoved = readRemovedFolders(personalRemovedFile)
  const catalogs = new Map<
    string,
    Readonly<{ catalog: CatalogBody; verified: boolean; digest: string }>
  >()
  const refreshing = new Map<string, Promise<void>>()
  const knownRevocations = new Map<string, readonly CatalogRevocation[]>()
  for (const source of sources.list()) {
    try {
      const { revoked } = installer.catalogCheckpoint(source.id)
      if (revoked.length > 0) knownRevocations.set(source.id, revoked)
    } catch {
      break
    }
  }
  const statuses = new Map<string, AppSourceStatus>()
  const progress = new Map<string, { bytes: number; total: number }>()
  /** The running downloads the owner can cancel: installs and updates by app, and pasted links. */
  const downloads = new Map<string, AbortController>()
  const linkDownloads = new Set<AbortController>()
  const sidecars = new Map<
    string,
    {
      app: string
      project?: string
      root?: string
      worktree?: ProjectWorktree
      /** `secretChanges` when it started. */
      secrets: number
      state: SidecarState
      process?: SidecarProcess
      ready: Promise<SidecarState>
      /** Windows: runs unsandboxed until the computer's sandbox is set up. */
      awaitsSandbox?: true
    }
  >()

  /** How often each app's secrets changed: a sidecar started before the last change is replaced. */
  const secretChanges = new Map<string, number>()
  const secretsChanged = (id: string) =>
    void secretChanges.set(id, (secretChanges.get(id) ?? 0) + 1)
  /** Every sidecar process that hasn't exited, those asked to stop included. */
  const processes = new Set<SidecarProcess>()
  /** Each app's sidecar processes that were asked to stop and haven't ended yet. */
  const ending = new Map<string, Set<Promise<unknown>>>()

  /** Adea and Community require a key before their catalogs can be read. */
  function sourceStatus(source: AppSource): AppSourceStatus {
    if ((source.kind === 'adea' || source.kind === 'community') && source.keys.length === 0)
      return 'not_set_up'
    if (source.auth && !sources.auth(source)) return 'needs_token'
    if (statuses.get(source.id) === 'ready' && !currentCatalog(source.id)) return 'invalid'
    return statuses.get(source.id) ?? 'not_checked'
  }

  function currentCatalog(sourceId: string): CatalogBody | undefined {
    const entry = catalogs.get(sourceId)
    const expires = entry?.catalog.expiresAt
    if (
      entry?.verified &&
      expires !== undefined &&
      Date.parse(expires) <= (options.now?.() ?? Date.now())
    )
      return undefined
    return entry?.catalog
  }

  function sourceRevocation(sourceId: string, id: string, version: string) {
    const revocations = knownRevocations.get(sourceId) ?? catalogs.get(sourceId)?.catalog.revoked
    return revocations ? isRevoked({ revoked: revocations }, id, version) : null
  }

  async function readSource(
    source: AppSource,
    timeoutMs: number,
    requestIsCurrent: () => boolean
  ): Promise<void> {
    const early = sourceStatus(source)
    if (early === 'not_set_up' || early === 'needs_token') return
    const config = sourceConfig(source)
    try {
      installer.recordCatalogCheck(source.id, config, options.now?.() ?? Date.now())
    } catch {
      // Not saved (a full disk): the catalog is read again sooner.
    }
    let raw: unknown
    try {
      raw = await fetchJson(source.catalogUrl, {
        fetch: options.fetch,
        auth: sources.auth(source),
        authOrigin: new URL(source.catalogUrl).origin,
        timeoutMs,
        maxBytes: MAX_CATALOG_BYTES,
      })
    } catch (error) {
      if (!requestIsCurrent()) return
      statuses.set(
        source.id,
        error instanceof SourceFetchError && error.code === 'forbidden'
          ? 'forbidden'
          : 'unreachable'
      )
      return
    }
    const current = sources.get(source.id) ?? addingSources.get(source.id)
    if (!requestIsCurrent() || current === undefined || sourceConfig(current) !== config) return
    const checkpoint = installer.catalogCheckpoint(source.id)
    const verified = verifyCatalog(raw, {
      // An added source without keys has an id made here from its link, which its author can't know;
      // the name an unsigned catalog gives itself proves nothing.
      ...(source.kind === 'private' && source.keys.length === 0 ? {} : { source: source.id }),
      keys: source.keys,
      now: options.now?.(),
      lastSequence: checkpoint.sequence,
      lastDigest: checkpoint.digest,
    })
    if (!verified.ok) {
      statuses.set(source.id, 'invalid')
      return
    }
    const { catalog, digest, skipped } = verified.value
    if (skipped.length > 0 && catalogs.get(source.id)?.digest !== digest)
      console.warn(
        `[app-packages] ${source.id}: left out ${skipped.length} app(s) this ADEA can't read: ${skipped
          .slice(0, 20)
          .map((entry) => `${entry.id ?? `entry ${entry.index}`} ${entry.version ?? ''}`.trim())
          .join(', ')}`
      )
    // An unsigned catalog's sequence proves nothing, so it never raises the replay floor.
    if (verified.value.verified) {
      knownRevocations.set(source.id, catalog.revoked)
      try {
        installer.recordCatalog(source.id, catalog.sequence, digest, catalog.revoked)
      } catch {
        // Not saved (a full disk): this session still holds to it, and the next read saves it.
      }
    }
    catalogs.set(source.id, verified.value)
    statuses.set(source.id, 'ready')
    applyRevocations()
  }

  function refreshSource(source: AppSource, timeoutMs = 20_000): Promise<void> {
    const active = refreshing.get(source.id)
    if (active) return active
    const requestIsCurrent = () => refreshing.get(source.id) === pending
    const pending = readSource(source, timeoutMs, requestIsCurrent).finally(() => {
      if (requestIsCurrent()) refreshing.delete(source.id)
    })
    refreshing.set(source.id, pending)
    return pending
  }

  /**
   * A read the owner is waiting for. It may have joined the check made before apps load, which gives
   * up after a few seconds; a source too slow for that gets its full time.
   */
  async function readForOwner(source: AppSource): Promise<void> {
    const joined = refreshing.has(source.id)
    await refreshSource(source)
    if (joined && statuses.get(source.id) === 'unreachable') await refreshSource(source)
  }

  /** Every window loads what changed; a pop-out would keep views whose files are gone. */
  function announce(...ids: readonly string[]): void {
    if (ids.length > 0) options.publish?.(APP_PACKAGES_CHANGED_EVENT, { ids })
  }

  function applyRevocations(): void {
    const removed: string[] = []
    const adeaSourceList = adeaSources()
    for (const app of installer.list()) {
      const adea = adeaRevocation(app.id, app.version, adeaSourceList)
      const revocation = adea ?? sourceRevocation(app.source, app.id, app.version)
      if (!revocation) continue
      stopSidecars(app.id)
      noteSecretAuthor(app)
      try {
        installer.uninstall(app.id, {
          keepData: true,
          revoke: true,
          revocation: {
            name: app.manifest.name,
            reason: revocation.reason,
            ...(adea ? { removedByAdea: true } : {}),
          },
        })
        trust.setFullAccess(app.id, false)
        removed.push(app.id)
      } catch {
        // Not saved (a full disk): a revoked app never loads, is never served and never starts, so
        // the others go on; the next check removes it.
      }
    }
    announce(...removed)
  }

  function adeaSources(): readonly AppSource[] {
    return sources.list().filter((source) => source.kind === 'adea')
  }

  /** Adea's revocation of this id (or this id and version), from the catalogs read so far. */
  function adeaRevocation(id: string, version: string, adea: readonly AppSource[] = adeaSources()) {
    for (const source of adea) {
      const revocation = sourceRevocation(source.id, id, version)
      if (revocation) return revocation
    }
    return null
  }

  function latestAllowed(
    catalog: CatalogBody,
    id: string,
    adea: readonly AppSource[] = adeaSources()
  ) {
    return latestEntry(catalog, id, options.adeaVersion, (entry) =>
      Boolean(adeaRevocation(entry.id, entry.version, adea))
    )
  }

  async function readDueRevocations(relevant: readonly AppSource[], timeoutMs: number) {
    const now = options.now?.() ?? Date.now()
    await Promise.all(
      relevant.map((source) => {
        const inFlight = refreshing.get(source.id)
        if (inFlight) return inFlight
        const lastCheck = installer.lastCatalogCheck(source.id, sourceConfig(source))
        if (
          lastCheck === undefined ||
          now < lastCheck ||
          now - lastCheck >= REVOCATION_CHECK_INTERVAL_MS
        )
          return refreshSource(source, timeoutMs)
        return undefined
      })
    )
    applyRevocations()
  }

  function readLoadRevocations(
    apps: readonly InstalledApp[],
    allSources: readonly AppSource[] = sources.list()
  ) {
    if (apps.length === 0) return
    const appSources = new Set(apps.map((app) => app.source))
    return readDueRevocations(
      allSources.filter((source) => source.kind === 'adea' || appSources.has(source.id)),
      REVOCATION_LOAD_TIMEOUT_MS
    )
  }

  /** Rechecks Adea's revocations on an install action when its daily check is due. */
  async function readAdeaRevocations(): Promise<void> {
    await readDueRevocations(adeaSources(), 20_000)
  }

  /**
   * A source's apps are verified only when the source signs and its signature checked. The
   * community source signs too, but only to prove its catalog and archives are the ones Adea
   * published: nobody reviewed those apps, so they install as unverified.
   */
  function sourceVerified(
    sourceId: string,
    source: AppSource | undefined = sources.get(sourceId)
  ): boolean {
    return (
      source !== undefined &&
      (source.kind === 'adea' || source.kind === 'private') &&
      catalogs.get(sourceId)?.verified === true
    )
  }

  /** How an installed app runs: Adea's and the owner's own apps, and Full access, in the window. */
  function runtimeOf(app: Pick<InstalledApp, 'id' | 'source'>): AppRuntime {
    return appRuntime(app.source) === 'page' || (policy.fullAccess && trust.fullAccess(app.id))
      ? 'page'
      : 'frame'
  }

  /**
   * True when the owner needn't be asked to trust the publisher: Adea's and the owner's own
   * apps, apps from a source whose signature checked, and publishers trusted before.
   */
  function publisherTrusted(
    source: string,
    publisher: string,
    origin?: string,
    resolvedSource: AppSource | undefined = sources.get(source)
  ): boolean {
    return (
      appRuntime(source) === 'page' ||
      sourceVerified(source, resolvedSource) ||
      trust.publisherTrusted(trustKey(source, publisher, origin))
    )
  }

  function checkPolicy(source: string, id: string): void {
    if (!policyAllows(policy, source, id)) throw new Error('blocked_by_policy')
  }

  /** An install is the owner's answer to the dialog, which asked about an untrusted publisher. */
  function recordTrust(source: string, publisher: string, origin: string | undefined): void {
    if (!publisherTrusted(source, publisher, origin))
      trust.trustPublisher(trustKey(source, publisher, origin))
  }

  /**
   * Full access was given to one author's app. Only another release from the same repository keeps
   * it; any other package that takes the app's id starts without it.
   */
  function keepFullAccess(id: string, source: string, origin: string | undefined): void {
    const previous = installer.get(id)
    if (!previous || !sameRepository(previous, source, origin)) trust.setFullAccess(id, false)
  }

  /** In safe mode only Adea's own apps load, run or serve agents. */
  function suppressed(app: Pick<InstalledApp, 'source'>): boolean {
    return safeModeOn && app.source !== 'adea'
  }

  /**
   * Turns safe mode on or off. On, every app but Adea's own stops now and stays off; with `session`
   * (Shift held while ADEA opened) only until ADEA quits.
   */
  function setSafeMode(on: boolean, session = false): AppLibraryState {
    if (!on && options.safeMode) throw new Error('safe_mode_forced')
    if (on && !session) writeFileDurably(safeModeFile, '1\n')
    if (!on) rmSync(safeModeFile, { force: true })
    safeModeOn = on
    if (on) for (const app of installer.list()) if (app.source !== 'adea') stopSidecars(app.id)
    return state()
  }

  /** A folder install from inside the personal apps folder. */
  function personal(app: Pick<InstalledApp, 'source' | 'origin'>): boolean {
    return (
      personalRoot !== null &&
      app.source === LOCAL_SOURCE_ID &&
      app.origin !== undefined &&
      cwdWithin(app.origin, personalRoot) &&
      app.origin !== personalRoot
    )
  }

  /**
   * Installs each personal app folder that changed since it was last seen, with everything it
   * asks for (the owner's own code), and removes the ones whose folder is gone. A folder that
   * doesn't make a valid package is skipped and its last good install stays. Returns the ids that
   * changed.
   */
  function syncPersonalApps(): Promise<readonly string[]> {
    personalSync = personalSync.then(readPersonalApps, readPersonalApps)
    return personalSync
  }

  async function readPersonalApps(): Promise<readonly string[]> {
    if (personalRoot === null) return []
    const changed = new Set<string>()
    const folders = personalAppFolders(personalRoot)
    const present = new Set(folders)
    for (const dir of personalSeen.keys()) if (!present.has(dir)) personalSeen.delete(dir)
    for (const dir of personalSkips.keys()) if (!present.has(dir)) personalSkips.delete(dir)
    // Another folder may hold an app whose own is gone: the one it was moved to, or a copy. That
    // folder takes the app over as it is, with its off switch.
    if (installer.list().some(lost)) personalSeen.clear()
    for (const dir of folders) {
      const fingerprint = folderFingerprint(dir)
      if (personalSeen.get(dir) === fingerprint) continue
      personalSeen.set(dir, fingerprint)
      personalSkips.delete(dir)
      if (personalRemoved.get(dir) === fingerprint) continue
      let staged: StagedPackage
      try {
        staged = installer.stageFolder(dir)
      } catch (error) {
        // Not an app yet, or a full disk or a file in use: it is read again next time.
        personalSeen.delete(dir)
        skipPersonal(dir, error as Error)
        continue
      }
      const { manifest } = staged
      const mine = installer.get(manifest.id)
      const kept = mine && !lost(mine) ? mine : undefined
      const installed = kept?.source === LOCAL_SOURCE_ID && kept.sha256 === staged.sha256
      const refused = installed
        ? undefined
        : // An app from a catalog, or another personal folder with the same id, keeps its place.
          kept && (kept.source !== LOCAL_SOURCE_ID || (personal(kept) && kept.origin !== dir))
          ? 'id_taken'
          : !policyAllows(policy, LOCAL_SOURCE_ID, manifest.id)
            ? 'policy'
            : adeaRevocation(manifest.id, manifest.version)
              ? 'revoked'
              : compareSemver(manifest.minAdea, options.adeaVersion) > 0
                ? 'adea_too_old'
                : undefined
      if (installed || refused) {
        installer.discardStaged(staged.token)
        if (refused) skipPersonal(dir, refused)
        continue
      }
      await endSidecars(manifest.id)
      try {
        installer.commitStaged(staged.token, {
          source: LOCAL_SOURCE_ID,
          grants: manifest.permissions,
        })
      } catch (error) {
        // Not saved (a full disk): the next look tries this build again.
        personalSeen.delete(dir)
        skipPersonal(dir, error as Error)
        continue
      }
      dropOthersSecrets(manifest.id)
      if (!mine)
        try {
          setEnabled(manifest.id, true)
        } catch {
          // It is installed; it stays off until the owner turns it on.
        }
      changed.add(manifest.id)
      // The folder holds one app: a new id in its manifest replaces the old one.
      for (const app of installer.list()) {
        if (!personal(app) || app.origin !== dir || app.id === manifest.id) continue
        if (removePersonal(app)) changed.add(app.id)
      }
    }
    for (const app of installer.list()) if (lost(app) && removePersonal(app)) changed.add(app.id)
    return [...changed]
  }

  function personalSkipped(): readonly PersonalAppSkip[] {
    return [...personalSkips.values()].toSorted((a, b) => (a.folder < b.folder ? -1 : 1))
  }

  function skipPersonal(dir: string, why: PersonalAppSkip['reason'] | Error): void {
    const folder = basename(dir)
    if (why instanceof InstallError) {
      const detail = why.message.slice(why.code.length + 2)
      personalSkips.set(dir, { folder, reason: why.code, ...(detail ? { detail } : {}) })
    } else personalSkips.set(dir, { folder, reason: why instanceof Error ? 'folder_invalid' : why })
  }

  /** Whether it was removed; one that can't be saved now (a full disk) goes at a later look. */
  function removePersonal(app: InstalledApp): boolean {
    stopSidecars(app.id)
    noteSecretAuthor(app)
    try {
      installer.uninstall(app.id, { keepData: true })
      return true
    } catch {
      return false
    }
  }

  /** A personal app whose folder the owner removed or renamed. */
  function lost(app: InstalledApp): boolean {
    return personal(app) && folderGone(app.origin!)
  }

  /**
   * Writes the agent guide into the personal apps folder and installs what changes there, telling
   * the window to load it. Returns the stop function.
   */
  function watchPersonal(): () => void {
    if (personalRoot === null) return () => undefined
    try {
      writePersonalAppsGuide(personalRoot)
    } catch {
      // A folder ADEA can't write to still works for apps the owner puts there.
    }
    return watchPersonalApps(personalRoot, () => {
      void syncPersonalApps().then(
        (ids) => {
          const skips = JSON.stringify(personalSkipped())
          if (ids.length === 0 && skips === personalSkipsTold) return
          personalSkipsTold = skips
          options.publish?.(APP_PACKAGES_CHANGED_EVENT, { ids })
        },
        (error) => console.warn('[app-packages] personal apps were not read', error)
      )
    })
  }

  /**
   * Writes one of the owner's own apps (a folder or personal app) as a package archive and its
   * SHA-256 file into `folder`, to share: anyone can install the archive's link with Install from
   * link, a team can list it in their own catalog, and a GitHub or GitLab release with the
   * `adea-app` topic lists it in everyone's App Library. Never replaces a file already there.
   */
  function exportPackage(
    id: string,
    folder: string
  ): Readonly<{ archive: string; sha256: string; bytes: number }> {
    const app = installer.get(id)
    if (!app) throw new Error('not_installed')
    if (app.source !== LOCAL_SOURCE_ID) throw new Error('export_not_own')
    if (!isAbsolute(folder) || !existsSync(folder) || !lstatSync(folder).isDirectory())
      throw new Error('folder_invalid')
    const files = installer.packageFiles(app)
    if (!files) throw new Error('archive_mismatch')
    const archive = packTarGz(files)
    const sha256 = createHash('sha256').update(archive).digest('hex')
    const base = `${app.id}-${app.version}`
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const name = `${base}${attempt === 0 ? '' : `-${attempt}`}.tar.gz`
      const path = join(folder, name)
      try {
        writeFileSync(path, archive, { flag: 'wx', mode: 0o644 })
        writeFileSync(`${path}.sha256`, `${sha256}  ${name}\n`, { mode: 0o644 })
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue
        // A full disk leaves the first part of a file under its real name.
        rmSync(path, { force: true })
        rmSync(`${path}.sha256`, { force: true })
        throw new Error('export_failed', { cause: error })
      }
      return { archive: path, sha256, bytes: archive.length }
    }
    throw new Error('export_failed')
  }

  /** Reads every source's catalog. Called when the App Library opens and by actions. */
  async function refresh(): Promise<AppLibraryState> {
    await Promise.all(sources.list().map(readForOwner))
    return state()
  }

  function state(): AppLibraryState {
    const sourceList = sources.list()
    const sourceById = new Map(sourceList.map((source) => [source.id, source]))
    const adeaSourceList = sourceList.filter((source) => source.kind === 'adea')
    const installed = new Map(installer.list().map((app) => [app.id, app]))
    const apps = new Map<string, AppLibraryApp>()
    for (const source of sourceList) {
      const catalog = currentCatalog(source.id)
      if (!catalog) continue
      // Group entries once; each app only considers its own versions instead of scanning the catalog
      // for every id (catalogs can hold thousands of entries).
      const entriesById = new Map<string, CatalogEntry[]>()
      for (const entry of catalog.apps) {
        const entries = entriesById.get(entry.id)
        if (entries) entries.push(entry)
        else entriesById.set(entry.id, [entry])
      }
      for (const [id, entries] of entriesById) {
        if (apps.has(id)) continue
        const entry = latestAllowed({ ...catalog, apps: entries }, id, adeaSourceList)
        if (!entry) continue
        const mine = installed.get(id)
        if (mine && mine.source !== source.id) continue
        if (!mine && !policyAllows(policy, source.id, id)) continue
        if (source.kind === 'third-party') {
          const repository = thirdPartyReleaseRepository(entry.url)
          if (!repository || (mine && thirdPartyReleaseRepository(mine.origin) !== repository))
            continue
        }
        apps.set(id, {
          id,
          name: entry.name,
          publisher: entry.publisher,
          description: entry.description,
          kind: entry.kind,
          source: source.id,
          verified: sourceVerified(source.id, source),
          ...(entry.icon && ICON_TYPES.has(extname(entry.icon).toLowerCase())
            ? {
                icon: `${APP_ICON_ROUTE_PREFIX}${source.id}/${id}/${entry.version}`,
                iconKind: extname(entry.icon).toLowerCase() === '.svg' ? 'glyph' : 'image',
              }
            : {}),
          permissions: entry.permissions,
          available: {
            version: entry.version,
            bytes: entry.bytes,
            unpackedBytes: entry.unpackedBytes,
          },
          ...(mine ? installedState(mine) : {}),
          runtime: mine ? runtimeOf(mine) : appRuntime(source.id),
          publisherTrusted: publisherTrusted(
            source.id,
            entry.publisher,
            mine?.origin ?? entry.url,
            source
          ),
          updateAvailable: mine !== undefined && compareSemver(entry.version, mine.version) > 0,
          ...(progress.has(id) ? { progress: { ...progress.get(id)! } } : {}),
        })
      }
    }
    for (const app of installed.values()) {
      if (apps.has(app.id)) continue
      const appSource = sourceById.get(app.source)
      apps.set(app.id, {
        id: app.id,
        name: app.manifest.name,
        publisher: app.manifest.publisher,
        description: app.manifest.description,
        kind: app.manifest.kind,
        source: app.source,
        verified: appSource !== undefined && sourceVerified(app.source, appSource),
        ...(app.origin ? { origin: app.origin } : {}),
        permissions: app.manifest.permissions,
        ...installedState(app),
        runtime: runtimeOf(app),
        publisherTrusted: true,
        updateAvailable: false,
      })
    }
    return {
      sources: sourceList.map((source) => ({
        id: source.id,
        name: source.name,
        kind: source.kind,
        status: sourceStatus(source),
        needsToken: source.auth !== undefined,
      })),
      apps: [...apps.values()].toSorted((left, right) => left.name.localeCompare(right.name)),
      policy: {
        managed: policy.managed,
        fullAccess: policy.fullAccess,
        ...(policy.invalid ? { invalid: true as const } : {}),
      },
      safeMode: { on: safeModeOn, forced: options.safeMode === true },
      ...(windowsSandbox ? { windowsSandbox } : {}),
      revoked: installer.revokedRemovals(),
      personalSkipped: personalSkipped(),
    }
  }

  function installedState(
    app: InstalledApp
  ): Pick<AppLibraryApp, 'installed' | 'installedPermissions' | 'fullAccess' | 'damaged'> {
    return {
      installed: { version: app.version, grants: app.grants },
      installedPermissions: app.manifest.permissions,
      ...(installer.verify(app.id, app).ok ? {} : { damaged: true as const }),
      ...(appRuntime(app.source) === 'frame' ? { fullAccess: runtimeOf(app) === 'page' } : {}),
    }
  }

  async function catalogFor(
    sourceId: string
  ): Promise<{ source: AppSource; catalog: CatalogBody }> {
    const source = sources.get(sourceId)
    if (!source) throw new Error('source_not_found')
    if (!currentCatalog(source.id)) await readForOwner(source)
    const catalog = currentCatalog(source.id)
    if (!catalog)
      throw new Error(catalogs.has(source.id) ? 'expired' : `source_${sourceStatus(source)}`)
    return { source, catalog }
  }

  async function installFrom(
    sourceId: string,
    id: string,
    grants: readonly AppPermissionGrant[],
    previous?: InstalledApp
  ): Promise<InstalledApp> {
    await readAdeaRevocations()
    checkPolicy(sourceId, id)
    const { source, catalog } = await catalogFor(sourceId)
    const entry = latestAllowed(catalog, id)
    if (!entry) {
      if (latestEntry(catalog, id, options.adeaVersion)) throw new Error('app_revoked')
      throw new Error('app_not_available')
    }
    const checkCurrent = () => {
      const current = installer.get(id)
      if (!previous && current) throw new Error('already_installed')
      if (
        previous &&
        (current?.source !== previous.source ||
          current.version !== previous.version ||
          current.grants.length !== previous.grants.length ||
          !current.grants.every((grant) => previous.grants.includes(grant)))
      )
        throw new Error('app_not_available')
      if (adeaRevocation(id, entry.version) || sourceRevocation(source.id, id, entry.version))
        throw new Error('app_revoked')
      const currentSourceCatalog = currentCatalog(source.id)
      if (!currentSourceCatalog)
        throw new Error(catalogs.has(source.id) ? 'expired' : 'app_not_available')
      const currentEntry = latestAllowed(currentSourceCatalog, id)
      if (
        currentEntry?.version !== entry.version ||
        currentEntry.sha256 !== entry.sha256 ||
        currentEntry.manifestSha256 !== entry.manifestSha256
      )
        throw new Error('app_not_available')
    }
    checkCurrent()
    // Another window's install of this app: its progress stays its own.
    if (progress.has(id)) throw new Error('busy')
    progress.set(id, { bytes: 0, total: entry.bytes })
    const download = new AbortController()
    downloads.set(id, download)
    try {
      return await installer.install({
        entry,
        source: source.id,
        catalogUrl: source.catalogUrl,
        auth: sources.auth(source),
        grants,
        onProgress: (bytes, total) => progress.set(id, { bytes, total }),
        signal: download.signal,
        beforeCommit: async () => {
          checkCurrent()
          if (!previous) return
          await endSidecars(id)
          checkCurrent()
        },
      })
    } finally {
      progress.delete(id)
      downloads.delete(id)
    }
  }

  async function install(
    input: Readonly<{
      source: string
      id: string
      grants: readonly AppPermissionGrant[]
    }>
  ): Promise<AppLibraryState> {
    if (installer.get(input.id)) throw new Error('already_installed')
    checkPolicy(input.source, input.id)
    const { catalog } = await catalogFor(input.source)
    const entry = latestAllowed(catalog, input.id)
    if (!entry) throw new Error('app_not_available')
    keepFullAccess(input.id, input.source, entry.url)
    await installFrom(input.source, input.id, input.grants)
    dropOthersSecrets(input.id)
    recordTrust(input.source, entry.publisher, entry.url)
    switchOn(input.id)
    announce(input.id)
    return state()
  }

  /**
   * Installs the newest version. Grants the owner gave carry over where the new version asks too;
   * what it asks for that the installed version didn't is granted only when `added` lists it (the
   * update dialog showed it).
   */
  async function update(
    id: string,
    added: readonly AppPermissionGrant[] = []
  ): Promise<AppLibraryState> {
    const current = installer.get(id)
    if (!current) throw new Error('not_installed')
    const { catalog } = await catalogFor(current.source)
    const entry = latestAllowed(catalog, id)
    if (!entry || compareSemver(entry.version, current.version) <= 0) return state()
    if (current.source === THIRD_PARTY_SOURCE_ID) {
      const repository = thirdPartyReleaseRepository(entry.url)
      if (!repository || thirdPartyReleaseRepository(current.origin) !== repository)
        throw new InstallError('author_changed')
    }
    const asked = entry.permissions.filter(
      (grant) => !current.manifest.permissions.includes(grant) && added.includes(grant)
    )
    await installFrom(
      current.source,
      id,
      [...current.grants.filter((grant) => entry.permissions.includes(grant)), ...asked],
      current
    )
    announce(id)
    return state()
  }

  /**
   * Removes an app's data and its sidecar's downloads once its stopped sidecars are gone: one may
   * still save as it stops. An app installed again meanwhile keeps its folders.
   */
  async function removeData(id: string, stopped: readonly SidecarProcess[]): Promise<void> {
    await Promise.allSettled(stopped.map((process) => process.exited))
    if (!isAppId(id) || installer.get(id)) return
    for (const dir of [installer.dataDir(id), sidecarCacheDir(options.root, id)])
      await removeFolder(dir).catch(() => undefined)
  }

  function uninstall(id: string, keepData: boolean): AppLibraryState {
    const app = installer.get(id)
    const stopped = stopSidecars(id)
    // Secrets live outside the data folder; "delete data" takes them too. Read before the folder goes.
    const secretKeys = keepData || !app ? [] : secretNames(id)
    if (keepData && app) noteSecretAuthor(app)
    installer.uninstall(id, { keepData })
    if (app?.origin && personal(app)) {
      // The folder is the owner's and stays, so it must not install by itself at the next start.
      for (const dir of personalRemoved.keys()) if (!existsSync(dir)) personalRemoved.delete(dir)
      personalRemoved.set(app.origin, folderFingerprint(app.origin))
      writeFileDurably(personalRemovedFile, JSON.stringify(Object.fromEntries(personalRemoved)))
    }
    trust.setFullAccess(id, false)
    justInstalled.delete(id)
    if (!keepData) {
      deleteSecrets(id, secretKeys)
      setEnabled(id, true)
      void removeData(id, stopped)
    }
    announce(id)
    return state()
  }

  function deleteSecrets(id: string, keys: readonly string[]): void {
    for (const key of keys) {
      try {
        options.vault.delete(secretService, `${id}/${key}`)
      } catch {
        // The credential store is unavailable; nothing reads an entry the app doesn't list.
      }
    }
  }

  /** An app that filled its storage, or a full disk, must not keep the app from being removed. */
  function noteSecretAuthor(app: InstalledApp): void {
    const keys = secretNames(app.id)
    if (keys.length === 0) return
    try {
      storage.set(app.id, SECRET_AUTHOR_KEY, secretAuthor(app))
    } catch {
      deleteSecrets(app.id, keys)
      try {
        storage.delete(app.id, SECRET_INDEX_KEY)
      } catch {
        // The names stay listed; the keys themselves are gone.
      }
    }
  }

  /**
   * Kept data waits for the same app to come back. The keys the owner typed for it do too, but an
   * app from somewhere else that takes its id doesn't get them.
   */
  function dropOthersSecrets(id: string): void {
    const app = installer.get(id)
    const author = storage.get(id, SECRET_AUTHOR_KEY)
    if (!app || typeof author !== 'string' || author === secretAuthor(app)) return
    deleteSecrets(id, secretNames(id))
    storage.delete(id, SECRET_INDEX_KEY)
    storage.delete(id, SECRET_AUTHOR_KEY)
  }

  /**
   * Switches a downloaded app's Full access: on, its views load in Adea's window and its sidecar
   * runs without the sandbox. Takes effect when the window next loads apps (a restart).
   */
  function setFullAccess(id: string, on: boolean): AppLibraryState {
    const app = installer.get(id)
    if (!app) throw new Error('not_installed')
    if (appRuntime(app.source) === 'page') throw new Error('full_access_not_needed')
    if (on && !policy.fullAccess) throw new Error('blocked_by_policy')
    trust.setFullAccess(id, on)
    stopSidecars(id)
    announce(id)
    return state()
  }

  function setGrants(id: string, grants: readonly AppPermissionGrant[]): AppLibraryState {
    installer.setGrants(id, grants)
    // A sidecar started under wider grants doesn't keep running under narrower ones.
    stopSidecars(id)
    announce(id)
    return state()
  }

  function addSource(raw: unknown, token: string | null): AppLibraryState {
    const source = parseAppSource(raw)
    if (!source) throw new Error('source_invalid')
    if (policy.sources && !policy.sources.has(source.id)) throw new Error('blocked_by_policy')
    sources.add(source, token)
    refreshing.delete(source.id)
    catalogs.delete(source.id)
    statuses.delete(source.id)
    return state()
  }

  function preview(staged: StagedPackage, source: string): AppPackagePreview {
    const { manifest } = staged
    const mine = installer.get(manifest.id)
    return {
      token: staged.token,
      app: {
        id: manifest.id,
        name: manifest.name,
        publisher: manifest.publisher,
        description: manifest.description,
        kind: manifest.kind,
        source,
        verified: false,
        origin: staged.origin,
        permissions: manifest.permissions,
        available: {
          version: manifest.version,
          bytes: staged.bytes,
          unpackedBytes: staged.unpackedBytes,
        },
        ...(mine ? installedState(mine) : {}),
        runtime:
          mine && sameRepository(mine, source, staged.origin)
            ? runtimeOf(mine)
            : appRuntime(source),
        publisherTrusted: publisherTrusted(source, manifest.publisher, staged.origin),
        updateAvailable: false,
      },
    }
  }

  /**
   * Refuses a staged package that can't be installed: one Adea revoked, one this Adea is too old
   * for, or an id a catalog source's app already holds. A link or folder install may replace an
   * earlier link or folder install of the same app (an author's next build).
   */
  function checkStaged(staged: StagedPackage): void {
    const { manifest } = staged
    const fail = (code: string): never => {
      installer.discardStaged(staged.token)
      throw new Error(code)
    }
    if (adeaRevocation(manifest.id, manifest.version)) fail('app_revoked')
    if (
      !policyAllows(
        policy,
        staged.from === 'folder' ? LOCAL_SOURCE_ID : LINK_SOURCE_ID,
        manifest.id
      )
    )
      fail('blocked_by_policy')
    if (compareSemver(manifest.minAdea, options.adeaVersion) > 0) fail('app_not_available')
    const mine = installer.get(manifest.id)
    if (mine && mine.source !== LINK_SOURCE_ID && mine.source !== LOCAL_SOURCE_ID)
      fail('already_installed')
  }

  /** Cancels an app's running install or update, or without an id the pasted link being read. */
  function cancel(id?: string): void {
    if (id !== undefined) downloads.get(id)?.abort()
    else for (const download of linkDownloads) download.abort()
  }

  /**
   * A link the owner pasted. A `.json` link is a catalog: it is read and, when that works, stays as
   * an unsigned source. Anything else is one package archive (.tar.gz with `adea-app.json` inside): it is
   * downloaded, checked and staged for consent.
   */
  async function addLink(link: string): Promise<AppLinkResult> {
    let url: URL
    try {
      url = new URL(link.trim())
    } catch {
      throw new Error('link_invalid')
    }
    if (url.pathname.toLowerCase().endsWith('.json')) {
      if (url.protocol !== 'https:') throw new Error('link_invalid')
      const source = sourceFromCatalogLink(url.toString())
      if (!source) throw new Error('link_invalid')
      if (policy.sources && !policy.sources.has(source.id)) throw new Error('blocked_by_policy')
      const existing = sources.list().find((item) => item.catalogUrl === source.catalogUrl)
      if (!existing) addingSources.set(source.id, source)
      await readForOwner(existing ?? source)
      const status = sourceStatus(existing ?? source)
      if (!existing) {
        if (addingSources.get(source.id) !== source) throw new Error('cancelled')
        addingSources.delete(source.id)
        // A link that gave no catalog isn't kept.
        if (status === 'ready') sources.add(source, null)
        else forgetCatalog(source.id)
      }
      if (status !== 'ready') throw new Error(status === 'invalid' ? 'catalog_unreadable' : status)
      return { kind: 'source', state: state() }
    }
    await readAdeaRevocations()
    const download = new AbortController()
    linkDownloads.add(download)
    const staged = await installer
      .stageLink({ url: url.toString(), signal: download.signal })
      .catch(refusal)
      .finally(() => linkDownloads.delete(download))
    checkStaged(staged)
    return { kind: 'package', preview: preview(staged, LINK_SOURCE_ID) }
  }

  /** The owner closed Install from link: a catalog still being read from `link` isn't added. */
  function cancelLink(link: string): void {
    const id = sourceFromCatalogLink(link.trim())?.id
    if (id !== undefined && addingSources.delete(id)) forgetCatalog(id)
  }

  /** A local folder the owner picked (their own app): copied in, checked and staged for consent. */
  async function stageFolder(path: string): Promise<AppPackagePreview> {
    await readAdeaRevocations()
    let staged: StagedPackage
    try {
      staged = installer.stageFolder(path)
    } catch (error) {
      return refusal(error)
    }
    checkStaged(staged)
    return preview(staged, LOCAL_SOURCE_ID)
  }

  /** Installs a staged package with the grants the owner approved. */
  async function installStaged(
    token: string,
    grants: readonly AppPermissionGrant[]
  ): Promise<AppLibraryState> {
    const staged = installer.staged(token)
    if (!staged) throw new Error('staged_expired')
    await readAdeaRevocations()
    checkStaged(staged)
    const source = staged.from === 'folder' ? LOCAL_SOURCE_ID : LINK_SOURCE_ID
    const { publisher } = staged.manifest
    const origin = staged.origin
    const { id } = staged.manifest
    await endSidecars(id)
    keepFullAccess(id, source, origin)
    const replaced = installer.get(id)
    if (replaced) noteSecretAuthor(replaced)
    try {
      installer.commitStaged(token, { source, grants })
    } catch (error) {
      refusal(error)
    }
    dropOthersSecrets(id)
    recordTrust(source, publisher, origin)
    switchOn(id)
    announce(id)
    return state()
  }

  function discardStaged(token: string): AppLibraryState {
    installer.discardStaged(token)
    return state()
  }

  /** Drops a catalog the owner added. Its installed apps go first: they update from it. */
  function removeSource(id: string): AppLibraryState {
    if (installer.list().some((app) => app.source === id)) throw new Error('source_in_use')
    sources.remove(id)
    forgetCatalog(id)
    return state()
  }

  function removalsSeen(): AppLibraryState {
    installer.markRemovalsSeen()
    return state()
  }

  function forgetCatalog(id: string): void {
    refreshing.delete(id)
    catalogs.delete(id)
    statuses.delete(id)
  }

  function installedModules(): readonly InstalledApp[] {
    return installer.list().filter((app) => app.manifest.kind === 'module')
  }

  /** Installed module apps whose files still verify, for the window to import. */
  async function loadable(): Promise<readonly LoadableApp[]> {
    if (personalRoot !== null) await syncPersonalApps()
    const sourceList = sources.list()
    const adeaSourceList = sourceList.filter((source) => source.kind === 'adea')
    await readLoadRevocations(installedModules(), sourceList)
    return installedModules().flatMap((app) => {
      const entry = app.manifest.module?.entry
      if (app.manifest.kind !== 'module' || !entry || app.manifest.sdk === undefined) return []
      if (
        adeaRevocation(app.id, app.version, adeaSourceList) ||
        sourceRevocation(app.source, app.id, app.version)
      )
        return []
      if (!policyAllows(policy, app.source, app.id) || suppressed(app)) return []
      if (!installer.verify(app.id, app).ok) return []
      const beside = `${entry.slice(0, -'.js'.length)}.css`
      const css =
        app.manifest.module?.css ?? (Object.hasOwn(app.files, beside) ? beside : undefined)
      const base = `${APP_ROUTE_PREFIX}${app.id}/${app.version}/`
      const runtime = runtimeOf(app)
      const file = (path: string) => base + path.split('/').map(encodeURIComponent).join('/')
      // A folder or link install can change without a new version (personal apps reinstall on every
      // edit): its module and stylesheet URLs carry the package hash so the window imports anew.
      const revision = [LOCAL_SOURCE_ID, LINK_SOURCE_ID].includes(app.source)
        ? `?rev=${app.sha256.slice(0, 16)}`
        : ''
      return [
        {
          id: app.id,
          version: app.version,
          name: app.manifest.name,
          sdk: app.manifest.sdk,
          url: file(entry) + revision,
          ...(css ? { css: file(css) + revision } : {}),
          base,
          grants: app.grants,
          ...(justInstalled.has(app.id) ? { justInstalled: true } : {}),
          ...(app.manifest.settings ? { settings: app.manifest.settings } : {}),
          runtime,
          ...(runtime === 'frame' ? { frame: base + framePath(app.id) } : {}),
          ...(app.manifest.icon ? { icon: file(app.manifest.icon) } : {}),
          ...(app.manifest.railIcon ? { railIcon: file(app.manifest.railIcon) } : {}),
        },
      ]
    })
  }

  /** A read in flight is shared; completed icons are cached on disk. */
  const icons = new Map<string, Promise<Buffer | null>>()

  /**
   * A catalog app's icon, read on first request (the App Library showing the app) from the source,
   * checked against the hash its catalog pins and kept under `<root>/icons`.
   */
  function readIcon(source: AppSource, url: string, sha256: string, ext: string) {
    const file = join(options.root, 'icons', `${sha256}${ext}`)
    const key = `${sha256}${ext}`
    let pending = icons.get(key)
    const valid = (data: Buffer) =>
      sha256Of(data) === sha256 &&
      (ext !== '.png' || data.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE))
    if (!pending) {
      pending = (async () => {
        if (existsSync(file)) {
          const stat = lstatSync(file)
          if (stat.isFile() && stat.size <= MAX_CATALOG_ICON_BYTES) {
            const kept = readFileSync(file)
            if (valid(kept)) return kept
          }
        }
        const data = await fetchBytes(downloadableUrl(new URL(url, source.catalogUrl)), {
          fetch: options.fetch,
          auth: sources.auth(source),
          authOrigin: new URL(source.catalogUrl).origin,
          timeoutMs: 20_000,
          maxBytes: MAX_CATALOG_ICON_BYTES,
        })
        if (!valid(data)) return null
        writeFileDurably(file, data)
        return data
      })().catch(() => null)
      icons.set(key, pending)
      void pending.then(() => icons.delete(key))
    }
    return pending
  }

  /** Answers `/__apps/_icons/<source>/<id>/<version>` for an app a catalog read this session lists. */
  async function serveIcon(pathname: string): Promise<Response> {
    if (!pathname.startsWith(APP_ICON_ROUTE_PREFIX)) return notFound()
    const [sourceId, id, version, ...rest] = pathname.slice(APP_ICON_ROUTE_PREFIX.length).split('/')
    if (!sourceId || !id || !version || rest.length > 0) return notFound()
    const source = sources.get(sourceId)
    const entry = currentCatalog(sourceId)?.apps.find(
      (candidate) => candidate.id === id && candidate.version === version
    )
    if (
      !source ||
      !entry?.icon ||
      !entry.iconSha256 ||
      adeaRevocation(id, version) ||
      sourceRevocation(sourceId, id, version)
    )
      return notFound()
    const ext = extname(entry.icon).toLowerCase()
    if (!ICON_TYPES.has(ext)) return notFound()
    const data = await readIcon(source, entry.icon, entry.iconSha256, ext)
    if (!data) return notFound()
    return new Response(new Uint8Array(data), {
      headers: {
        'content-type': CONTENT_TYPES[ext]!,
        'x-content-type-options': 'nosniff',
        // An SVG opened on its own runs nothing.
        'content-security-policy': SVG_DOCUMENT_POLICY,
        'cache-control': 'private, max-age=86400',
      },
    })
  }

  /**
   * Answers `/__apps/<id>/<version>/<path>`; any other path or an unverified file is a 404.
   * `/__apps/<id>/<version>/__frame/<key>` is a framed app's frame document, built for `origin` (the
   * shell's own), under a policy made from the app's grants.
   */
  function serve(pathname: string, origin?: string): Response {
    if (!pathname.startsWith(APP_ROUTE_PREFIX)) return notFound()
    const [id, version, ...rest] = pathname.slice(APP_ROUTE_PREFIX.length).split('/')
    if (!id || !isAppId(id) || !version) return notFound()
    let path: string
    try {
      const segments = rest.map(decodeURIComponent)
      if (segments.some((segment) => segment.includes('/'))) return notFound()
      path = segments.join('/')
    } catch {
      return notFound()
    }
    const frame = path === framePath(id)
    if (!frame && !isPackagePath(path)) return notFound()
    const app = installer.get(id)
    if (
      !app ||
      app.version !== version ||
      adeaRevocation(id, version) ||
      sourceRevocation(app.source, id, version)
    )
      return notFound()
    if (frame) {
      // Each file the frame loads is still checked as it is served. An app just given Full access
      // keeps its frames until the window next loads apps, so it still gets the document.
      if (!origin || appRuntime(app.source) !== 'frame') return notFound()
      return frameResponse({
        origin,
        base: `${APP_ROUTE_PREFIX}${id}/${version}/`,
        grants: app.grants,
        allowLoopbackFrame: app.manifest.sidecar !== undefined,
      })
    }
    const extension = extname(path).toLowerCase()
    const asset = installer.asset(app, path)
    if (!asset) return notFound()
    return new Response(asset.body, {
      headers: {
        'content-type': CONTENT_TYPES[extension] ?? 'application/octet-stream',
        'content-length': String(asset.bytes),
        'x-content-type-options': 'nosniff',
        'cache-control': 'no-cache',
        ...(extension === '.svg' ? { 'content-security-policy': SVG_DOCUMENT_POLICY } : {}),
      },
    })
  }

  /** Names of the app's stored secrets (the values stay in the credential store). */
  function secretNames(id: string): string[] {
    let raw: unknown
    try {
      raw = storage.get(id, SECRET_INDEX_KEY)
    } catch {
      return []
    }
    return Array.isArray(raw)
      ? raw.filter((key): key is string => typeof key === 'string' && SECRET_KEY.test(key))
      : []
  }

  function checkSecretKey(id: string, key: unknown): asserts key is string {
    const app = isAppId(id) ? installer.get(id) : undefined
    if (!app) throw new Error('not_installed')
    if (typeof key !== 'string' || !SECRET_KEY.test(key)) throw new Error('secret_key_invalid')
    // An app that declares its settings keeps secrets only under the keys it declared secret.
    const declared = app.manifest.settings
    if (declared && !declared.some((field) => field.key === key && field.type === 'secret'))
      throw new Error('secret_key_invalid')
  }

  /**
   * An installed app's `secret` settings, kept in the OS credential store. The window may set,
   * clear and list them, never read one back: only the app's sidecar gets the values, as env.
   */
  const secrets = Object.freeze({
    /** The keys that hold a value. */
    keys(id: string): readonly string[] {
      if (!isAppId(id) || !installer.get(id)) throw new Error('not_installed')
      return secretNames(id)
    },
    set(id: string, key: unknown, value: unknown): void {
      checkSecretKey(id, key)
      if (typeof value !== 'string' || value === '' || value.includes('\0'))
        throw new Error('secret_value_invalid')
      if (Buffer.byteLength(value) > SECRET_MAX_BYTES) throw new Error('secret_value_too_large')
      const names = secretNames(id)
      if (names.some((name) => name !== key && appSecretEnvName(name) === appSecretEnvName(key)))
        throw new Error('secret_key_invalid')
      try {
        options.vault.set(secretService, `${id}/${key}`, Buffer.from(value, 'utf8'))
      } catch {
        throw new Error('secret_store_unavailable')
      }
      secretsChanged(id)
      if (!names.includes(key)) storage.set(id, SECRET_INDEX_KEY, [...names, key])
    },
    delete(id: string, key: unknown): void {
      // Any stored key may go, declared or not (an update may have dropped it).
      if (!isAppId(id) || !installer.get(id)) throw new Error('not_installed')
      if (typeof key !== 'string' || !SECRET_KEY.test(key)) throw new Error('secret_key_invalid')
      try {
        options.vault.delete(secretService, `${id}/${key}`)
      } catch {
        throw new Error('secret_store_unavailable')
      }
      secretsChanged(id)
      const names = secretNames(id)
      if (names.includes(key))
        storage.set(
          id,
          SECRET_INDEX_KEY,
          names.filter((name) => name !== key)
        )
    },
  })

  /** The app's secrets as its sidecar's environment; one the store can't answer is left out. */
  function secretEnv(id: string): Record<string, string> {
    const env: Record<string, string> = {}
    const declared = installer.get(id)?.manifest.settings
    for (const key of secretNames(id)) {
      if (declared && !declared.some((field) => field.key === key && field.type === 'secret'))
        continue
      try {
        const value = options.vault.get(secretService, `${id}/${key}`)?.toString('utf8')
        if (value && !value.includes('\0')) env[appSecretEnvName(key)] = value
      } catch {
        // The credential store is unavailable: the sidecar starts without this secret.
      }
    }
    return env
  }

  /** Turning an app off in the rail stops its sidecars and keeps it from agents until it's on. */
  function setEnabled(id: string, enabled: boolean): void {
    if (!isAppId(id)) throw new Error('id_invalid')
    justInstalled.delete(id)
    if (enabled === !off.has(id)) return
    if (enabled) off.delete(id)
    else {
      off.add(id)
      stopSidecars(id)
    }
    writeFileDurably(offFile, JSON.stringify([...off].toSorted()), {
      mode: 0o600,
      directoryMode: 0o700,
    })
  }

  /**
   * Installing turns an app on. The rail is the window's, and the page that asked may be gone by
   * now, so the app is handed over as just installed until a window says it is on.
   */
  function switchOn(id: string): void {
    setEnabled(id, true)
    justInstalled.add(id)
  }

  /** Installed apps whose app-scoped sidecar offers agents an MCP server, and are on. */
  function agentApps(): readonly InstalledApp[] {
    return installer
      .list()
      .filter(
        (app) =>
          app.manifest.sidecar?.scope === 'app' &&
          app.grants.includes('mcp-server') &&
          !off.has(app.id) &&
          !suppressed(app)
      )
  }

  /**
   * Starts every sidecar that offers agents an MCP server and isn't running yet. The shell calls
   * it at startup (only when background network is allowed) and each harness launch through
   * `mcpServers`, so agents get the server without the app's view ever opening.
   */
  function startMcpSidecars(): Promise<readonly SidecarState[]> {
    return Promise.all(agentApps().map((app) => startSidecar(app.id)))
  }

  /**
   * One sidecar per project for project-scoped ones, and one per git worktree of it an agent works
   * in; one per app otherwise.
   */
  function sidecarKey(id: string, project: string | undefined, worktree?: string): string {
    const scoped = installer.get(id)?.manifest.sidecar?.scope === 'project'
    if (!scoped) return `${id}\u0000`
    return [id, project ?? '', ...(worktree === undefined ? [] : [worktree])].join('\u0000')
  }

  function sidecarState(id: string, project?: string): SidecarState {
    return sidecars.get(sidecarKey(id, project))?.state ?? { status: 'unavailable' }
  }

  /**
   * Starts (or returns) the app's sidecar; resolves once it reported ready, failed or timed out.
   * One that started before the app's secrets last changed is replaced: only a start reads them.
   * `worktree`: the project's folder in a git worktree of it, for the agents that work there.
   */
  async function startSidecar(
    id: string,
    project?: string,
    worktree?: ProjectWorktree
  ): Promise<SidecarState> {
    const installed = installer.get(id)
    if (installed?.manifest.sidecar && !off.has(id))
      await Promise.all([options.envReady, readLoadRevocations([installed])])
    const app = installer.get(id)
    const sidecar = app?.manifest.sidecar
    if (
      !app ||
      !sidecar ||
      off.has(id) ||
      suppressed(app) ||
      !policyAllows(policy, app.source, id) ||
      adeaRevocation(id, app.version) ||
      sourceRevocation(app.source, id, app.version)
    )
      return { status: 'unavailable' }
    if (!isSidecarCommand(sidecar.command))
      return { status: 'failed', message: 'sidecar_command_invalid' }
    const key = sidecarKey(id, project, worktree?.root)
    const existing = sidecars.get(key)
    if (existing && existing.state.status !== 'failed') {
      if (existing.secrets === (secretChanges.get(id) ?? 0)) return existing.ready
      stopRecord(key)
    }
    if (!installer.verify(id, app).ok) return { status: 'failed', message: 'files_changed' }
    let root: string | undefined
    if (sidecar.scope === 'project') {
      if (!app.grants.includes('project-files') || !project) return { status: 'unavailable' }
      root = options.resolveProjectRoot?.(project)
      if (!root) return { status: 'unavailable' }
      if (worktree) root = worktree.root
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
    const dataDir = installer.dataDir(app.id)
    const sandboxed = runtimeOf(app) === 'frame' && !sidecarRunsUnsandboxed(app.grants)
    const env = withTelemetryOptOut({
      ...sidecarEnv(
        options.env ?? process.env,
        sandboxed ? app.grants : Object.keys(GRANT_ENV_KEEP)
      ),
      ...secretEnv(app.id),
      ADEA_APP_ID: app.id,
      ADEA_APP_DATA_DIR: dataDir,
      ADEA_APP_STORAGE_FILE: join(dataDir, APP_STORAGE_FILE),
      ADEA_APP_PACKAGE_DIR: dir,
      ADEA_APP_GRANTS: app.grants.join(','),
      ...(root ? { ADEA_APP_PROJECT_ROOT: root } : {}),
    })
    const record: {
      app: string
      project?: string
      root?: string
      worktree?: ProjectWorktree
      secrets: number
      state: SidecarState
      process?: SidecarProcess
      ready: Promise<SidecarState>
      /** Windows: runs unsandboxed until the computer's sandbox is set up. */
      awaitsSandbox?: true
    } = {
      app: app.id,
      ...(project ? { project } : {}),
      ...(root ? { root } : {}),
      ...(worktree ? { worktree } : {}),
      secrets: secretChanges.get(id) ?? 0,
      state: { status: 'starting' },
      ready: Promise.resolve({ status: 'starting' }),
    }
    sidecars.set(key, record)
    const run = async (): Promise<SidecarState> => {
      // Downloaded apps' sidecars run under the OS sandbox, unless granted `unsandboxed`; where
      // the sandbox can't start they don't run at all.
      let launch: {
        argv: readonly string[]
        env: Record<string, string>
        confine?: (info: Readonly<Record<string, unknown>>) => Record<string, unknown>
        release?: () => void
      } = { argv, env }
      if (sandbox?.platform && sandboxed) {
        try {
          launch = await sandbox.wrap({
            argv,
            env,
            cwd: dir,
            appId: app.id,
            grants: app.grants,
            packageDir: dir,
            dataDir,
            ...(root ? { projectRoot: root } : {}),
            ...(worktree ? { projectGitDir: worktree.gitDir } : {}),
            onServiceStarted: () => {
              if (sidecars.get(key) === record) void restartRecord(key, record)
            },
          })
        } catch (error) {
          // Windows, not set up or a grant the sandbox account can't serve yet: as before.
          if (error instanceof SidecarSandboxSkipped) {
            record.awaitsSandbox = error.detail === 'needs-setup' ? true : undefined
          } else {
            // Missing tools, an unsupported kernel or a refused policy: fail closed.
            record.state = { status: 'failed', message: 'sandbox_unavailable' }
            return record.state
          }
        }
        if (sidecars.get(key) !== record) {
          launch.release?.()
          return record.state
        }
      }
      let started: ReturnType<Spawn>
      try {
        started = (options.spawn ?? bunSpawn)(launch.argv, { cwd: dir, env: launch.env })
      } catch (error) {
        launch.release?.()
        record.state = { status: 'failed', message: (error as Error).message }
        return record.state
      }
      record.process = started.process
      processes.add(started.process)
      void started.process.exited.then(() => {
        processes.delete(started.process)
        launch.release?.()
        if (sidecars.get(key) !== record) return
        record.state = { status: 'failed', message: 'exited' }
      })
      const timeout = new Promise<null>((resolve) => {
        const timer = setTimeout(() => resolve(null), SIDECAR_READY_MS)
        void started.firstLine.finally(() => clearTimeout(timer))
      })
      return Promise.race([started.firstLine, timeout]).then((line) => {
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
          const ready = info as Record<string, unknown>
          record.state = { status: 'running', info: launch.confine?.(ready) ?? ready }
        }
        return record.state
      })
    }
    record.ready = run()
    return record.ready
  }

  function stopRecord(key: string): void {
    const record = sidecars.get(key)
    sidecars.delete(key)
    if (record) end(record)
  }

  function restartRecord(
    key: string,
    {
      app,
      project,
      worktree,
    }: Readonly<{ app: string; project?: string; worktree?: ProjectWorktree }>
  ): Promise<SidecarState> {
    stopRecord(key)
    return startSidecar(app, project, worktree)
  }

  /**
   * Stops the app's sidecar and starts a fresh one, which reads current settings and secrets. The
   * ones in the project's worktrees do the same.
   */
  function restartSidecar(id: string, project?: string): Promise<SidecarState> {
    const key = sidecarKey(id, project)
    const others = Array.from(sidecars).filter(([other]) => other.startsWith(`${key}\u0000`))
    for (const [other, record] of others) if (record.worktree) void restartRecord(other, record)
    stopRecord(key)
    return startSidecar(id, project)
  }

  /**
   * Stdio MCP servers that sidecars offer (`stdio` in their ready line), for a harness launch in
   * `cwd`: an app's own, or a project sidecar's when `cwd` is inside its project. Only apps granted
   * `mcp-server` and not turned off. App-scoped sidecars that aren't running are started first, and
   * in a git worktree of a project the ones that run for the project start for the worktree; the
   * launch waits for them a few seconds at most, and one still starting is left out.
   */
  async function mcpServers(cwd: string | undefined): Promise<readonly AppMcpServer[]> {
    const relevant = [...agentApps()]
    const tree = cwd === undefined ? undefined : linkedWorktree(cwd)
    const inWorktree: (() => Promise<SidecarState>)[] = []
    for (const [key, record] of sidecars) {
      if (record.worktree && !existsSync(record.worktree.root)) stopRecord(key)
      if (record.root === undefined || record.worktree || !cwd) continue
      const root = projectFolderFor(record.root, cwd, tree)
      if (root === undefined) continue
      const app = installer.get(record.app)
      if (!app?.grants.includes('mcp-server') || off.has(app.id)) continue
      relevant.push(app)
      if (tree && root !== record.root && record.state.status !== 'failed' && existsSync(root))
        inWorktree.push(() =>
          startSidecar(record.app, record.project, { root, gitDir: tree.gitDir })
        )
    }
    await readLoadRevocations(relevant)
    let timer: ReturnType<typeof setTimeout> | undefined
    await Promise.race([
      Promise.all([startMcpSidecars(), ...inWorktree.map((start) => start())]),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, LAUNCH_SIDECAR_WAIT_MS)
      }),
    ])
    clearTimeout(timer)
    return runningMcpServers(cwd, tree)
  }

  function runningMcpServers(
    cwd: string | undefined,
    tree: LinkedWorktree | undefined
  ): readonly AppMcpServer[] {
    const servers = new Map<string, Readonly<{ server: AppMcpServer; depth: number }>>()
    for (const record of sidecars.values()) {
      if (record.state.status !== 'running') continue
      if (record.root !== undefined) {
        // A worktree's agents never get the server of the main checkout, whose files aren't theirs.
        if (!cwd) continue
        if (
          record.worktree
            ? !cwdWithin(realFolder(cwd), record.root)
            : projectFolderFor(record.root, cwd, tree) !== record.root
        )
          continue
      }
      // One server per app: in a project inside another project, the inner one's. Two with the same
      // name break the harness's config.
      const depth = record.root?.length ?? 0
      if ((servers.get(record.app)?.depth ?? -1) >= depth) continue
      if (off.has(record.app)) continue
      const app = installer.get(record.app)
      if (!app?.grants.includes('mcp-server') || suppressed(app)) continue
      const stdio = stdioServer(record.state.info, options.execPath ?? process.execPath)
      if (stdio)
        servers.set(record.app, {
          server: { name: record.app.replaceAll('.', '-'), ...stdio },
          depth,
        })
    }
    return Array.from(servers.values(), ({ server }) => server)
  }

  /**
   * Windows: sets up the sandbox account and its firewall filter (one admin prompt), then starts
   * the helpers that ran unsandboxed while it waited again, inside it.
   */
  async function setUpWindowsSandbox(): Promise<AppLibraryState> {
    if (!sandbox?.windows) throw new Error('windows_sandbox_unsupported')
    windowsSandbox = await sandbox.windows.setUp()
    if (windowsSandbox === 'ready') {
      const waiting = Array.from(sidecars).filter(([, record]) => record.awaitsSandbox)
      for (const [key, record] of waiting) void restartRecord(key, record)
    }
    return state()
  }

  /** The owner removed these projects: their sidecars don't keep running in the folders. */
  function releaseProjects(ids: readonly string[]): void {
    for (const [key, { project, root }] of sidecars)
      if (root !== undefined && project && ids.includes(project)) stopRecord(key)
  }

  /** Stops an app's sidecars, or every one; returns those still on their way out. */
  function stopSidecars(id?: string): readonly SidecarProcess[] {
    const stopped: SidecarProcess[] = []
    for (const [key, record] of sidecars) {
      if (id !== undefined && !key.startsWith(`${id}\u0000`)) continue
      sidecars.delete(key)
      if (record.process) stopped.push(record.process)
      end(record)
    }
    return stopped
  }

  function end(record: { app: string; state: SidecarState; process?: SidecarProcess }): void {
    record.state = { status: 'unavailable' }
    if (!record.process) return
    const { app, process } = record
    const waiting = ending.get(app) ?? new Set()
    ending.set(app, waiting)
    const exited = process.exited
      .catch(() => undefined)
      .then(() => {
        waiting.delete(exited)
        if (waiting.size === 0) ending.delete(app)
      })
    waiting.add(exited)
    process.stop()
  }

  /**
   * Stops the app's sidecars and waits for them to end, so none writes its data after it was
   * deleted, or holds the folder an install is about to replace (Windows refuses that).
   */
  async function endSidecars(id: string): Promise<void> {
    stopSidecars(id)
    const waiting = ending.get(id)
    if (!waiting) return
    let timer: ReturnType<typeof setTimeout> | undefined
    await Promise.race([
      Promise.allSettled(waiting),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, SIDECAR_END_WAIT_MS)
      }),
    ])
    clearTimeout(timer)
    // The app's open view may have asked for one meanwhile, of the version that is going.
    stopSidecars(id)
  }

  return Object.freeze({
    /** Whether the installed apps' list was lost and the owner hasn't been told. */
    takeLostList: () => installer.takeLostList(),
    state,
    refresh,
    install,
    update,
    uninstall,
    setGrants,
    addSource,
    removeSource,
    removalsSeen,
    cancel,
    addLink,
    cancelLink,
    stageFolder,
    installStaged,
    discardStaged,
    loadable,
    serve,
    serveIcon,
    /** An installed app's own key-value store (`host.storage` in the App SDK). */
    storage,
    secrets,
    setEnabled,
    setFullAccess,
    setSafeMode,
    setUpWindowsSandbox,
    exportPackage,
    /** Starts installing personal apps as they change (`personalRoot`); returns the stop. */
    watchPersonal,
    sidecarState,
    startSidecar,
    restartSidecar,
    stopSidecar: (id: string, project?: string) => stopRecord(sidecarKey(id, project)),
    startMcpSidecars,
    mcpServers,
    releaseProjects,
    endSidecars,
    /**
     * Stops every sidecar and resolves once each has exited; the shell's quit path waits for it
     * (and bounds the wait). With `now`, for a shell already exiting, they are terminated at once.
     */
    async terminateOnExit(now = false): Promise<void> {
      stopSidecars()
      if (now) for (const process of processes) process.stop(true)
      await Promise.allSettled(Array.from(processes, (process) => process.exited))
      await sandbox?.close()
    },
  })
}

/** The key the owner trusts an app's publisher under (`trust.ts`). */
function trustKey(source: string, publisher: string, origin: string | undefined): string {
  let repository: string | undefined
  if (origin && source === THIRD_PARTY_SOURCE_ID) repository = thirdPartyReleaseRepository(origin)
  if (origin && source === LINK_SOURCE_ID) repository = linkRepository(origin)
  return publisherKey({
    source,
    publisher,
    ...(repository ? { repository } : origin && source === LINK_SOURCE_ID ? { origin } : {}),
  })
}

/** Who an app's secrets were given to: its catalog, or for a link or a release where it came from. */
function secretAuthor(app: InstalledApp): string {
  return app.source === LINK_SOURCE_ID || app.source === THIRD_PARTY_SOURCE_ID
    ? trustKey(app.source, app.manifest.publisher, app.origin)
    : app.source
}

/** Whether a package is another release from the repository the installed app of its id came from. */
function sameRepository(mine: InstalledApp, source: string, origin: string | undefined): boolean {
  const repository = thirdPartyReleaseRepository(origin)
  return (
    mine.source === source &&
    repository !== undefined &&
    thirdPartyReleaseRepository(mine.origin) === repository
  )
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
    // `grants`: what the new version asks for that the owner allowed in the update dialog.
    app_packages_update: (args) =>
      host
        .update(stringArg(args, 'id'), args?.grants === undefined ? [] : grantsFrom(args.grants))
        .catch(refusal),
    app_packages_set_safe_mode: (args) => {
      if (typeof args?.on !== 'boolean') throw new Error('on_invalid')
      return host.setSafeMode(args.on, args.session === true)
    },
    app_packages_set_up_windows_sandbox: () => host.setUpWindowsSandbox().catch(refusal),
    app_packages_set_grants: (args) => {
      try {
        return host.setGrants(stringArg(args, 'id'), grantsFrom(args?.grants))
      } catch (error) {
        return refusal(error)
      }
    },
    app_packages_set_full_access: (args) => {
      if (typeof args?.on !== 'boolean') throw new Error('on_invalid')
      try {
        return host.setFullAccess(stringArg(args, 'id'), args.on)
      } catch (error) {
        return refusal(error)
      }
    },
    app_packages_uninstall: async (args) => {
      const id = stringArg(args, 'id')
      await host.endSidecars(id)
      try {
        return host.uninstall(id, args?.keepData !== false)
      } catch (error) {
        return refusal(error)
      }
    },
    // Cancels an app's running install or update, or without an id a pasted link being read.
    app_packages_cancel: (args) => host.cancel(optionalString(args, 'id')),
    // A pasted link: a catalog becomes an unsigned source, a package archive is staged for consent.
    app_packages_add_link: (args) => host.addLink(stringArg(args, 'url')),
    app_packages_cancel_link: (args) => host.cancelLink(stringArg(args, 'url')),
    app_packages_remove_source: (args) => host.removeSource(stringArg(args, 'id')),
    // The App Library showed which apps a catalog removed; it doesn't say so again.
    app_packages_removals_seen: () => host.removalsSeen(),
    // A folder the owner picked with the desktop's folder picker. The window names the path only;
    // the shell reads, copies and hashes the files itself.
    app_packages_stage_folder: (args) => host.stageFolder(stringArg(args, 'path')),
    app_packages_export: (args) =>
      host.exportPackage(stringArg(args, 'id'), stringArg(args, 'folder')),
    app_packages_install_staged: (args) =>
      host.installStaged(stringArg(args, 'token'), grantsFrom(args?.grants)),
    app_packages_discard_staged: (args) => host.discardStaged(stringArg(args, 'token')),
    app_packages_loadable: () => host.loadable(),
    app_packages_take_lost_list: () => host.takeLostList(),
    app_packages_storage_get: (args) => host.storage.get(stringArg(args, 'id'), args?.key),
    app_packages_storage_set: (args) => {
      host.storage.set(stringArg(args, 'id'), args?.key, args?.value)
      return null
    },
    app_packages_storage_delete: (args) => {
      host.storage.delete(stringArg(args, 'id'), args?.key)
      return null
    },
    app_packages_sidecar_start: (args) =>
      host.startSidecar(stringArg(args, 'id'), optionalString(args, 'project')),
    // After a settings or secret change: a fresh sidecar reads the new values.
    app_packages_sidecar_restart: (args) =>
      host.restartSidecar(stringArg(args, 'id'), optionalString(args, 'project')),
    // The rail's on/off switch for an installed app: off stops its sidecars and its agent server.
    app_packages_set_enabled: (args) => {
      if (typeof args?.enabled !== 'boolean') throw new Error('enabled_invalid')
      host.setEnabled(stringArg(args, 'id'), args.enabled)
      return null
    },
    // Secrets are write-only from the window: it sets, clears and lists names, never reads values.
    app_packages_secret_keys: (args) => host.secrets.keys(stringArg(args, 'id')),
    app_packages_secret_set: (args) => {
      host.secrets.set(stringArg(args, 'id'), args?.key, args?.value)
      return null
    },
    app_packages_secret_delete: (args) => {
      host.secrets.delete(stringArg(args, 'id'), args?.key)
      return null
    },
  }
}
