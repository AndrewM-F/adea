// Runs the real desktop shell for a flow test: the shell's own entry (Herdr Core, the Dev Runtime,
// the channel gateway, the loopback server that serves the built desktop client) with only the
// native window and the application menu replaced, and the vault key in memory where no keyring can
// run (apps/desktop/tests/support/electrobun-headless.ts). Nothing here is a stand-in for the runtime.
//
// It needs the built desktop client (apps/web/dist-desktop/client) and the pinned Herdr Core staged
// at apps/desktop/shell/build/herdr-core. prepareHeadlessShell makes whichever is missing, once per
// worker, so the specs run in the e2e lane on a fresh checkout.
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'

import { readCorePin, stageHerdrCore } from '../../../desktop/scripts/herdr-core.ts'
import { dataDirCoreSessionName } from '../../../desktop/shell/src/desktop-profile'
import { harnessFamilySpecs } from '../../../desktop/shell/src/dev-runtime/discovery/families'
import { importLoginShellPath } from '../../../desktop/shell/src/dev-runtime/discovery/login-path'
import { createLocalExecutableDiscoverySource } from '../../../desktop/shell/src/dev-runtime/discovery/source'
import {
  detectGitButler,
  type GitButlerDetection,
} from '../../../desktop/shell/src/gitbutler/detect'

const root = process.cwd()
const clientIndex = resolve(root, 'apps/web/dist-desktop/client/index.html')
const coreBinary = resolve(root, 'apps/desktop/shell/build/herdr-core/herdr-core')

let prepared: Promise<void> | undefined

/** The harness families the shell's discovery finds with this environment, as the shell runs it. */
async function detectHarnesses(env: Record<string, string | undefined>): Promise<string[]> {
  const scan = { ...env }
  const report = await createLocalExecutableDiscoverySource({
    specs: harnessFamilySpecs,
    env: scan,
    ready: () => importLoginShellPath(scan),
  }).discover({ now: new Date().toISOString() })
  return report.connections.map((connection) => connection.family)
}

/**
 * Builds the desktop client and stages the pinned Herdr Core when this checkout has neither, so the
 * real-runtime specs need no setup of their own. A spec's beforeAll awaits it with a long timeout:
 * the client build takes a few minutes on a fresh checkout.
 */
export function prepareHeadlessShell(): Promise<void> {
  prepared ??= (async () => {
    if (!existsSync(clientIndex)) {
      const build = spawnSync('bun', ['run', '--cwd', 'apps/desktop', 'shell:client:build'], {
        cwd: root,
        encoding: 'utf8',
        stdio: ['ignore', 'ignore', 'pipe'],
      })
      if (build.status !== 0)
        throw new Error(`Building the desktop client failed:\n${build.stderr.slice(-4000)}`)
    }
    if (!existsSync(coreBinary))
      await stageHerdrCore({
        pin: readCorePin(resolve(root, 'apps/desktop/shell')),
        directory: dirname(coreBinary),
      })
  })()
  return prepared
}

/** Why the real runtime cannot start here, or undefined when it can. */
export function headlessShellUnavailable(): string | undefined {
  if (process.platform === 'win32') return 'the headless shell is Linux and macOS only'
  if (!existsSync(clientIndex))
    return 'the desktop client is not built (bun run --cwd apps/desktop shell:client:build)'
  if (!existsSync(coreBinary))
    return 'Herdr Core is not staged at apps/desktop/shell/build/herdr-core'
  return undefined
}

export type HeadlessShell = {
  origin: string
  /** A git repository with one commit, outside the shell's data. */
  repository: string
  /** Isolated synthetic storage owned and removed by this fixture. */
  dataDir: string
  /** The Worktrees switch this shell runs with (Settings › Source control). */
  worktrees: HeadlessWorktrees
  /**
   * The GitButler the shell finds, read the way the shell reads it. It decides what the first
   * repository offers, and with Auto whether worktrees are on.
   */
  gitButler: GitButlerDetection
  /**
   * The harnesses the shell finds, read the way the shell reads them (its PATH with the login
   * shell's added). With none, the first session still runs a basic shell.
   */
  harnesses: readonly string[]
  stop(): Promise<void>
}

