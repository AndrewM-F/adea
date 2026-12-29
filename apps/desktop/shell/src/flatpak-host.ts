// Adea inside its Flatpak: the window runs in the sandbox, the person's tools run on the computer.
//
// The sandbox has its own /usr, PATH, processes and XDG folders. A person's git, agents, shells and
// editors are not in it, so every program Adea starts goes to the computer through
// org.freedesktop.Flatpak (the same way VS Code's and GNOME Builder's Flatpaks do it), and Adea
// reads the environment it would have had outside. Outside a Flatpak everything here does nothing.
//
// Three spellings differ between the two sides:
//
// - the computer's own system folders, which Flatpak shows under /run/host (`/usr/bin/git` there is
//   `/run/host/usr/bin/git` here). Everything else (home, /opt, /mnt, ...) has the same path;
// - Adea's own files, `/app/lib/adea` here and Flatpak's installation folder there;
// - process ids. A child's `pid` is the computer's, as `ps` and terminals report it, although the
//   child here is the `flatpak-spawn` that stands for the program and exits with it. Signal it with
//   `signalHostProcess`, never `process.kill`: here that number may name one of Adea's own processes.
//
// The sandbox is not a boundary against the person's own agents: a terminal opened in Adea can do
// what any terminal can. See the permissions in release-policy/flatpak/recipe.json.
import * as childProcess from 'node:child_process'
import {
  accessSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
} from 'node:fs'
import { randomUUID } from 'node:crypto'
import { dirname, join, resolve } from 'node:path'

type Environment = Record<string, string | undefined>

const HOST_ROOT = '/run/host'
const HOST_SPAWN = '/app/libexec/adea-host-spawn'
const APP_ROOT = '/app/lib/adea'
/** The folders Flatpak replaces with the runtime's own and shows under /run/host. */
const SYSTEM_FOLDER = /^\/(?:usr|bin|sbin|lib|lib32|lib64|etc)(?=\/|$)/
const SHOWN_SYSTEM_FOLDER = /^\/run\/host(?=\/(?:usr|bin|sbin|lib|lib32|lib64|etc)(?:\/|$))/

/**
 * Variables Flatpak sets for the sandbox. Outside it they are wrong (a proxy bus, the runtime's
 * plug-in folders), so Adea and its children see the computer's values, or none.
 */
const SANDBOX_VARIABLES = [
  'ALSA_CONFIG_DIR',
  'ALSA_CONFIG_PATH',
  'AT_SPI_BUS_ADDRESS',
  'DBUS_SESSION_BUS_ADDRESS',
  'DBUS_SYSTEM_BUS_ADDRESS',
  'FLATPAK_ID',
  'FLATPAK_SANDBOX_DIR',
  'GI_TYPELIB_PATH',
  'GST_PLUGIN_SYSTEM_PATH',
  'LD_LIBRARY_PATH',
  'PATH',
  'PULSE_CLIENTCONFIG',
  'PULSE_SERVER',
  'PYTHONUSERBASE',
  'SHELL',
  'XAUTHORITY',
  'XDG_CACHE_HOME',
  'XDG_CONFIG_DIRS',
  'XDG_CONFIG_HOME',
  'XDG_DATA_DIRS',
  'XDG_DATA_HOME',
  'XDG_STATE_HOME',
  '__EGL_EXTERNAL_PLATFORM_CONFIG_DIRS',
  'container',
] as const

/** The screen, which Flatpak may number differently (`:99`) and the computer may not name. */
const DISPLAY_VARIABLES = ['DISPLAY', 'WAYLAND_DISPLAY'] as const

/** Where Flatpak installed the app, as the computer names it (`app-path` in /.flatpak-info). */
export function installedAppPath(info: string): string | undefined {
  return /^app-path=(\/.+)$/m.exec(info)?.[1]
}

/** `value` as the computer names it. Applies to a path, a PATH-style list, and `--flag=path`. */
export function toHostPaths(value: string, appPath: string): string {
  if (!value.includes(HOST_ROOT) && !value.includes(APP_ROOT)) return value
  return value
    .split(/([:=])/)
    .map((part) => {
      if (part === APP_ROOT || part.startsWith(`${APP_ROOT}/`))
        return `${appPath}${part.slice('/app'.length)}`
      return part.replace(SHOWN_SYSTEM_FOLDER, '')
    })
    .join('')
}

/** One path of the computer as this sandbox sees it. */
export function toSandboxPath(path: string): string {
  return SYSTEM_FOLDER.test(path) ? `${HOST_ROOT}${path}` : path
}

