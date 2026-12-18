// The OS sandbox for downloaded apps' sidecars (Community and third-party sources): Seatbelt on
// macOS and bubblewrap on Linux, through Anthropic's sandbox-runtime. A sandboxed sidecar reads
// what the user's account can, except secret, credential and socket folders and the rest of
// Adea's data; it writes only its app's data folder, its own run and cache folders, and the open
// project when it holds `project-files`; and it reaches the network only through a local proxy
// that lets through the hosts its grants name. Windows sidecars run as before until the
// AppContainer helper lands.
//
// Sidecars serve their view's API on a loopback port. Inside the sandbox that port is out of
// Adea's reach (Linux gives the sidecar its own network namespace; macOS refuses the bind), so a
// preload makes the sidecar's one loopback `Bun.serve` listen on a unix socket in its run folder
// instead, and Adea bridges a loopback port of its own to that socket. The preload reports the
// bridge's port as the server's, so the ready line, and every app, stay as they are.
import { randomBytes } from 'node:crypto'
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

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

type SidecarSandboxPlatform = 'darwin' | 'linux'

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
 * sandbox). `relayStdioLaunch` in @adea-ai/app-sdk/sidecar is the same relay.
 */
const SIDECAR_LAUNCH_RELAY = `// Written by Adea: see apps/desktop/shell/src/app-packages/sidecar-sandbox.ts.
import { connect } from 'node:net'
const path = process.env.ADEA_APP_LAUNCH_SOCKET
if (!path) {
  process.stderr.write('Adea app: ADEA_APP_LAUNCH_SOCKET is not set\\n')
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
 * run itself would run the app's code outside the sandbox).
 * @public The test-suite sandbox tests import this.
 */
export function confineReadyInfo(
  info: Readonly<Record<string, unknown>>,
  input: Readonly<{ runDir: string; execPath: string; relay: string }>
): Record<string, unknown> {
  const { stdio, ...rest } = info
  if (stdio === undefined) return rest
  const env =
    stdio && typeof stdio === 'object' && !Array.isArray(stdio)
      ? (stdio as { env?: unknown }).env
      : undefined
  const path =
    env && typeof env === 'object' ? (env as Record<string, unknown>)[LAUNCH_SOCKET_ENV] : undefined
  if (typeof path !== 'string' || !path.startsWith(`${input.runDir}/`) || path.includes('/../'))
    return rest
  return {
    ...rest,
    stdio: {
      command: input.execPath,
      args: ['--no-install', input.relay],
      env: { [LAUNCH_SOCKET_ENV]: path },
    },
  }
}

/** A loopback TCP port whose connections Adea passes to a unix socket, both ways. */
type SocketBridge = Readonly<{ port: number; stop(): void }>

type BridgeSide = { upstream?: import('bun').Socket<undefined>; queued: Uint8Array[] }

function startSocketBridge(socketPath: string): SocketBridge {
  const listener = Bun.listen<BridgeSide>({
    hostname: '127.0.0.1',
    port: 0,
    socket: {
      open(client) {
        client.data = { queued: [] }
        Bun.connect({
          unix: socketPath,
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
        }).catch(() => client.end())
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
  return { port: listener.port, stop: () => listener.stop(true) }
}

/** A sidecar ready to spawn inside the sandbox; `release` runs once it has exited. */
type SandboxedSidecar = Readonly<{
  argv: readonly string[]
  env: Record<string, string>
  /** The ready line as Adea keeps it (`confineReadyInfo`). */
  confine(info: Readonly<Record<string, unknown>>): Record<string, unknown>
  release(): void
}>

export type SidecarSandbox = Readonly<{
  /** Null where sidecars run unsandboxed (Windows until AppContainer lands). */
  platform: SidecarSandboxPlatform | null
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
}>

export function createSidecarSandbox(options: SidecarSandboxOptions): SidecarSandbox {
  const os = options.platform ?? process.platform
  const platform: SidecarSandboxPlatform | null = os === 'darwin' || os === 'linux' ? os : null
  const home = options.home ?? homedir()
  const sandboxDir = join(options.appsRoot, '.sandbox')
  // The preload sits in a folder of its own that every sidecar may read: Bun reads the folder a
  // preload is in, and the rest of `.sandbox` holds other apps' caches.
  const runtimeDir = join(sandboxDir, 'runtime')
  const preload = join(runtimeDir, 'sidecar-preload.js')
  const relay = join(sandboxDir, 'launch-relay.js')
  let ready: Promise<SandboxRuntime> | undefined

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
    mkdirSync(runtimeDir, { recursive: true })
    for (const [path, source] of [
      [preload, SIDECAR_PRELOAD],
      [relay, SIDECAR_LAUNCH_RELAY],
    ] as const) {
      rmSync(path, { force: true })
      writeFileSync(path, source)
      chmodSync(path, 0o444)
    }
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

  async function wrap(input: Parameters<SidecarSandbox['wrap']>[0]): Promise<SandboxedSidecar> {
    if (!platform) throw new SidecarSandboxUnavailable('unsupported platform')
    ready ??= start().catch((error: unknown) => {
      ready = undefined
      throw error instanceof SidecarSandboxUnavailable
        ? error
        : new SidecarSandboxUnavailable((error as Error).message)
    })
    const runtime = await ready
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
        confineReadyInfo(info, { runDir, execPath: runtimeBin!, relay })
      return { argv: wrapped.argv, env, confine, release }
    } catch (error) {
      release()
      throw new SidecarSandboxUnavailable((error as Error).message)
    }
  }

  async function close(): Promise<void> {
    const started = ready
    ready = undefined
    const runtime = await started?.catch(() => undefined)
    await runtime?.reset()
  }

  return { platform, wrap, close }
}