/**
 * The Worktrees switch the shell starts with. The app's own default is Auto, which turns worktrees
 * off when a GitButler the app can drive is installed, so a spec that leaves it to Auto runs a
 * different flow on a computer with GitButler. Each run sets it, as a person's saved choice.
 */
export type HeadlessWorktrees = 'on' | 'off' | 'auto'

function withoutBus(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const { DBUS_SESSION_BUS_ADDRESS: _bus, ...rest } = env
  return rest
}

function which(program: string): boolean {
  return spawnSync('sh', ['-c', `command -v ${program}`], { stdio: 'ignore' }).status === 0
}

/** A private runtime directory for the session bus and the keyring's sockets (owner-only, short). */
function runtimeDir(base: string): string {
  const directory = join(base, 'run')
  mkdirSync(directory, { mode: 0o700, recursive: true })
  return directory
}

async function until(probe: () => Promise<boolean>, what: string, ms: number): Promise<void> {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (await probe()) return
    await new Promise((resolveWait) => setTimeout(resolveWait, 250))
  }
  throw new Error(`timed out waiting for ${what}`)
}

function run(command: string, args: string[], cwd: string): Promise<void> {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(command, args, { cwd, stdio: 'ignore' })
    child.on('error', rejectRun)
    child.on('exit', (code) =>
      code === 0
        ? resolveRun()
        : rejectRun(new Error(`${command} ${args.join(' ')} exited ${code}`))
    )
  })
}

/**
 * How the Linux keyring is set up for the shell. `unlocked` is the usual boot; the others leave out
 * one piece so the shell cannot reach a keyring, as on a computer that lacks it: `locked` (the
 * keyring program runs but nobody unlocked it), `no_service` (a desktop session with no keyring
 * program), `no_bus` (no desktop session at all).
 */
export type HeadlessKeyring = 'unlocked' | 'locked' | 'no_service' | 'no_bus'

// A session bus that has no service files, so nothing can answer for the keyring.
const EMPTY_BUS = `<busconfig><type>session</type><listen>unix:tmpdir=/tmp</listen><auth>EXTERNAL</auth><policy context="default"><allow send_destination="*" eavesdrop="true"/><allow eavesdrop="true"/><allow own="*"/></policy></busconfig>`

/** Whether a real keyring (and so the keyring variants) can run here. */
export function headlessKeyringAvailable(): boolean {
  return (
    process.platform === 'linux' &&
    Boolean(which('dbus-run-session')) &&
    Boolean(which('gnome-keyring-daemon'))
  )
}