/** The environment Adea would have on the computer, from the sandbox's and the computer's own. */
export function outsideEnvironment(sandbox: Environment, host: Environment): Environment {
  const env: Environment = { ...sandbox }
  for (const name of SANDBOX_VARIABLES) {
    // Flatpak keeps a changed XDG folder under HOST_XDG_*; the session's own value may be missing.
    const value = host[name] ?? sandbox[`HOST_${name}`]
    if (value === undefined) delete env[name]
    else env[name] = value
    delete env[`HOST_${name}`]
  }
  for (const name of DISPLAY_VARIABLES) if (host[name]) env[name] = host[name]
  const runtime = sandbox['XDG_RUNTIME_DIR']
  if (!env['DBUS_SESSION_BUS_ADDRESS'] && runtime)
    env['DBUS_SESSION_BUS_ADDRESS'] = `unix:path=${runtime}/bus`
  env['PATH'] = (host['PATH'] || '/usr/local/bin:/usr/bin:/bin')
    .split(':')
    .map(toSandboxPath)
    .join(':')
  env['SHELL'] = host['SHELL'] || '/bin/sh'
  return env
}

/** `env -0` output as an environment. */
export function parseEnvironment(output: string): Environment {
  const env: Environment = {}
  for (const entry of output.split('\0')) {
    const at = entry.indexOf('=')
    if (at > 0) env[entry.slice(0, at)] = entry.slice(at + 1)
  }
  return env
}

/** Follows `path`'s links as the computer does: `/usr/bin/vi -> /etc/alternatives/vi` is its /etc. */
function followLinks(path: string): string {
  let at = toSandboxPath(path)
  for (let hop = 0; hop < 40; hop += 1) {
    let target: string
    try {
      target = readlinkSync(at)
    } catch {
      return at
    }
    at = toSandboxPath(resolve(dirname(at), target))
  }
  return at
}

function present(path: string): boolean {
  try {
    accessSync(followLinks(path), constants.X_OK)
    return true
  } catch {
    return false
  }
}

/** The sandbox path of `program`, looked up on `path` when it is a bare name. */
export function findProgram(
  program: string,
  path: string,
  exists: (path: string) => boolean = present
): string | undefined {
  if (program.includes('/')) {
    const shown = toSandboxPath(program)
    return exists(shown) ? shown : undefined
  }
  for (const folder of path.split(':')) {
    if (!folder.startsWith('/')) continue
    const candidate = join(toSandboxPath(folder), program)
    if (exists(candidate)) return candidate
  }
  return undefined
}

type HostCommand = { argv: string[]; env: Record<string, string> }

/**
 * The command that runs `argv` on the computer, or undefined when the computer has no such program.
 * `attached` ends the program when Adea goes away; a program meant to outlive Adea is not attached.
 */
export function hostCommand(input: {
  argv: readonly string[]
  env: Environment
  cwd: string
  attached: boolean
  appPath: string
  exists?: (path: string) => boolean
}): HostCommand | undefined {
  const [program, ...args] = input.argv
  if (!program) return undefined
  const found = findProgram(program, input.env['PATH'] ?? '/usr/bin:/bin', input.exists)
  if (!found) return undefined
  const convert = (value: string) => toHostPaths(value, input.appPath)
  const env: Record<string, string> = {}
  for (const [name, value] of Object.entries(input.env))
    if (value !== undefined) env[name] = convert(value)
  return {
    argv: [
      HOST_SPAWN,
      convert(input.cwd),
      input.attached ? 'attached' : 'detached',
      convert(found),
      ...args.map(convert),
    ],
    env,
  }
}

/** Set once at boot inside a Flatpak. */
let active: { appPath: string; sandboxEnv: Environment; pids: string } | undefined
let inside = 0
let ownPid: number | undefined

/** Whether Adea runs from its Flatpak. */
export const inFlatpak = (): boolean => active !== undefined

/** `value` for something that runs on the computer (a terminal's argv, folder or variable). */
export const forHost = (value: string): string =>
  active ? toHostPaths(value, active.appPath) : value

/** One of the computer's paths, as this process sees it. */
export const fromHost = (path: string): string => (active ? toSandboxPath(path) : path)

/** The file one of the computer's paths ends at, for this process to open or check. */
export const hostFile = (path: string): string => (active ? followLinks(path) : path)

/**
 * Runs `start` with programs started in the sandbox instead: Adea's own helpers that need the
 * runtime's libraries, and questions about Adea's own children, whose ids only the sandbox knows.
 * Only what `start` starts before it returns counts.
 */
