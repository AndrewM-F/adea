// Live desktop: runs the shell from this checkout with the UI on a Vite dev
// server, so edits anywhere in the checkout show up in the open window.
//
// - UI edits (apps/web, packages/*) hot-reload through Vite, in place.
// - Shell edits (apps/desktop/shell/src) restart the shell process.
//
// With GitButler the checkout is every applied branch merged together,
// uncommitted edits included, so this window is the combined state of all
// of them. It keeps its own data folder and port, so it runs beside an installed Adea.
//
//   bun run desktop:live            # cloud: the local web dev server (localhost:3000)
//   bun run desktop:live --hosted   # cloud: the hosted origin (deliberate opt-in)
//
// On macOS the window is WKWebView (shell/src/desktop-renderer.ts), so there is no CDP endpoint
// and no remote-debugging port. Inspect the UI with right-click > Inspect Element in this
// developer app's window; release builds do not offer it.
//
// This is the runner's host module: its setup (the target record, the preflight, installs, the
// staged shell inputs and the icon), the parse check and the wait for Vite run on Effect, and the
// supervisor keeps the children's callbacks. apps/desktop/scripts/live.ts stays the process entry
// (the shell and the launcher look for that path) and passes in what only it may set.
import { type ChildProcess, spawn, spawnSync } from 'node:child_process'
import {
  type FSWatcher,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  statSync,
  watch,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Effect } from 'effect'

import {
  DEFAULT_CLOUD_ORIGIN,
  DESKTOP_TARGET_FILE,
  desktopBuildTarget,
  serializeDesktopTarget,
} from '../../apps/desktop/scripts/cloud-config.ts'
import {
  DEVELOPER_APP_NAME_VARIABLE,
  DEVELOPER_APP_VARIABLE,
  createShellRestarter,
  followWorkspace,
  DEVELOPER_APP_RESTART_EXIT_CODE,
  developerAppIdentity,
} from '@adea-ai/app-framework/developer-app'
import { installedPackages, watchInstalledPackages } from './installed-packages.ts'
import { iconHeaderBytes, isCurrentLiveIcon, liveIconSlots } from './live-icon.ts'
import {
  type LiveRunResult,
  createLiveWorkspaceLifecycle,
  createGroupDrainer,
  createSourceChanges,
  endProcessTrees,
  restartLiveShell,
  type StartedProcess,
  windowsProcesses,
} from './live-workspace.ts'
import {
  bundlePids,
  changedFileProblems,
  isDurableHerdrProcess,
  runPreflightEffect,
} from './live-preflight.ts'
import {
  createPiHostRestart,
  isPinnedPiHostOverride,
  STAGED_PI_HOST_VARIABLE,
  withoutPiHostOverride,
} from './live-pi-host.ts'
import {
  prefetchPiHostBundle,
  stagePiHostBundle,
  stageShellBuildInputs,
} from '../../apps/desktop/scripts/stage-shell.ts'
import { createRestartPolicy, describeExit } from '../../apps/desktop/scripts/live-restart.ts'
import {
  type HostOperationFailure,
  hostNative,
  hostSync,
  runHostEffect,
  runHostSync,
} from '../tooling/host-effect.ts'

const repositoryRoot = dirname(dirname(dirname(fileURLToPath(import.meta.url))))
const desktopRoot = join(repositoryRoot, 'apps', 'desktop')
const shellRoot = join(desktopRoot, 'shell')
const webRoot = join(repositoryRoot, 'apps', 'web')
/** How long a shell restart waits for a newly pinned Pi host. */
const PI_HOST_DOWNLOAD_TIMEOUT_MS = 90_000

/** What the entry decides: the cloud, the checkout mode, and the shell variables only it sets. */
export type LiveOptions = {
  /** `--hosted`: talk to the hosted origin (a deliberate opt-in). */
  hosted: boolean
  /** Run from the managed main worktree (live-main.ts): follow no GitButler workspace. */
  mainWorktree: boolean
  /** Extra variables for the shell process, set by the entry alone. */
  shellEnvironment?: Readonly<Record<string, string>>
}