export async function startHeadlessShell(
  port: number,
  options: {
    keyring?: HeadlessKeyring
    worktrees?: HeadlessWorktrees
    /**
     * Puts a GitButler `but` that reports this version first on the shell's PATH, as on a computer
     * with that GitButler installed. It answers only `--version`.
     */
    gitButlerVersion?: string
    /** Refuses each `fetch` the shell makes to anything but itself, and lists them in this file. */
    fetchLog?: string
  } = {}
): Promise<HeadlessShell> {
  const keyring = options.keyring ?? 'unlocked'
  const worktrees = options.worktrees ?? 'on'
  // Short paths: Core's unix sockets have a small length limit.
  const base = mkdtempSync(join(tmpdir(), 'adea-hs-'))
  const dataDir = join(base, 'data')
  const home = join(base, 'home')
  const repository = join(base, 'repo')
  mkdirSync(dataDir)
  mkdirSync(home)
  mkdirSync(repository)
  // The saved Worktrees choice, where Settings › Source control writes it. Auto saves nothing.
  if (worktrees !== 'auto') {
    mkdirSync(join(dataDir, 'desktop-state'))
    writeFileSync(join(dataDir, 'desktop-state', 'preferences.json'), JSON.stringify({ worktrees }))
  }
  const bin = join(base, 'bin')
  if (options.gitButlerVersion) {
    mkdirSync(bin)
    writeFileSync(
      join(bin, 'but'),
      `#!/bin/sh\n[ "$1" = --version ] && echo "but ${options.gitButlerVersion}" && exit 0\nexit 2\n`,
      { mode: 0o755 }
    )
  }
  const shellPath = process.env.SHELL || '/bin/bash'
  const path = options.gitButlerVersion
    ? `${bin}${delimiter}${process.env.PATH ?? ''}`
    : process.env.PATH
  await run('git', ['init', '-q', '-b', 'main'], repository)
  writeFileSync(join(repository, 'README.md'), '# Demo\n')
  await run('git', ['add', '.'], repository)
  await run(
    'git',
    ['-c', 'user.name=e2e', '-c', 'user.email=e2e@example.com', 'commit', '-q', '-m', 'init'],
    repository
  )

  // Where a Secret Service can run (gnome-keyring under a private session bus, its data under this
  // run's HOME), the shell boots through the shipped Linux vault store. Without one the vault key
  // stays in memory, as the macOS-only Keychain does not exist here either.
  const realKeyring =
    (process.env.ADEA_HEADLESS_KEYRING !== 'memory' || keyring !== 'unlocked') &&
    headlessKeyringAvailable()
  const shellArgs = ['--preload', '../tests/support/electrobun-headless.ts', 'src/bun/index.ts']
  const unlock =
    keyring === 'unlocked'
      ? 'eval "$(printf adea-e2e | gnome-keyring-daemon --unlock --components=secrets 2>/dev/null)"; '
      : ''
  const busConfig = join(base, 'empty-bus.conf')
  if (keyring === 'no_service') writeFileSync(busConfig, EMPTY_BUS)
  const inBash = ['--', 'bash', '-c', `${unlock}exec "$@"`, 'shell', 'bun', ...shellArgs]
  const [command, args] = !realKeyring
    ? ['bun', shellArgs]
    : keyring === 'no_bus'
      ? ['bun', shellArgs]
      : keyring === 'no_service'
        ? ['dbus-run-session', [`--config-file=${busConfig}`, ...inBash]]
        : ['dbus-run-session', inBash]
  // Core keeps its socket in the runtime directory, so stopping it needs the same one.
  const runtimeEnv = realKeyring
    ? { XDG_DATA_HOME: join(home, 'data'), XDG_RUNTIME_DIR: runtimeDir(base) }
    : {}
  const child: ChildProcess = spawn(command, args, {
    cwd: resolve(root, 'apps/desktop/shell'),
    env: {
      ...(keyring === 'no_bus' ? withoutBus(process.env) : process.env),
      ...(path === undefined ? {} : { PATH: path }),
      ADEA_DATA_DIR: dataDir,
      ADEA_SHELL_PORT: String(port),
      HOME: home,
      ...(realKeyring ? { ADEA_HEADLESS_REAL_KEYRING: '1' } : {}),
      ...runtimeEnv,
      ...(options.fetchLog ? { ADEA_HEADLESS_FETCH_LOG: options.fetchLog } : {}),
      SHELL: shellPath,
      // What the native folder panel answers: the folder that holds the repository.
      ADEA_HEADLESS_FOLDER_PICK: base,
    },
    stdio: 'ignore',
    detached: true,
  })
  const origin = `http://127.0.0.1:${port}`
  // The shell's process group: the shell, its Dev Runtime and the browser host it starts.
  const group = (signal: NodeJS.Signals | 0) => {
    try {
      if (child.pid) process.kill(-child.pid, signal)
      return true
    } catch {
      return false // already gone
    }
  }
  const stop = async () => {
    // The browser host closes its profile as it exits, so the shell's data can only be removed
    // once the whole group has gone. Give it the time a person's quit gives it, then end it.
    if (group('SIGTERM')) {
      await until(async () => !group(0), 'the shell to exit', 15_000).catch(() => {
        group('SIGKILL')
      })
    }
    // Core outlives the shell by design; stop the one this run started, which lives under this HOME.
    spawnSync(coreBinary, ['server', 'stop'], {
      // The shell runs on its own data directory, so its core is that directory's session.
      env: {
        ...process.env,
        ...runtimeEnv,
        HOME: home,
        HC_SESSION: dataDirCoreSessionName(dataDir),
      },
      stdio: 'ignore',
      timeout: 10_000,
    })
    rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
  try {
    await until(
      async () => (await fetch(origin).catch(() => undefined))?.ok === true,
      'the shell to serve the client',
      60_000
    )
  } catch (error) {
    await stop()
    throw error
  }
  const gitButler = await detectGitButler({ env: { PATH: path }, home })
  const harnesses = await detectHarnesses({ PATH: path, HOME: home, SHELL: shellPath })
  return { origin, repository, dataDir, worktrees, gitButler, harnesses, stop }
}