export function insideSandbox<T>(start: () => T): T {
  inside += 1
  try {
    return start()
  } finally {
    inside -= 1
  }
}

type Routed = {
  argv: readonly string[]
  env: Environment
  cwd: string | undefined
  /** Where the program's id on the computer appears, for one that runs there. */
  pidFile?: string
}

/** Says which id it has, then becomes the program. */
const REPORT_PID = 'echo $$ >"$0" && exec "$@"'

function route(
  argv: readonly string[],
  given: Environment | undefined,
  cwd: unknown,
  attached: boolean,
  reportPid: boolean
): Routed {
  const env = given ?? process.env
  const folder = typeof cwd === 'string' ? cwd : undefined
  if (inside > 0) {
    const own: Environment = { ...env }
    for (const name of [...SANDBOX_VARIABLES, ...DISPLAY_VARIABLES]) {
      const value = active!.sandboxEnv[name]
      if (value === undefined) delete own[name]
      else own[name] = value
    }
    return { argv, env: own, cwd: folder }
  }
  const command = hostCommand({
    argv,
    env,
    cwd: folder ?? process.cwd(),
    attached,
    appPath: active!.appPath,
  })
  // Let the caller see its usual "not found" error, never a program of the runtime.
  if (!command) return { argv: [`${HOST_ROOT}/usr/bin/${argv[0] ?? ''}`], env, cwd: folder }
  if (!reportPid) return { ...command, cwd: folder }
  const [helper, directory, kind, ...rest] = command.argv as [string, string, string, ...string[]]
  const pidFile = join(active!.pids, randomUUID())
  return {
    argv: [helper, directory, kind, '/bin/sh', '-c', REPORT_PID, pidFile, ...rest],
    env: command.env,
    cwd: folder,
    pidFile,
  }
}

const PID_WAIT_MS = 2_000
const PID_POLL_MS = 2

/**
 * Makes `child.pid` the program's id on the computer. It is there a few milliseconds after the
 * start, so the first read may wait that long; most children are never asked.
 */
function showHostPid(
  child: { readonly pid?: number | undefined },
  file: string,
  onExit: (listener: () => void) => void
): void {
  if (child.pid === undefined) return
  const state: { pid?: number; ended?: true } = {}
  const read = (): boolean => {
    if (state.pid !== undefined) return true
    try {
      const value = Number(readFileSync(file, 'utf8').trim())
      if (!Number.isSafeInteger(value) || value <= 1) return false
      state.pid = value
      rmSync(file, { force: true })
      return true
    } catch {
      return false
    }
  }
  Object.defineProperty(child, 'pid', {
    configurable: true,
    enumerable: true,
    get: () => {
      const until = Date.now() + PID_WAIT_MS
      while (!read() && !state.ended && Date.now() < until)
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, PID_POLL_MS)
      return state.pid
    },
    // Bun's ChildProcess writes its own id again as the child ends.
    set: () => undefined,
  })
  onExit(() => {
    read()
    state.ended = true
    rmSync(file, { force: true })
  })
}

/** A detached child nobody listens to is meant to outlive Adea (an editor, a relaunch). */
const outlives = (detached: unknown, stdio: unknown): boolean =>
  detached === true &&
  (stdio === 'ignore' || (Array.isArray(stdio) && stdio.every((entry) => entry === 'ignore')))

/** Bun's `node:child_process` starts its children with `Bun.spawn` too, so this covers both. */
function routeBunSpawn(host: Record<string, unknown>): void {
  for (const name of ['spawn', 'spawnSync'] as const) {
    const original = host[name] as (...args: unknown[]) => unknown
    host[name] = (first: unknown, second?: unknown) => {
      const { cmd, ...options } = (
        Array.isArray(first) ? { ...(second as object | undefined), cmd: first } : first
      ) as Record<string, unknown> & { cmd: string[] }
      const stdio = options['stdio'] ?? [
        options['stdin'] ?? 'ignore',
        options['stdout'],
        options['stderr'],
      ]
      const routed = route(
        cmd,
        options['env'] as Environment | undefined,
        options['cwd'],
        !outlives(options['detached'], stdio),
        name === 'spawn'
      )
      const child = original([...routed.argv], { ...options, env: routed.env })
      if (routed.pidFile) {
        const { exited } = child as { exited: Promise<unknown> }
        showHostPid(child as { pid: number }, routed.pidFile, (ended) => {
          void exited.then(ended, ended)
        })
      }
      return child
    }
  }
}