/** Run a command to completion; every caller wants { status, output } and none wants a Buffer array. */
export const runSyncEffect = (
  command: string,
  args: readonly string[],
  cwd: string
): Effect.Effect<LiveRunResult, HostOperationFailure> =>
  hostSync(() => spawnSync(command, args, { cwd, encoding: 'utf8', timeout: 300_000 })).pipe(
    Effect.map((result) => ({
      status: result.status,
      output: `${result.stdout ?? ''}${result.stderr ?? ''}`,
    }))
  )

/** Run a command to completion; every caller wants { status, output } and none wants a Buffer array. */
function runSync(command: string, args: readonly string[], cwd: string): LiveRunResult {
  return runHostSync(runSyncEffect(command, args, cwd))
}

/** Ends the runner the way the script always has: a process exit, after the exit handlers. */
const exitProcess = (code: number): Effect.Effect<never> =>
  Effect.sync(() => process.exit(code) as never)

// Older runs wrote a 512px image into the 1024px slot, even with a current timestamp.
function cachedLiveIcon(out: string, pixels: number, sourceTime: number): boolean {
  try {
    const stat = statSync(out, { throwIfNoEntry: false })
    if (!stat?.isFile() || stat.size < iconHeaderBytes) return false
    const fd = openSync(out, 'r')
    try {
      const header = Buffer.alloc(iconHeaderBytes)
      const count = readSync(fd, header, 0, header.length, 0)
      return isCurrentLiveIcon(pixels, sourceTime, stat.mtimeMs, header.subarray(0, count))
    } finally {
      closeSync(fd)
    }
  } catch {
    // A missing or unreadable cache entry can be regenerated.
    return false
  }
}

const stageLiveIconEffect: Effect.Effect<void, HostOperationFailure> = Effect.gen(function* () {
  const iconset = join(shellRoot, 'build', 'live-icon.iconset')
  yield* hostSync(() => mkdirSync(iconset, { recursive: true }))
  const violet = join(shellRoot, 'resources', 'app-icons', 'violet.png')
  const violetTime =
    (yield* hostSync(() => statSync(violet, { throwIfNoEntry: false })))?.mtimeMs ?? Infinity
  if (process.platform !== 'darwin') return
  for (const { name, pixels } of liveIconSlots) {
    const out = join(iconset, name)
    if (yield* hostSync(() => cachedLiveIcon(out, pixels, violetTime))) continue
    yield* hostSync(() =>
      spawnSync('sips', ['-z', String(pixels), String(pixels), violet, '--out', out], {
        stdio: 'ignore',
      })
    )
  }
})

/**
 * The window opens on the shell at once, so wait until Vite answers first (its first start scans
 * the whole UI and can take a minute).
 */
const waitForViteEffect = (vitePort: number, isStopping: () => boolean): Effect.Effect<void> =>
  Effect.gen(function* () {
    const url = `http://127.0.0.1:${vitePort}/@vite/client`
    for (;;) {
      if (isStopping()) return
      const answered = yield* hostNative((signal) => fetch(url, { signal })).pipe(
        Effect.map((response) => response.ok),
        // not listening yet
        Effect.orElseSucceed(() => false)
      )
      if (answered) break
      yield* Effect.sleep(500)
    }
    // Render the page once, so its first (slow) server compile happens before the window opens.
    yield* hostNative(() =>
      fetch(`http://127.0.0.1:${vitePort}/`, { signal: AbortSignal.timeout(120_000) })
    ).pipe(Effect.ignore)
  })

/** How often the runner looks for packages installed under the running dev server. */
const PACKAGE_CHECK_MS = 1_000

