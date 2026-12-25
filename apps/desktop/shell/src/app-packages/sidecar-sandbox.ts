// The OS sandbox for downloaded apps' sidecars (Community and third-party sources): Seatbelt on
// macOS and bubblewrap on Linux, through Anthropic's sandbox-runtime. A sandboxed sidecar reads
// what the user's account can, except secret, credential and socket folders and the rest of
// Adea's data; it writes only its app's data folder, its own run and cache folders, and the open
// project when it holds `project-files`; and it reaches the network only through a local proxy
// that lets through the hosts its grants name.
//
// Windows (the runtime's srt-win backend, set up once from the App Library with one admin prompt):
// the sidecar runs as a separate local account that can read none of the owner's files, only
// Adea's copy of Bun, the installed packages and the sidecar preload, and can write only its own
// app's data folder (other apps' are denied per sidecar). A firewall filter leaves that account
// only the proxy. Until the computer is set up, when the account can't start, and for what it can't
// do yet (a project folder, a `config:` or `socket:` grant, `network:direct`), the sidecar runs as
// before, unsandboxed.
//
// Sidecars serve their view's API on a loopback port. Inside the sandbox that port is out of
// Adea's reach (Linux gives the sidecar its own network namespace; macOS refuses the bind), so a
// preload makes the sidecar's one loopback `Bun.serve` listen on a unix socket in its run folder
// instead, and Adea bridges a loopback port of its own to that socket. The preload reports the
// bridge's port as the server's, so the ready line, and every app, stay as they are.
import { randomBytes } from 'node:crypto'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { connect, createServer, type AddressInfo, type Socket } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'

import { isolatedBunArgs } from '../isolated-bun'
import type { AppPermissionGrant } from './manifest'

/**
 * Hosts no sandboxed sidecar reaches through the proxy, whatever it was granted: cloud instance
 * metadata. (`network:*` also never reaches link-local or the other metadata addresses.)
 */
const ALWAYS_DENIED_HOSTS = ['169.254.169.254', 'metadata.google.internal', 'metadata.goog']

/**
 * Folders (under the home folder unless absolute) a sandboxed sidecar can't read: keys, tokens,
 * credential stores, browser profiles, mail and agents' own sign-ins. A `config:` grant opens one.
 */
const SECRET_PATHS = [
  '.ssh',
  '.gnupg',
  '.aws',
  '.azure',
  '.kube',
  '.docker',
  '.android',
  '.config/gcloud',
  '.config/gh',
  '.config/glab-cli',
  '.config/git/credentials',
  '.git-credentials',
  '.netrc',
  '.npmrc',
  '.pypirc',
  '.cargo/credentials.toml',
  '.password-store',
  '.local/share/keyrings',
  '.mozilla',
  '.config/google-chrome',
  '.config/chromium',
  '.config/BraveSoftware',
  '.claude',
  '.claude.json',
  '.codex',
  '.pi',
  '.gemini',
  'Library/Keychains',
  'Library/Cookies',
  'Library/Mail',
  'Library/Messages',
  'Library/Application Support/Google/Chrome',
  'Library/Application Support/Firefox',
  'Library/Application Support/BraveSoftware',
  'Library/Application Support/Claude',
] as const

/** Linux folders that hold other programs' sockets (the agent, Docker, D-Bus, the display). */
const LINUX_SOCKET_DIRS = ['/run', '/var/run', '/tmp', '/dev/shm'] as const

/** What `config:<name>` opens: the folder (or file) and whether the sidecar may write there. */
export const SIDECAR_CONFIG_GRANTS: Readonly<
  Record<string, Readonly<{ paths: readonly string[]; write: boolean }>>
> = {
  aws: { paths: ['.aws'], write: true },
  azure: { paths: ['.azure'], write: true },
  kube: { paths: ['.kube'], write: true },
  docker: { paths: ['.docker'], write: false },
  android: { paths: ['.android'], write: true },
  gh: { paths: ['.config/gh'], write: false },
  'ssh-config': { paths: ['.ssh/config', '.ssh/known_hosts'], write: false },
}

/** What `socket:<name>` opens: the service's sockets, wherever the platform keeps them. */
export const SIDECAR_SOCKET_GRANTS: Readonly<Record<string, readonly string[]>> = {
  docker: [
    '/var/run/docker.sock',
    '/run/docker.sock',
    // Docker without root, one per user.
    '$XDG_RUNTIME_DIR/docker.sock',
    '~/.docker/run/docker.sock',
    '~/.docker/desktop/docker.sock',
    '~/.colima/default/docker.sock',
    '~/.orbstack/run/docker.sock',
  ],
  tailscale: [
    '/var/run/tailscale/tailscaled.sock',
    '/run/tailscale/tailscaled.sock',
    '/var/run/tailscaled.socket',
  ],
}

/** Package caches the toolchains sidecars run (`bun x`, `uvx`, `go run`) write to. */
const CACHE_ENV: Readonly<Record<string, string>> = {
  BUN_INSTALL_CACHE_DIR: 'bun',
  npm_config_cache: 'npm',
  UV_CACHE_DIR: 'uv',
  UV_PYTHON_INSTALL_DIR: 'uv-python',
  UV_TOOL_DIR: 'uv-tools',
  UV_TOOL_BIN_DIR: 'uv-bin',
  PIP_CACHE_DIR: 'pip',
  GOPATH: 'go',
  GOMODCACHE: 'go-mod',
  GOCACHE: 'go-build',
  XDG_CACHE_HOME: 'xdg',
}

const SANDBOX_DIR = '.sandbox'