/**
 * Sends a signal to a process on the computer (an id `ps` or a terminal reported). Outside a
 * Flatpak this is `process.kill`, and it throws ESRCH and EPERM the same way.
 */
export function signalHostProcess(pid: number, signal: NodeJS.Signals | 0): void {
  if (!active) {
    process.kill(pid, signal)
    return
  }
  const name = signal === 0 ? '0' : signal.replace(/^SIG/, '')
  const result = childProcess.spawnSync(
    '/bin/sh',
    ['-c', 'kill -s "$1" -- "$2"', 'sh', name, String(pid)],
    {
      stdio: ['ignore', 'ignore', 'pipe'],
      encoding: 'utf8',
      env: { PATH: process.env['PATH'], LC_ALL: 'C' },
    }
  )
  if (result.status === 0) return
  const code = /not permitted/i.test(result.stderr) ? 'EPERM' : 'ESRCH'
  throw Object.assign(new Error(`kill ${code}`), { code, syscall: 'kill' })
}

/** This process's id on the computer, for a record another program or a later Adea reads. */
export function machinePid(): number {
  if (!active) return process.pid
  if (ownPid !== undefined) return ownPid
  // The computer lists this sandbox's processes with their id on both sides.
  // `pid:[4026531836]`, where the brackets mean something else to `find`.
  const namespace = readlinkSync('/proc/self/ns/pid').replace(/[[\]]/g, '?')
  const listed = childProcess.spawnSync('/bin/sh', ['-c', OWN_PID, 'sh', namespace], {
    encoding: 'utf8',
    env: { PATH: process.env['PATH'], LC_ALL: 'C' },
  }).stdout
  const own = new RegExp(`^NSpid:\\s+(\\d+)\\s.*\\b${process.pid}$`, 'm').exec(listed)?.[1]
  if (!own) throw new Error('this computer did not list this process')
  return (ownPid = Number(own))
}
const OWN_PID = `find /proc -mindepth 3 -maxdepth 3 -path '/proc/[0-9]*/ns/pid' -lname "$1" 2>/dev/null |
while read -r link; do grep ^NSpid: "\${link%/ns/pid}/status"; done`

/** How long a temporary file is kept, as systemd keeps /tmp's. */
const TEMPORARY_MS = 10 * 24 * 60 * 60 * 1_000

/**
 * The sandbox's /tmp is not the computer's, so a file made for a program there goes in a folder
 * both see. Nothing empties it at a restart, so old entries go here.
 */
function sharedTemporaryFolder(cache: string): string {
  const folder = join(cache, 'tmp')
  mkdirSync(folder, { recursive: true, mode: 0o700 })
  for (const name of readdirSync(folder)) {
    const path = join(folder, name)
    try {
      if (Date.now() - lstatSync(path).mtimeMs > TEMPORARY_MS)
        rmSync(path, { recursive: true, force: true })
    } catch {
      // Gone already.
    }
  }
  return folder
}

function enterFlatpak(): void {
  if (process.platform !== 'linux' || !existsSync('/.flatpak-info')) return
  const appPath = installedAppPath(readFileSync('/.flatpak-info', 'utf8'))
  if (!appPath || !existsSync(HOST_SPAWN)) return
  const sandboxEnv: Environment = { ...process.env }
  // The computer's session environment, as an app started from its menu gets it.
  const asked = childProcess.spawnSync(
    '/usr/bin/flatpak-spawn',
    ['--host', '--directory=/', 'env', '-0'],
    { encoding: 'utf8', timeout: 10_000 }
  )
  if (asked.status !== 0) {
    console.error('[flatpak] this computer refused to run programs for Adea', asked.stderr)
  }
  const env = outsideEnvironment(sandboxEnv, parseEnvironment(asked.stdout ?? ''))
  const cache = sandboxEnv['XDG_CACHE_HOME']
  if (cache) env['TMPDIR'] = sharedTemporaryFolder(cache)
  for (const name of Object.keys(process.env)) if (!(name in env)) delete process.env[name]
  for (const [name, value] of Object.entries(env))
    if (value !== undefined) process.env[name] = value
  // Ids nobody read before an earlier Adea ended.
  const pids = join(env['TMPDIR'] ?? '/tmp', 'pids')
  rmSync(pids, { recursive: true, force: true })
  mkdirSync(pids, { recursive: true, mode: 0o700 })
  active = { appPath, sandboxEnv, pids }
  routeBunSpawn(Bun as unknown as Record<string, unknown>)
}

enterFlatpak()