/** Whether an update holds its lock (dev-control/pull-lock.ts): a live pid in the lock file. */
function isPullLockActive(lockPath: string): boolean {
  return runHostSync(
    hostSync(() => {
      const pid = Number.parseInt(readFileSync(lockPath, 'utf8').trim(), 10)
      if (!Number.isFinite(pid) || pid <= 0) return false
      process.kill(pid, 0)
      return true
    }).pipe(Effect.orElseSucceed(() => false))
  )
}

/** Runs the developer app: Vite, then the shell, supervised until the window quits. */
export const liveEffect = ({
  hosted,
  mainWorktree,
  shellEnvironment = {},
}: LiveOptions): Effect.Effect<void, HostOperationFailure> =>
  Effect.gen(function* () {
    const vitePort = Number(process.env.ADEA_LIVE_VITE_PORT ?? 5179)
    const viteHeapMb = Number(process.env.ADEA_LIVE_VITE_HEAP_MB ?? 8192)
    const shellPort = Number(process.env.ADEA_LIVE_SHELL_PORT ?? 4799)
    const dataDir =
      process.env.ADEA_LIVE_DATA_DIR ??
      join(process.env.HOME ?? '.', 'Library/Application Support/Adea Live')

    const explicit = hosted
      ? (process.env.ADEA_CLOUD_ORIGIN ?? DEFAULT_CLOUD_ORIGIN)
      : process.env.ADEA_CLOUD_ORIGIN
    const target = desktopBuildTarget({
      explicit,
      release: false,
      allowHosted: hosted ? 'true' : process.env.ADEA_ALLOW_HOSTED_CLOUD,
    })

    // The shell reads its build target from the client root; in live mode that
    // root holds only the target record, and Vite serves everything else.
    const liveRoot = join(webRoot, 'dist-desktop', 'live')
    yield* hostSync(() => {
      mkdirSync(liveRoot, { recursive: true })
      writeFileSync(join(liveRoot, DESKTOP_TARGET_FILE), serializeDesktopTarget(target))
      // The shell bundle copies the built client; an empty one is enough here.
      mkdirSync(join(webRoot, 'dist-desktop', 'client'), { recursive: true })
    })

    // Current first: the checkout *is* the app, so the workspace has to be at the target
    // branch, the previous instance's helpers gone, and dependencies installed before we
    // build. Without the tracking step below, `but pull` cannot fetch and the app silently
    // builds a stale workspace (see live-preflight.ts).
    // The managed main worktree is not a GitButler workspace. `but` resolves to the repository's
    // workspace from anywhere inside it, so following would pull and rebase the other checkout's
    // branches while this app runs main; live-main.ts does the fetching for this mode.
    const preflight = yield* runPreflightEffect({
      run: runSync,
      checkout: repositoryRoot,
      dataDir,
      log: console.log,
      followWorkspaceTarget: !mainWorktree,
      // A plain `bun install` rewrites bun.lock on this platform, which then reads as local
      // changes and blocks the next launch. The worktree installs exactly what is committed.
      installArgs: mainWorktree ? ['install', '--frozen-lockfile'] : ['install'],
    })

    if (preflight.alreadyRunning) {
      // One checkout, one live app: raise the window that is already there rather than starting
      // a second Vite and shell against the same ports, lease and web data.
      // Only a window that exists: opening the bundle before the running instance has started it
      // would start it without its dev server, and that launch hands itself to the launcher,
      // which lands here.
      if (
        (yield* hostSync(() => bundlePids({ run: runSync, checkout: repositoryRoot }))).length > 0
      )
        yield* hostSync(() =>
          spawnSync('open', ['-b', 'dev.adea.desktop.live'], { stdio: 'ignore' })
        )
      yield* Effect.sync(() =>
        console.log('desktop live: already running; nothing else was started')
      )
      // Nothing was started yet, so there is nothing to shut down.
      return yield* exitProcess(0)
    }

    if (!(yield* hostSync(() => existsSync(join(shellRoot, 'node_modules', 'electrobun'))))) {
      yield* Effect.sync(() => console.log('installing shell dependencies…'))
      const install = yield* hostSync(() =>
        spawnSync('bun', ['install'], { cwd: shellRoot, stdio: 'inherit' })
      )
      if (install.status !== 0) return yield* exitProcess(install.status ?? 1)
    }
    yield* hostNative(() => stageShellBuildInputs())
    yield* stageLiveIconEffect
    // The managed app follows main's pin, so a launcher's copy of a pinned host is not an override.
    const dropPiHostOverride =
      process.env.ADEA_DEV_WORKTREE === '1' &&
      (yield* hostSync(() =>
        isPinnedPiHostOverride({
          environment: process.env,
          run: runSync,
          checkout: repositoryRoot,
        })
      ))
    if (dropPiHostOverride)
      yield* Effect.sync(() =>
        console.log(
          'desktop live: ADEA_PI_HOST_BUNDLE names a pinned Octy host; using the one this checkout pins'
        )
      )

    const { lifecycle, startShell } = yield* hostSync(() =>
      startSupervisor({
        hosted,
        mainWorktree,
        shellEnvironment,
        target,
        liveRoot,
        dataDir,
        vitePort,
        viteHeapMb,
        shellPort,
        dropPiHostOverride,
      })
    )

    // A checkout that does not parse cannot build: say which file and stop, rather than letting
    // Vite fail on the first transform or run out of memory retrying it.
    const problems = yield* hostSync(() =>
      changedFileProblems({ run: runSync, checkout: repositoryRoot })
    )
    if (problems.length > 0) {
      yield* Effect.sync(() => {
        console.error('desktop live: the checkout does not parse; nothing was started:')
        for (const problem of problems.slice(0, 10))
          console.error(`  ${problem.file}:${problem.line}: ${problem.message}`)
        if (problems.length > 10) console.error(`  ... and ${problems.length - 10} more`)
        console.error(
          'desktop live: fix these (a merge that kept both sides of a conflict does this)'
        )
      })
      yield* hostNative(() => lifecycle.shutdown(1))
    }

    yield* Effect.sync(() => console.log('desktop live: starting the Vite dev server…'))
    yield* waitForViteEffect(vitePort, lifecycle.isStopping)

    yield* Effect.sync(() => {
      console.log(
        `desktop live: UI on http://127.0.0.1:${vitePort} (hot reload), shell on http://127.0.0.1:${shellPort}, cloud ${target.cloudOrigin}, data ${dataDir}`
      )
      startShell()
      if (!lifecycle.isStopping()) lifecycle.start()
    })
  })