/** Where a sandboxed sidecar keeps the packages its toolchains download (`CACHE_ENV`). */
export function sidecarCacheDir(appsRoot: string, appId: string): string {
  return join(appsRoot, SANDBOX_DIR, 'cache', appId)
}

type SidecarSandboxPlatform = 'darwin' | 'linux' | 'win32'

/** @public The test-suite sandbox tests import this. */
export type SidecarPolicyInput = Readonly<{
  platform: SidecarSandboxPlatform
  home: string
  grants: readonly AppPermissionGrant[]
  /** Adea's data folder: closed to the sidecar except for the folders below. */
  adeaData: string
  packageDir: string
  dataDir: string
  cacheDir: string
  runDir: string
  /** Files Adea hands every sandboxed sidecar to read (the preload). */
  readFiles: readonly string[]
  projectRoot?: string
  /** The `.git` folder a project folder in a git worktree shares with the main checkout. */
  projectGitDir?: string
  /** The sidecar's environment: where this user's sockets are (XDG_RUNTIME_DIR, DOCKER_HOST). */
  sidecarEnv?: Readonly<Record<string, string>>
}>

/** @public The test-suite sandbox tests import this. */
export type SidecarPolicy = Readonly<{
  allowedDomains: readonly string[]
  deniedDomains: readonly string[]
  denyRead: readonly string[]
  allowRead: readonly string[]
  allowWrite: readonly string[]
  /** macOS: the unix socket paths the sidecar may bind or connect to (Linux allows all). */
  unixSockets: readonly string[]
  env: Readonly<Record<string, string>>
}>

function underHome(home: string, path: string): string {
  if (path.startsWith('~/')) return join(home, path.slice(2))
  return path.startsWith('/') ? path : join(home, path)
}

/**
 * The folders the `config:` grants let the sidecar write, made ready: the sandbox opens only a
 * folder that is there when the sidecar starts (a tool never used before has none yet), and not
 * what a link leads to (a settings folder kept with someone's dotfiles). Returns the linked ones'
 * real folders.
 */
function prepareConfigFolders(home: string, grants: readonly AppPermissionGrant[]): string[] {
  return grants.flatMap((grant) => {
    const config = grant.startsWith('config:')
      ? SIDECAR_CONFIG_GRANTS[grant.slice('config:'.length)]
      : undefined
    if (!config?.write) return []
    return config.paths.flatMap((name) => {
      const path = underHome(home, name)
      try {
        mkdirSync(path, { recursive: true, mode: 0o700 })
        const real = realpathSync(path)
        return real === path ? [] : [real]
      } catch {
        // A dangling link or a read-only home: the sidecar starts without the folder.
        return []
      }
    })
  })
}

/** The sockets one `socket:<name>` grant opens, for this user. */
function grantedSockets(
  name: string,
  home: string,
  env: Readonly<Record<string, string>>
): string[] {
  const paths = (SIDECAR_SOCKET_GRANTS[name] ?? []).flatMap((path) => {
    if (!path.startsWith('$XDG_RUNTIME_DIR/')) return [underHome(home, path)]
    const runtime = env.XDG_RUNTIME_DIR
    return runtime?.startsWith('/') ? [join(runtime, basename(path))] : []
  })
  // The one the owner pointed Docker's own tools at.
  const chosen = name === 'docker' ? env.DOCKER_HOST : undefined
  return chosen?.startsWith('unix:///') ? [...paths, chosen.slice('unix://'.length)] : paths
}

/** An app that runs its sidecar without the OS sandbox: only with the `unsandboxed` grant. */
export function sidecarRunsUnsandboxed(grants: readonly AppPermissionGrant[]): boolean {
  return grants.includes('unsandboxed')
}

/**
 * The sandbox rules for one sidecar, from its app's grants. Pure, so it is tested directly.
 * @public The test-suite sandbox tests import this.
 */
export function sidecarPolicy(input: SidecarPolicyInput): SidecarPolicy {
  const { home, grants } = input
  const configs = grants.flatMap((grant) =>
    grant.startsWith('config:') ? [SIDECAR_CONFIG_GRANTS[grant.slice('config:'.length)]] : []
  )
  const opened = new Set(configs.flatMap((config) => config?.paths ?? []))
  const sockets = grants.flatMap((grant) =>
    grant.startsWith('socket:')
      ? grantedSockets(grant.slice('socket:'.length), home, input.sidecarEnv ?? {})
      : []
  )
  const allowedDomains = grants.flatMap((grant) => {
    // Any host through the proxy: this computer's services too, never cloud metadata (the runtime
    // is patched for "*", patches/@anthropic-ai%2Fsandbox-runtime@0.0.83.patch).
    if (grant === 'network:*' || grant === 'network:direct') return ['*']
    if (grant.startsWith('network:')) return [grant.slice('network:'.length)]
    if (grant.startsWith('loopback:')) {
      const port = grant.slice('loopback:'.length)
      return [`localhost:${port}`, `127.0.0.1:${port}`]
    }
    return []
  })
  const denyRead = [
    ...SECRET_PATHS.filter((path) => !opened.has(path)).map((path) => underHome(home, path)),
    input.adeaData,
    ...(input.platform === 'linux' ? LINUX_SOCKET_DIRS : []),
  ]
  const writable = configs.flatMap((config) =>
    config?.write ? config.paths.map((path) => underHome(home, path)) : []
  )
  const readable = configs.flatMap((config) =>
    config && !config.write ? config.paths.map((path) => underHome(home, path)) : []
  )
  const env: Record<string, string> = {
    TMPDIR: input.runDir,
    TMP: input.runDir,
    TEMP: input.runDir,
    // Tells app kits to run MCP servers inside the sidecar (`serveStdioLaunches`).
    ADEA_SIDECAR_SANDBOX: '1',
    // Every connection goes through the proxy, which decides: the runtime's default sends this
    // computer and private networks direct, where the sandbox has no route.
    NO_PROXY: '',
    no_proxy: '',
    // Bun's node:http and node:https use the proxy only when asked; there is no other way out.
    NODE_USE_ENV_PROXY: '1',
  }
  for (const [name, dir] of Object.entries(CACHE_ENV)) env[name] = join(input.cacheDir, dir)
  return {
    allowedDomains: [...new Set(allowedDomains)],
    deniedDomains: ALWAYS_DENIED_HOSTS,
    denyRead,
    allowRead: [input.packageDir, ...input.readFiles, ...readable, ...sockets],
    allowWrite: [
      input.dataDir,
      input.cacheDir,
      input.runDir,
      ...(grants.includes('project-files')
        ? [input.projectRoot, input.projectGitDir].filter((path) => path !== undefined)
        : []),
      ...writable,
    ],
    unixSockets: [input.runDir, ...sockets],
    env,
  }
}

