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
    '~/.docker/run/docker.sock',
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
      ? (SIDECAR_SOCKET_GRANTS[grant.slice('socket:'.length)] ?? []).map((path) =>
          underHome(home, path)
        )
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
      ...(input.projectRoot && grants.includes('project-files') ? [input.projectRoot] : []),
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
  process.stderr.write('Adea app: ADEA_APP_LAUNCH_SOCKET is not set\\n')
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
  process.stderr.write("Adea app: the app's sidecar is not running (" + error.message + ')\\n')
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

type BridgeSide = { upstream?: import('bun').Socket<undefined>; queued: Uint8Array[] }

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

/** @public The test-suite sandbox tests import this. */
export function startSocketBridge(
  socketPath: string,
  platform: NodeJS.Platform = process.platform
): SocketBridge {
  const linked = platform === 'linux'
  // Beside the run folder: a hard link needs the same filesystem, and a socket path is short.
  const held = linked ? mkdtempSync(join(dirname(dirname(socketPath)), 'adea-')) : ''
  const listener = Bun.listen<BridgeSide>({
    hostname: '127.0.0.1',
    port: 0,
    socket: {
      open(client) {
        client.data = { queued: [] }
        let unix: string
        try {
          unix = platform === 'win32' ? socketPath : ownSocket(socketPath, held, linked)
        } catch {
          client.end()
          return
        }
        Bun.connect({
          unix,
          socket: {
            open(upstream) {
              client.data.upstream = upstream
              for (const chunk of client.data.queued) upstream.write(chunk)
              client.data.queued = []
            },
            data(_upstream, chunk) {
              client.write(chunk)
            },
            close() {
              client.end()
            },
            error() {
              client.end()
            },
          },
        })
          .catch(() => client.end())
          .finally(() => {
            if (linked) rmSync(unix, { force: true })
          })
      },
      data(client, chunk) {
        if (client.data.upstream) client.data.upstream.write(chunk)
        else client.data.queued.push(new Uint8Array(chunk))
      },
      close(client) {
        client.data.upstream?.end()
      },
      error(client) {
        client.data.upstream?.end()
      },
    },
  })
  return {
    port: listener.port,
    stop: () => {
      listener.stop(true)
      if (linked) rmSync(held, { recursive: true, force: true })
    },
  }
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
  const sandboxDir = join(options.appsRoot, '.sandbox')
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
    const cacheDir = join(sandboxDir, 'cache', input.appId)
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
    })
    mkdirSync(input.dataDir, { recursive: true })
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
    const release = () => {
      if (released) return
      released = true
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
                allowWrite: [...policy.allowWrite],
                denyWrite: [],
              },
            } as Parameters<SandboxRuntime['wrapWithSandboxArgv']>[2],
            undefined,
            input.cwd,
            { commandId }
          )
      )
      const env: Record<string, string> = { ...input.env }
      for (const [name, value] of Object.entries(wrapped.env)) {
        if (typeof value === 'string') env[name] = value
      }
      env.ADEA_SIDECAR_SOCKET = socket
      env.ADEA_SIDECAR_PORT = String(bridge.port)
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