type SupervisorOptions = Required<Omit<LiveOptions, 'shellEnvironment'>> & {
  shellEnvironment: Readonly<Record<string, string>>
  target: ReturnType<typeof desktopBuildTarget>
  liveRoot: string
  dataDir: string
  vitePort: number
  viteHeapMb: number
  shellPort: number
  dropPiHostOverride: boolean
}

/**
 * The children's supervisor: Vite starts at once, the shell when `startShell` is called, and
 * every exit, restart, signal and file change is handled by the callbacks registered here.
 */
function startSupervisor({
  hosted,
  mainWorktree,
  shellEnvironment,
  target,
  liveRoot,
  dataDir,
  vitePort,
  viteHeapMb,
  shellPort,
  dropPiHostOverride,
}: SupervisorOptions) {
  const windows = process.platform === 'win32'
  const groups = new Set<ChildProcess>()
  const startTimes = new WeakMap<ChildProcess, number>()
  /** Windows: ends these children and what they started, but no Herdr Core that holds terminals. */
  const endTrees = (children: readonly ChildProcess[]) => {
    const roots = children.flatMap((child): StartedProcess[] =>
      child.pid ? [{ pid: child.pid, startedAt: startTimes.get(child) ?? 0 }] : []
    )
    endProcessTrees(roots, {
      processes: () => windowsProcesses(runSync, repositoryRoot),
      keep: isDurableHerdrProcess,
    })
  }
  const drainPosixGroup = createGroupDrainer(groups)
  const drainGroup = async (child: ChildProcess): Promise<void> => {
    if (!windows) return drainPosixGroup(child)
    if (!groups.has(child)) return
    endTrees([child])
    groups.delete(child)
  }
  // Each child leads its own process group, so stopping it also stops what it
  // started (Electrobun's launcher and the app it runs).
  function start(
    command: string,
    args: readonly string[],
    options: { cwd?: string; env?: Readonly<Record<string, string | undefined>> }
  ): ChildProcess {
    const startedAt = Date.now()
    const child = spawn(command, args, { stdio: 'inherit', detached: true, ...options })
    startTimes.set(child, startedAt)
    if (child.pid) groups.add(child)
    child.on('error', () => shutdown(1))
    child.on('exit', () => {
      // On Windows every group reads as gone; the drain looks for what the child left.
      if (!child.pid || windows) return
      try {
        process.kill(-child.pid, 0)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ESRCH') groups.delete(child)
      }
    })
    return child
  }

  const lifecycle = createLiveWorkspaceLifecycle({
    // In the main worktree there is nothing to follow: live-main.ts refreshes the checkout before
    // this process starts, and watching the workspace would act on the other checkout.
    followWorkspace: mainWorktree ? () => () => {} : followWorkspace,
    restartExitCode: DEVELOPER_APP_RESTART_EXIT_CODE,
    checkout: repositoryRoot,
    run: runSync,
    stopChildren: async () => {
      shellWatcher?.close()
      if (windows) {
        // One look at the running processes serves all children; what fails here is tried on exit.
        endTrees([...groups])
        groups.clear()
        return
      }
      // A group that will not drain is not an error on its own: the exit reap takes whatever is
      // left, so the log does not cry "shutdown failed" for a shutdown that cleaned up after itself.
      await Promise.all(
        [...groups].map((group) =>
          drainGroup(group).catch(() => {
            // Left to the bundle reap below.
          })
        )
      )
    },
    install: () =>
      runHostEffect(
        hostSync(
          () => spawnSync('bun', ['install'], { cwd: repositoryRoot, stdio: 'inherit' }).status
        )
      ),
    exit: (code) => process.exit(code),
    notify: (branches) => {
      if (process.platform !== 'darwin') return
      const message = JSON.stringify(
        `Unapplied ${branches.join(', ')}: conflicts with main. Rebase and apply again in GitButler.`
      )
      const child = spawn(
        'osascript',
        ['-e', `display notification ${message} with title "Adea (Dev)"`],
        { stdio: 'ignore' }
      )
      child.on('error', () => {})
      child.unref()
    },
  })
  let shellWatcher: FSWatcher | undefined
  const pullLockPath = join(dataDir, 'dev-pull.lock')
  const viteEnv = {
    ...process.env,
    ADEA_DESKTOP_CLOUD_ORIGIN: target.cloudOrigin,
    // Dev SSR compiles the whole workspace graph from source; Node's default ~4 GB heap runs out
    // on the first page render. Steady use sits near 2 GB. The cap is not 12 GB any more: a dev
    // server that grows past 8 GB is leaking, and it is cheaper to restart it (below) than to let
    // it take the Mac's memory for an hour before it dies anyway.
    NODE_OPTIONS: [process.env.NODE_OPTIONS, `--max-old-space-size=${viteHeapMb}`]
      .filter(Boolean)
      .join(' '),
    ADEA_LIVE_VITE_PORT: String(vitePort),
    // While the app updates itself, the dev server leaves the open window alone.
    ADEA_LIVE_PULL_LOCK: pullLockPath,
  }
  // A Vite crash (an out-of-memory abort is exit 134) restarts Vite alone, on the same port. The
  // shell and its window stay up: the page's Vite client polls the server while it is gone and
  // reloads once it answers again.
  const viteRestarts = createRestartPolicy()
  let vite: ChildProcess | undefined
  let packagesChanged: (() => boolean) | undefined
  function startVite(): void {
    if (lifecycle.isStopping()) return
    viteRestarts.started()
    packagesChanged = watchInstalledPackages(() => installedPackages(webRoot))
    const child = start('bun', ['run', 'desktop:live'], { cwd: webRoot, env: viteEnv })
    vite = child
    child.on('exit', (code, signal) => {
      if (lifecycle.isStopping() || child !== vite) return
      const wait = viteRestarts.crashed()
      if (wait === undefined) {
        console.error(
          `desktop live: the Vite dev server exited (${describeExit(code, signal)}), ${viteRestarts.recentCrashes()} times in 10 minutes; stopping`
        )
        shutdown(code || 1)
        return
      }
      console.error(
        `desktop live: the Vite dev server exited (${describeExit(code, signal)}); restarting it in ${Math.round(wait / 1000)}s`
      )
      setTimeout(() => {
        // Its group (bun and the node process under it) must be gone before the port is reused.
        void drainGroup(child)
          .catch(() => undefined)
          .then(startVite)
      }, wait)
    })
  }
  startVite()

  const shellEnv = {
    ...(dropPiHostOverride ? withoutPiHostOverride(process.env) : process.env),
    [STAGED_PI_HOST_VARIABLE]: join(shellRoot, 'build', 'pi-host', 'pi-host.js'),
    // The framework's developer app: its build hook names the bundle "Adea (Dev).app".
    [DEVELOPER_APP_VARIABLE]: '1',
    [DEVELOPER_APP_NAME_VARIABLE]: developerAppIdentity({
      name: 'Adea',
      identifier: 'dev.adea.desktop',
    }).name,
    ADEA_CLIENT_ROOT: liveRoot,
    ADEA_CLIENT_DEV_URL: `http://127.0.0.1:${vitePort}`,
    ADEA_SHELL_PORT: String(shellPort),
    ADEA_DATA_DIR: dataDir,
    ADEA_LIVE_RUNNER_PID: String(process.pid),
    // What only the entry may set (apps/desktop/scripts/live.ts).
    ...shellEnvironment,
    ...(hosted ? { ADEA_ALLOW_HOSTED_CLOUD: 'true', ADEA_CLOUD_ORIGIN: target.cloudOrigin } : {}),
  }

  let shell: ChildProcess | undefined
  let restarting = false
  const restartShell = createPiHostRestart<ChildProcess>({
    prefetch: () => prefetchPiHostBundle({ timeoutMs: PI_HOST_DOWNLOAD_TIMEOUT_MS }),
    stage: () => stagePiHostBundle({ timeoutMs: PI_HOST_DOWNLOAD_TIMEOUT_MS }),
    log: console.error,
    restart: (running, afterDrain) =>
      restartLiveShell(running, {
        drain: async (child) => {
          await drainGroup(child as ChildProcess)
          await afterDrain()
        },
        isStopping: lifecycle.isStopping,
        start: startShell,
        setRestarting: (value) => {
          restarting = value
        },
        fail: () => lifecycle.shutdown(1),
      }),
  })
  // Quitting the window ends the shell with exit 0, which stops the developer app. Any other end
  // (a crash, a kill from outside) starts the shell again, with the same backoff as Vite.
  const shellRestarts = createRestartPolicy()
  function startShell(): void {
    if (lifecycle.isStopping()) return
    shellRestarts.started()
    const child = start('bunx', ['--bun', 'electrobun', 'dev'], { cwd: shellRoot, env: shellEnv })
    shell = child
    child.on('exit', (code, signal) => {
      if (restarting || lifecycle.isStopping() || child !== shell) return
      if (code === 0) {
        console.log('desktop live: the shell exited (exit 0)')
        shutdown(0)
        return
      }
      if (code === DEVELOPER_APP_RESTART_EXIT_CODE) {
        console.log('desktop live: full developer app restart requested by control plane')
        shutdown(DEVELOPER_APP_RESTART_EXIT_CODE)
        return
      }
      if (code === 76) {
        console.log('desktop live: shell restart requested by control plane')
        void restartShell(child)
        return
      }
      const wait = shellRestarts.crashed()
      if (wait === undefined) {
        console.error(
          `desktop live: the shell exited (${describeExit(code, signal)}), ${shellRestarts.recentCrashes()} times in 10 minutes; stopping`
        )
        shutdown(code ?? 1)
        return
      }
      console.error(
        `desktop live: the shell exited (${describeExit(code, signal)}); restarting it in ${Math.round(wait / 1000)}s`
      )
      setTimeout(() => {
        void restartShell(child)
      }, wait)
    })
  }

  const onShellSourceChange = createShellRestarter({
    currentShell: () => shell,
    log: console.log,
    // One restart at a time: resolves once the replacement shell has started.
    restart: restartShell,
  })
  // Shell (main process) edits cannot hot-reload; restart the shell on change unless an update
  // is actively fast-forwarding and installing dependencies (it then asks for the exact restart
  // itself, once install + dep build finish).
  const shellSource = join(shellRoot, 'src')
  const isEdit = createSourceChanges(shellSource)
  shellWatcher = watch(shellSource, { recursive: true }, (_event, filename) => {
    if (filename !== null && !isEdit(filename)) return
    if (isPullLockActive(pullLockPath)) return
    onShellSourceChange(filename)
  })

  function shutdown(code: number): void {
    void lifecycle.shutdown(code)
  }
  // A closed terminal sends SIGHUP: without this handler Node exits at once and leaves the app's
  // helpers holding the lease and the window's web data, which is what stops the next launch.
  process.on('SIGINT', () => shutdown(0))
  process.on('SIGTERM', () => shutdown(0))
  process.on('SIGHUP', () => shutdown(0))
  process.on('SIGQUIT', () => shutdown(0))
  /** Restarts Vite alone; the shell, its window and Herdr stay up. */
  function restartVite(): void {
    const runningVite = vite
    vite = undefined
    if (runningVite) {
      void drainGroup(runningVite)
        .catch(() => undefined)
        .then(() => {
          if (!lifecycle.isStopping()) startVite()
        })
    } else {
      startVite()
    }
  }
  // Control plane can request a Vite-only restart via SIGUSR1.
  process.on('SIGUSR1', () => {
    if (lifecycle.isStopping()) return
    console.log('desktop live: Vite restart requested by control plane')
    restartVite()
  })
  // Vite keeps the plugins and packages it started with. After an install underneath it (git and
  // bun by hand, or an update told not to restart) it would compile new files with old plugins and
  // cover the window with an error. An update that restarts by itself holds its lock until then.
  setInterval(() => {
    if (lifecycle.isStopping() || !vite || isPullLockActive(pullLockPath) || !packagesChanged?.())
      return
    console.log('desktop live: installed packages changed; restarting Vite')
    restartVite()
  }, PACKAGE_CHECK_MS).unref()

  /** Whatever ends the launcher, no child group or developer-app helper outlives it. */
  function reapOnExit(): void {
    if (windows) {
      try {
        endTrees([...groups])
      } catch (error) {
        console.error(`desktop live: ${error instanceof Error ? error.message : String(error)}`)
      }
      return
    }
    for (const child of groups) {
      if (!child.pid) continue
      try {
        process.kill(-child.pid, 'SIGKILL')
      } catch {
        // already gone
      }
    }
    for (const pid of bundlePids({ run: runSync, checkout: repositoryRoot })) {
      try {
        process.kill(pid, 'SIGKILL')
      } catch {
        // already gone
      }
    }
  }
  process.on('exit', reapOnExit)

  return { lifecycle, startShell }
}

/** The `desktop:live` entry: runs the developer app until its window quits. */
export function main(options: LiveOptions): Promise<void> {
  return runHostEffect(liveEffect(options))
}