/**
 * One argument for `sh -c`, quoted so the shell passes it through unchanged.
 * @public The test-suite sandbox tests import this.
 */
export function shellQuote(word: string): string {
  return /^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`
}

/**
 * Runs in the sidecar before its own code (`bun --preload`): its loopback `Bun.serve` listens on
 * `ADEA_SIDECAR_SOCKET` and reports `ADEA_SIDECAR_PORT`, the port Adea bridges to that socket.
 * Both stay in the environment: the sidecar's own children (an MCP server it runs) reach its API
 * through the socket, since the port is Adea's, outside the sandbox.
 *
 * Its WebSockets go through the sandbox's proxy, as fetch and node:http do: Bun's take a proxy only
 * when given one, and there is no other way out (but with `network:direct`, which has no proxy).
 */
const SIDECAR_PRELOAD = `// Written by Adea: see apps/desktop/shell/src/app-packages/sidecar-sandbox.ts.
const socket = process.env.ADEA_SIDECAR_SOCKET
const port = Number(process.env.ADEA_SIDECAR_PORT)
if (socket && Number.isInteger(port) && port > 0) {
  const serve = Bun.serve.bind(Bun)
  const loopback = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])
  let served = false
  Bun.serve = (options) => {
    if (!options || options.unix || !loopback.has(String(options.hostname ?? ''))) return serve(options)
    if (served) throw new Error('a sandboxed sidecar serves one loopback API')
    served = true
    const { hostname, port: _port, ...rest } = options
    const server = serve({ ...rest, unix: socket })
    return new Proxy(server, {
      get(target, key) {
        if (key === 'port') return port
        if (key === 'hostname') return hostname
        if (key === 'url') return new URL('http://' + hostname + ':' + port + '/')
        const value = Reflect.get(target, key)
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
  }
}
const grants = (process.env.ADEA_APP_GRANTS ?? '').split(',')
if (!grants.includes('network:direct')) {
  const Direct = globalThis.WebSocket
  globalThis.WebSocket = class WebSocket extends Direct {
    constructor(url, options) {
      const given = typeof options === 'string' || Array.isArray(options) ? { protocols: options } : options
      const { HTTP_PROXY, HTTPS_PROXY } = process.env
      const proxy = /^(wss|https):/i.test(String(url)) ? HTTPS_PROXY : HTTP_PROXY
      super(url, proxy ? { proxy, ...given } : given)
    }
  }
}
`

/**
 * What a harness runs for a sandboxed sidecar's MCP server: Adea's own relay, never the app's
 * code, carrying the session to `serveStdioLaunches`' socket (the server itself runs in the
 * sandbox). It connects from outside the sandbox, so the socket and the folders above it must be
 * the sidecar's own, not links. `relayStdioLaunch` in @adea-ai/app-sdk/sidecar is the relay for a
 * sidecar that runs without the sandbox.
 * @public The app package tests run this.
 */
export const SIDECAR_LAUNCH_RELAY = `// Written by Adea: see apps/desktop/shell/src/app-packages/sidecar-sandbox.ts.
import { lstatSync, realpathSync } from 'node:fs'
import { connect } from 'node:net'
import { dirname, resolve } from 'node:path'
const path = process.env.ADEA_APP_LAUNCH_SOCKET
if (!path) {
  process.stderr.write('ADEA app: ADEA_APP_LAUNCH_SOCKET is not set\\n')
  process.exit(1)
}
const own = () => {
  if (process.platform === 'win32') return true
  try {
    const folder = dirname(path)
    return realpathSync(folder) === resolve(folder) && lstatSync(path).isSocket()
  } catch {
    return false
  }
}
if (!own()) {
  process.stderr.write("Adea app: the app's sidecar is not running (no socket of its own)\\n")
  process.exit(1)
}
const socket = connect(path)
socket.on('error', (error) => {
  process.stderr.write("ADEA app: the app's sidecar is not running (" + error.message + ')\\n')
  process.exit(1)
})
socket.on('connect', () => {
  process.stdin.pipe(socket)
  socket.pipe(process.stdout)
})
process.stdin.on('end', () => socket.end())
socket.on('close', () => process.exit(0))
`

const LAUNCH_SOCKET_ENV = 'ADEA_APP_LAUNCH_SOCKET'

/**
 * A sandboxed sidecar's ready line as Adea keeps it: its `stdio` MCP server becomes Adea's relay
 * to the launch socket in its run folder, or goes when it has none (a server the harness would
 * run itself would run the app's code outside the sandbox). With `port`, the one Adea bridges to
 * the sidecar, a line that names any other port loses it: the window calls the port it names.
 * @public The test-suite sandbox tests import this.
 */
export function confineReadyInfo(
  info: Readonly<Record<string, unknown>>,
  input: Readonly<{
    runDir: string
    execPath: string
    relay: string
    bunConfig?: string
    port?: number
  }>
): Record<string, unknown> {
  const { stdio, ...rest }: Record<string, unknown> = info
  if (input.port !== undefined && rest.port !== input.port) delete rest.port
  if (stdio === undefined) return rest
  const env =
    stdio && typeof stdio === 'object' && !Array.isArray(stdio)
      ? (stdio as { env?: unknown }).env
      : undefined
  const path =
    env && typeof env === 'object' ? (env as Record<string, unknown>)[LAUNCH_SOCKET_ENV] : undefined
  // The run directory is assigned by the host. Only Windows treats backslashes as separators.
  const windowsPath = /^[a-z]:[\\/]|^\\\\/i.test(input.runDir)
  if (
    typeof path !== 'string' ||
    !(
      path.startsWith(`${input.runDir}/`) ||
      (windowsPath && path.startsWith(`${input.runDir}\\`))
    ) ||
    /[\\/]\.\.([\\/]|$)/.test(path)
  )
    return rest
  return {
    ...rest,
    stdio: {
      command: input.execPath,
      // The harness starts the relay in its project's folder.
      args: ['--no-install', ...isolatedBunArgs(input.bunConfig), input.relay],
      env: { [LAUNCH_SOCKET_ENV]: path },
    },
  }
}

/** A loopback TCP port whose connections Adea passes to a unix socket, both ways. */
type SocketBridge = Readonly<{ port: number; stop(): void }>

/**
 * The path to connect to for the socket a sidecar listens on at `path`, or a throw when that isn't
 * a socket of its own. The sidecar can change its run folder and Adea connects from outside the
 * sandbox, so on Linux the checked socket is held by a hard link in `held`, a folder
 * the sidecar can't write.
 */
function ownSocket(path: string, held: string, linked: boolean): string {
  const own = lstatSync(path)
  if (!own.isSocket()) throw new Error('not a socket')
  if (!linked) return path
  const name = join(held, randomBytes(4).toString('hex'))
  linkSync(path, name)
  if (lstatSync(name).isSocket()) return name
  rmSync(name, { force: true })
  throw new Error('not a socket')
}

/**
 * node:net's pipes hold back a side that writes faster than the other reads, so nothing is lost.
 * @public The test-suite sandbox tests import this.
 */
export function startSocketBridge(
  socketPath: string,
  platform: NodeJS.Platform = process.platform
): SocketBridge {
  const linked = platform === 'linux'
  // Beside the run folder: a hard link needs the same filesystem, and a socket path is short.
  const held = linked ? mkdtempSync(join(dirname(dirname(socketPath)), 'adea-')) : ''
  const open = new Set<Socket>()
  const listener = createServer({ allowHalfOpen: true }, (client) => {
    let path: string
    try {
      path = platform === 'win32' ? socketPath : ownSocket(socketPath, held, linked)
    } catch {
      client.destroy()
      return
    }
    const upstream = connect({ path, allowHalfOpen: true })
    if (linked) {
      const unlink = () => rmSync(path, { force: true })
      upstream.once('connect', unlink)
      upstream.once('close', unlink)
    }
    for (const [side, other] of [
      [client, upstream],
      [upstream, client],
    ] as const) {
      open.add(side)
      side.pipe(other)
      side.on('error', () => other.destroy())
      side.on('close', () => {
        open.delete(side)
        // An ended side closes once the other's last bytes are out; a dropped one takes both.
        if (!side.readableEnded) other.destroy()
      })
    }
  })
  listener.on('error', () => undefined)
  // Bun binds the port in this call; a refused one has no address and fails the start.
  listener.listen(0, '127.0.0.1')
  const address = listener.address() as AddressInfo | null
  if (!address) throw new Error('no loopback port')
  return {
    port: address.port,
    stop() {
      listener.close()
      for (const socket of open) socket.destroy()
      if (linked) rmSync(held, { recursive: true, force: true })
    },
  }
}

const SOCKET_WATCH_MS = 2_000

/** Which socket is at `path`: a service that starts again makes a new one. */
function socketIdentity(path: string): string | undefined {
  try {
    const stat = statSync(path)
    return `${stat.dev}:${stat.ino}:${stat.birthtimeMs}`
  } catch {
    return undefined
  }
}

/**
 * Linux: a sidecar sees a granted socket as it was when it started. This tells, once, when the
 * service behind one of `paths` started since (Docker opened after the app, or restarted).
 */
function watchSockets(paths: readonly string[], started: () => void): () => void {
  const seen = new Map(paths.map((path) => [path, socketIdentity(path)]))
  const timer = setInterval(() => {
    for (const [path, before] of seen) {
      const now = socketIdentity(path)
      seen.set(path, now)
      if (!now || now === before) continue
      clearInterval(timer)
      started()
      return
    }
  }, SOCKET_WATCH_MS)
  timer.unref()
  return () => clearInterval(timer)
}

/** A sidecar ready to spawn inside the sandbox; `release` runs once it has exited. */
type SandboxedSidecar = Readonly<{
  argv: readonly string[]
  env: Record<string, string>
  /** The ready line as Adea keeps it (`confineReadyInfo`). */
  confine(info: Readonly<Record<string, unknown>>): Record<string, unknown>
  release(): void
}>

/**
 * Windows: whether this computer has the sandbox account and firewall filter sidecars run under.
 * `unavailable`: this build carries no srt-win, or it couldn't answer.
 */
export type WindowsSandboxState = 'ready' | 'needs-setup' | 'unavailable'

export type SidecarSandbox = Readonly<{
  /** Null where sidecars run unsandboxed (other platforms). */
  platform: SidecarSandboxPlatform | null
  /** Windows only: reads and sets up this computer's sandbox (one admin prompt). */
  windows?: Readonly<{
    status(): Promise<WindowsSandboxState>
    /** Runs the one-time setup; resolves `needs-setup` when the admin prompt was declined. */
    setUp(): Promise<WindowsSandboxState>
  }>
  wrap(
    input: Readonly<{
      argv: readonly string[]
      env: Readonly<Record<string, string>>
      cwd: string
      appId: string
      grants: readonly AppPermissionGrant[]
      packageDir: string
      dataDir: string
      projectRoot?: string
      projectGitDir?: string
      /** Linux: a granted service started since; only a fresh sidecar can reach it. */
      onServiceStarted?: () => void
    }>
  ): Promise<SandboxedSidecar>
  /** Stops the proxy and its bridges; a later `wrap` starts them again. */
  close(): Promise<void>
}>

/** Why a sidecar couldn't start sandboxed; the view shows it. */
class SidecarSandboxUnavailable extends Error {
  constructor(readonly detail: string) {
    super('sandbox_unavailable')
  }
}

/**
 * Windows: this sidecar runs unsandboxed, as before the sandbox, because the computer isn't set up,
 * the sandbox account can't start, or it can't do what the grants need yet. The host runs it as is.
 */
export class SidecarSandboxSkipped extends Error {
  constructor(readonly detail: string) {
    super('sandbox_skipped')
  }
}

/**
 * Windows: why a sidecar can't run as the sandbox account yet, or undefined when it can.
 * @public The test-suite sandbox tests import this.
 */
export function windowsSandboxSkipReason(
  grants: readonly AppPermissionGrant[],
  projectRoot?: string
): string | undefined {
  // The account writes only roots granted for the whole session, so not a project folder.
  if (projectRoot && grants.includes('project-files')) return 'project-files'
  // Raw connections past the proxy: the firewall filter leaves the account nothing but the proxy.
  if (grants.includes('network:direct')) return 'network:direct'
  // The owner's own folders and service sockets, which the account can't open.
  return grants.find((grant) => grant.startsWith('config:') || grant.startsWith('socket:'))
}

/** Variables the sandbox account keeps its own of: the runtime's proxy settings and its profile. */
const WINDOWS_RUNTIME_ENV = new Set([
  'path',
  'pathext',
  'http_proxy',
  'https_proxy',
  'ftp_proxy',
  'all_proxy',
  'no_proxy',
  'grpc_proxy',
  'rsync_proxy',
  'node_use_env_proxy',
  'node_extra_ca_certs',
  'ssl_cert_file',
  'requests_ca_bundle',
  'curl_ca_bundle',
  // The account's own profile, not the owner's (which it can't read).
  'home',
  'user',
  'logname',
  'userprofile',
  'appdata',
  'localappdata',
  'homedrive',
  'homepath',
  'username',
])

/**
 * srt-win's argv with the sidecar's variables added as `--env` pairs: its command starts with a
 * fresh environment of the sandbox account's, plus only these.
 * @public The test-suite sandbox tests import this.
 */
export function withWindowsEnv(
  argv: readonly string[],
  env: Readonly<Record<string, string>>
): string[] {
  const end = argv.indexOf('--')
  if (end < 0) throw new Error('srt-win argv has no command separator')
  const pairs = Object.entries(env)
    .filter(([name]) => !WINDOWS_RUNTIME_ENV.has(name.toLowerCase()))
    .flatMap(([name, value]) => ['--env', `${name}=${value}`])
  return [...argv.slice(0, end), ...pairs, ...argv.slice(end)]
}

type WindowsSandboxApi = Pick<
  typeof import('@anthropic-ai/sandbox-runtime'),
  'checkWindowsSandboxStatusAsync' | 'installWindowsSandboxAsync' | 'resolveSrtWin'
>

type SandboxRuntime = typeof import('@anthropic-ai/sandbox-runtime').SandboxManager

export type SidecarSandboxOptions = Readonly<{
  /** `<data>/apps`. */
  appsRoot: string
  platform?: NodeJS.Platform
  home?: string
  /** The folder run folders go in; short, so socket paths fit macOS's 104 bytes. */
  tmp?: string
  /** Linux tools; found on PATH when not given. */
  tools?: Readonly<{ bwrap?: string; socat?: string; rg?: string }>
  /** Linux tools not given in `tools`, looked up once when the sandbox first starts. */
  findTools?: () => Readonly<{ bwrap?: string; socat?: string; rg?: string }>
  runtime?: () => Promise<SandboxRuntime>
  /** Windows: srt-win.exe (sandbox-tools.ts `resolveSrtWin`), looked up when first needed. */
  findSrtWin?: () => string | undefined
  windowsApi?: () => Promise<WindowsSandboxApi>
  /** The Bun sidecars run on; this process's by default. Windows runs a copy of it. */
  execPath?: string
}>

/** Copies `from` to `to` when the copy is missing or older; a copy still running stays. */
function refreshCopy(from: string, to: string): void {
  const source = statSync(from)
  const copy = existsSync(to) ? statSync(to) : undefined
  if (copy && copy.size === source.size && copy.mtimeMs >= source.mtimeMs) return
  try {
    rmSync(to, { force: true })
    copyFileSync(from, to)
  } catch (error) {
    // A sidecar still running the old copy holds it open: keep that one until the next start.
    if (!existsSync(to)) throw new SidecarSandboxSkipped(`failed: ${(error as Error).message}`)
  }
}

export function createSidecarSandbox(options: SidecarSandboxOptions): SidecarSandbox {
  const os = options.platform ?? process.platform
  const platform: SidecarSandboxPlatform | null =
    os === 'darwin' || os === 'linux' || os === 'win32' ? os : null
  const home = options.home ?? homedir()
  const sandboxDir = join(options.appsRoot, SANDBOX_DIR)
  // The preload sits in a folder of its own that every sidecar may read: Bun reads the folder a
  // preload is in, and the rest of `.sandbox` holds other apps' caches.
  const runtimeDir = join(sandboxDir, 'runtime')
  const preload = join(runtimeDir, 'sidecar-preload.js')
  const relay = join(sandboxDir, 'launch-relay.js')
  const bunConfig = join(sandboxDir, 'bunfig.toml')
  const dataRoot = join(options.appsRoot, 'data')
  const packagesRoot = join(options.appsRoot, 'packages')
  const execPath = options.execPath ?? process.execPath
  /** Windows: the copy of Bun sidecars run on, in a folder the sandbox account may read. */
  const windowsBun = join(runtimeDir, 'bun.exe')
  /** Windows: the copy of srt-win.exe the runtime starts, which it also starts as the account. */
  const windowsSrtWin = join(runtimeDir, 'srt-win.exe')
  let ready: Promise<SandboxRuntime> | undefined

  let srtWinPath: string | undefined
  const findSrtWin = () => (srtWinPath ??= options.findSrtWin?.())
  const windowsApi = () =>
    options.windowsApi?.() ??
    (import('@anthropic-ai/sandbox-runtime') as Promise<WindowsSandboxApi>)

  async function windowsStatus(): Promise<WindowsSandboxState> {
    const path = findSrtWin()
    if (!path) return 'unavailable'
    try {
      const api = await windowsApi()
      const status = await api.checkWindowsSandboxStatusAsync({
        srtWin: api.resolveSrtWin({ path }),
      })
      // Without elevation the filter list reads as `cannot-read`; only `absent` is known missing.
      return status.user.provisioned && status.user.credPresent && status.wfp.state !== 'absent'
        ? 'ready'
        : 'needs-setup'
    } catch {
      return 'unavailable'
    }
  }

  async function windowsSetUp(): Promise<WindowsSandboxState> {
    const path = findSrtWin()
    if (!path) return 'unavailable'
    const api = await windowsApi()
    // The owner's profile stays closed to the account: sidecars get only what Adea grants.
    const result = await api.installWindowsSandboxAsync({
      srtWin: api.resolveSrtWin({ path }),
      skipProfileGrant: true,
    })
    if (result.cancelled) return 'needs-setup'
    await close()
    const state = await windowsStatus()
    if (state !== 'ready') return state
    // An installed account isn't yet a working one: start it now, so a computer that refuses its
    // sign-in says so here, not with helpers quietly running as before.
    try {
      await started()
      return 'ready'
    } catch {
      return 'unavailable'
    }
  }

  let found: Readonly<{ bwrap?: string; socat?: string; rg?: string }> | undefined
  function tool(name: 'bwrap' | 'socat' | 'rg'): string | undefined {
    if (options.tools?.[name]) return options.tools[name]
    if (options.findTools) return (found ??= options.findTools())[name]
    return Bun.which(name) ?? undefined
  }

  async function start(): Promise<SandboxRuntime> {
    const runtime = await (options.runtime?.() ??
      import('@anthropic-ai/sandbox-runtime').then((module) => module.SandboxManager))
    const linuxTools =
      platform === 'linux'
        ? { bwrap: tool('bwrap'), socat: tool('socat'), rg: tool('rg') }
        : undefined
    if (linuxTools) {
      const missing = Object.entries(linuxTools)
        .filter(([, path]) => !path)
        .map(([name]) => name)
      if (missing.length > 0) throw new SidecarSandboxUnavailable(`missing ${missing.join(', ')}`)
    }
    mkdirSync(runtimeDir, { recursive: true })
    for (const [path, source] of [
      [preload, SIDECAR_PRELOAD],
      [relay, SIDECAR_LAUNCH_RELAY],
      [bunConfig, ''],
    ] as const) {
      rmSync(path, { force: true })
      writeFileSync(path, source)
      chmodSync(path, 0o444)
    }
    if (platform === 'win32') {
      const srtWin = findSrtWin()
      if (!srtWin) throw new SidecarSandboxSkipped('no srt-win')
      const state = await windowsStatus()
      if (state !== 'ready') throw new SidecarSandboxSkipped(state)
      // The account's grants hold for the session: srt-win takes no per-command allows. It starts
      // srt-win.exe itself and Bun as the account, which may read neither where they're installed:
      // under the owner's profile, or hard-linked from a package cache there (a hard link keeps the
      // profile's permissions). Granting a folder rewrites its permissions, which the owner may not
      // hold either (a tool manager's, Program Files), so both run as copies in Adea's own folder.
      mkdirSync(dataRoot, { recursive: true })
      mkdirSync(packagesRoot, { recursive: true })
      refreshCopy(execPath, windowsBun)
      refreshCopy(srtWin, windowsSrtWin)
      // A set-up account that still can't start (its egress fence fails to verify, Windows refuses
      // the sign-in) leaves helpers running as they did before the sandbox, as on a machine
      // without it, rather than stopping every downloaded app.
      try {
        await runtime.initialize({
          network: { allowedDomains: [], deniedDomains: [...ALWAYS_DENIED_HOSTS] },
          filesystem: {
            denyRead: [],
            allowRead: [packagesRoot, runtimeDir],
            allowWrite: [dataRoot],
            denyWrite: [],
          },
          windows: { srtWin: { path: windowsSrtWin } },
        } as Parameters<SandboxRuntime['initialize']>[0])
      } catch (error) {
        throw new SidecarSandboxSkipped(`failed: ${(error as Error).message}`)
      }
      return runtime
    }
    await runtime.initialize({
      network: {
        allowedDomains: [],
        deniedDomains: [...ALWAYS_DENIED_HOSTS],
        ...(platform === 'linux' ? { allowAllUnixSockets: true } : {}),
      },
      filesystem: { denyRead: [], allowWrite: [], denyWrite: [] },
      ...(linuxTools
        ? {
            bwrapPath: linuxTools.bwrap,
            socatPath: linuxTools.socat,
            ripgrep: { command: linuxTools.rg! },
          }
        : {}),
    } as Parameters<SandboxRuntime['initialize']>[0])
    const check = runtime.checkDependencies(linuxTools ? { command: linuxTools.rg! } : undefined)
    if (check.errors.length > 0) throw new SidecarSandboxUnavailable(check.errors.join('; '))
    return runtime
  }

  // Wraps run one at a time. For an open sidecar the runtime's own allow list is lifted for the
  // length of the wrap (it decides whether to confine the network from both lists); a request
  // another sidecar makes meanwhile finds no list and is refused, never let through. On macOS the
  // runtime takes the unix sockets a command may bind or reach from its own configuration only, so
  // this sidecar's (its run folder, granted sockets) are set there for the length of the wrap.
  let queue: Promise<unknown> = Promise.resolve()
  function wrapping<T>(
    open: boolean,
    unixSockets: readonly string[] | undefined,
    run: () => Promise<T>
  ): Promise<T> {
    const turn = queue.then(async () => {
      const runtime = await ready!
      if (!open && !unixSockets) return run()
      const config = runtime.getConfig()!
      const { allowedDomains: _confined, ...network } = config.network
      runtime.updateConfig({
        ...config,
        network: {
          ...(open ? network : config.network),
          ...(unixSockets ? { allowUnixSockets: [...unixSockets] } : {}),
        },
      } as typeof config)
      try {
        return await run()
      } finally {
        runtime.updateConfig({
          ...config,
          network: { ...network, allowedDomains: [], allowUnixSockets: [] },
        } as typeof config)
      }
    })
    queue = turn.catch(() => undefined)
    return turn
  }

  function started(): Promise<SandboxRuntime> {
    ready ??= start().catch((error: unknown) => {
      ready = undefined
      throw error instanceof SidecarSandboxUnavailable || error instanceof SidecarSandboxSkipped
        ? error
        : new SidecarSandboxUnavailable((error as Error).message)
    })
    return ready
  }

  async function wrap(input: Parameters<SidecarSandbox['wrap']>[0]): Promise<SandboxedSidecar> {
    if (!platform) throw new SidecarSandboxUnavailable('unsupported platform')
    if (platform === 'win32') {
      const skip = windowsSandboxSkipReason(input.grants, input.projectRoot)
      if (skip) throw new SidecarSandboxSkipped(skip)
    }
    const runtime = await started()
    if (platform === 'win32') return wrapWindows(runtime, input)
    // The real path: macOS matches sandbox rules on it, and its temporary folder is a symlink.
    const runDir = realpathSync(mkdtempSync(join(options.tmp ?? tmpdir(), 'adea-')))
    const cacheDir = sidecarCacheDir(options.appsRoot, input.appId)
    mkdirSync(cacheDir, { recursive: true })
    const policy = sidecarPolicy({
      platform,
      home,
      grants: input.grants,
      adeaData: dirname(options.appsRoot),
      packageDir: input.packageDir,
      dataDir: input.dataDir,
      cacheDir,
      runDir,
      readFiles: [
        runtimeDir,
        // Linux: the proxy's own sockets, which live in the temporary folder the sidecar can't read.
        ...[runtime.getLinuxHttpSocketPath?.(), runtime.getLinuxSocksSocketPath?.()].filter(
          (path): path is string => typeof path === 'string'
        ),
      ],
      ...(input.projectRoot ? { projectRoot: input.projectRoot } : {}),
      ...(input.projectGitDir ? { projectGitDir: input.projectGitDir } : {}),
      sidecarEnv: input.env,
    })
    mkdirSync(input.dataDir, { recursive: true })
    const linkedConfigs = prepareConfigFolders(home, input.grants)
    const socket = join(runDir, 'api.sock')
    const bridge = startSocketBridge(socket)
    const commandId = randomBytes(16).toString('base64url')
    // `network:direct` (raw TCP database drivers that use no proxy): the sidecar runs without the
    // network namespace and proxy, so it reaches any address itself, cloud metadata included (its
    // files stay confined). `network:*` goes through the proxy like every other grant.
    const open = input.grants.includes('network:direct')
    runtime.registerCommandNetworkLists(commandId, {
      allowedDomains: open ? [] : [...policy.allowedDomains],
    })
    let released = false
    const [, ...sockets] = policy.unixSockets
    const stopWatching =
      platform === 'linux' && input.onServiceStarted
        ? watchSockets(sockets, input.onServiceStarted)
        : undefined
    const release = () => {
      if (released) return
      released = true
      stopWatching?.()
      bridge.stop()
      runtime.unregisterCommandNetworkLists(commandId)
      rmSync(runDir, { recursive: true, force: true })
    }
    try {
      const [runtimeBin, ...rest] = input.argv
      // The runtime sets its own TMPDIR inside the sandbox; these assignments come after it.
      const assignments = Object.entries(policy.env).map(
        ([name, value]) => `${name}=${shellQuote(value)}`
      )
      const command = [
        ...assignments,
        ...[runtimeBin!, '--preload', preload, ...rest].map(shellQuote),
      ].join(' ')
      const wrapped = await wrapping(
        open,
        platform === 'darwin' ? policy.unixSockets : undefined,
        () =>
          runtime.wrapWithSandboxArgv(
            command,
            undefined,
            {
              network: {
                ...(open ? {} : { allowedDomains: [] }),
                deniedDomains: [...policy.deniedDomains],
                ...(platform === 'linux'
                  ? { allowAllUnixSockets: true }
                  : { allowUnixSockets: [...policy.unixSockets] }),
              },
              filesystem: {
                denyRead: [...policy.denyRead],
                allowRead: [...policy.allowRead],
                allowWrite: [...policy.allowWrite, ...linkedConfigs],
                denyWrite: [],
              },
            } as Parameters<SandboxRuntime['wrapWithSandboxArgv']>[2],
            undefined,
            input.cwd,
            { commandId }
          )
      )
      // The wrapped command sets the sandbox's own variables itself. The environment the runtime
      // answers with is all of Adea's, tokens included, so it stays out.
      const env: Record<string, string> = {
        ...input.env,
        ADEA_SIDECAR_SOCKET: socket,
        ADEA_SIDECAR_PORT: String(bridge.port),
      }
      const confine = (info: Readonly<Record<string, unknown>>) =>
        confineReadyInfo(info, {
          runDir,
          execPath: runtimeBin!,
          relay,
          bunConfig,
          // With `network:direct` the sidecar can listen on a port of its own.
          ...(open ? {} : { port: bridge.port }),
        })
      return { argv: wrapped.argv, env, confine, release }
    } catch (error) {
      release()
      throw new SidecarSandboxUnavailable((error as Error).message)
    }
  }

  // Windows: the session grants the account every app's data folder, so each sidecar is denied the
  // others'. Its run and cache folders sit in its own, short enough for a unix socket path. The
  // command srt-win runs is Bun with the preload; the sidecar's variables ride as `--env` pairs.
  async function wrapWindows(
    runtime: SandboxRuntime,
    input: Parameters<SidecarSandbox['wrap']>[0]
  ): Promise<SandboxedSidecar> {
    mkdirSync(input.dataDir, { recursive: true })
    const runDir = mkdtempSync(join(input.dataDir, '.run-'))
    const cacheDir = join(input.dataDir, '.cache')
    mkdirSync(cacheDir, { recursive: true })
    const own = basename(input.dataDir)
    const others = readdirSync(dataRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name !== own)
      .map((entry) => join(dataRoot, entry.name))
    const policy = sidecarPolicy({
      platform: 'win32',
      home,
      grants: input.grants,
      adeaData: dirname(options.appsRoot),
      packageDir: input.packageDir,
      dataDir: input.dataDir,
      cacheDir,
      runDir,
      readFiles: [runtimeDir],
    })
    const socket = join(runDir, 'api.sock')
    const bridge = startSocketBridge(socket)
    const commandId = randomBytes(16).toString('base64url')
    runtime.registerCommandNetworkLists(commandId, { allowedDomains: [...policy.allowedDomains] })
    let released = false
    const release = () => {
      if (released) return
      released = true
      bridge.stop()
      runtime.unregisterCommandNetworkLists(commandId)
      rmSync(runDir, { recursive: true, force: true })
    }
    try {
      const [runtimeBin, ...rest] = input.argv
      const last = rest.pop()
      if (!runtimeBin || last === undefined) throw new Error('sidecar command is empty')
      const wrapped = await runtime.wrapWithSandboxArgv(
        last,
        { exe: windowsBun, args: ['--preload', preload, ...rest] },
        {
          network: { allowedDomains: [], deniedDomains: [...policy.deniedDomains] },
          filesystem: { denyRead: others, allowWrite: [], denyWrite: others },
        } as Parameters<SandboxRuntime['wrapWithSandboxArgv']>[2],
        undefined,
        input.cwd,
        { commandId }
      )
      const argv = withWindowsEnv(wrapped.argv, {
        ...input.env,
        ...policy.env,
        ADEA_SIDECAR_SOCKET: socket,
        ADEA_SIDECAR_PORT: String(bridge.port),
      })
      const env: Record<string, string> = {}
      for (const [name, value] of Object.entries(wrapped.env)) {
        if (typeof value === 'string') env[name] = value
      }
      const confine = (info: Readonly<Record<string, unknown>>) =>
        confineReadyInfo(info, {
          runDir,
          execPath: runtimeBin,
          relay,
          bunConfig,
          port: bridge.port,
        })
      return { argv, env, confine, release }
    } catch (error) {
      release()
      throw new SidecarSandboxUnavailable((error as Error).message)
    }
  }

  async function close(): Promise<void> {
    const current = ready
    ready = undefined
    const runtime = await current?.catch(() => undefined)
    await runtime?.reset()
  }

  return {
    platform,
    ...(platform === 'win32' ? { windows: { status: windowsStatus, setUp: windowsSetUp } } : {}),
    wrap,
    close,
  }
}
