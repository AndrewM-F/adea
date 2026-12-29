// The shell's quit path for the processes it owns (the Pi host, the Cortana add-on, the Voice
// helpers). A quit by
// signal (logout, Activity Monitor, `kill`) must stop them before the shell goes, and must not
// depend on Bun running 'exit' listeners after `process.exit` from a signal handler: on the M27
// run a SIGTERM to the shell left Cortana serving on its port, unsignalled.
import { insideSandbox, signalHostProcess } from './flatpak-host'
import type { EventEmitter } from 'node:events'
import { dirname, join } from 'node:path'

const SHELL_EXIT_SIGNALS = ['SIGTERM', 'SIGINT', 'SIGHUP'] as const
const SHELL_EXIT_DRAIN_TIMEOUT_MS = 12_000

/** Runs the host drain even if stopping the other supervised process throws synchronously. */
export async function stopDesktopOwnedProcesses(
  stopCortana: () => void,
  stopPiDevice: () => Promise<unknown>,
  stopVoice: () => Promise<unknown> = async () => undefined
): Promise<void> {
  try {
    stopCortana()
  } catch {
    // The host still needs its bounded drain even when add-on termination fails.
  }
  // The voice helpers stop beside the Pi host's drain: a dictation must not outlive the app.
  await Promise.all([stopPiDevice(), stopVoice().catch(() => undefined)])
}

/** The packaged app's native launcher, beside the bundled Bun binary in Contents/MacOS. */
export function appLauncherPath(execPath: string): string {
  return join(dirname(execPath), 'launcher')
}

/** The executable path of `pid` as `ps` reports it, or undefined. */
function processCommand(pid: number): string | undefined {
  try {
    // The launcher runs beside this shell, in the sandbox where there is one.
    const result = insideSandbox(() =>
      Bun.spawnSync(['ps', '-o', 'comm=', '-p', String(pid)], {
        stdout: 'pipe',
        stderr: 'ignore',
      })
    )
    if (result.exitCode !== 0) return undefined
    const command = result.stdout.toString().trim()
    return command || undefined
  } catch {
    return undefined
  }
}

/**
 * Stops the app's own launcher, only when the parent really is this bundle's launcher: it does not
 * exit when the shell does, so it lingered as an orphan with a Dock icon and no window.
 */
export function stopAppLauncher(
  execPath: string,
  parent: number,
  commandOf: (pid: number) => string | undefined = processCommand,
  kill: (pid: number, signal: NodeJS.Signals) => void = (pid, signal) => process.kill(pid, signal)
): void {
  if (parent <= 1 || commandOf(parent) !== appLauncherPath(execPath)) return
  try {
    kill(parent, 'SIGTERM')
  } catch {}
}

const QUIT_GRACE_SECONDS = 12
/** Watches each process given as an argument, and kills what is still there after the grace. */
const KILL_AFTER_QUIT = `for pid; do (
  left=$GRACE
  while kill -0 "$pid"; do
    if [ "$left" -le 0 ]; then kill -9 "$pid"; exit; fi
    left=$((left - 1))
    sleep 1
  done
) & done`

/**
 * A native quit cannot wait for a process that ignores SIGTERM, so a small shell that outlives this
 * one does. A process that ends meanwhile is not looked for again: its pid may be another's by then.
 */
export function killAfterQuit(
  pids: readonly (number | undefined)[],
  graceSeconds = QUIT_GRACE_SECONDS
): void {
  // Windows has no SIGTERM to ignore: a stop there ends the process at once.
  if (process.platform === 'win32') return
  const left = pids.filter((pid): pid is number => {
    if (pid === undefined || pid <= 1) return false
    try {
      signalHostProcess(pid, 0)
      return true
    } catch {
      return false
    }
  })
  if (left.length === 0) return
  try {
    Bun.spawn(['/bin/sh', '-c', KILL_AFTER_QUIT, 'sh', ...left.map(String)], {
      cwd: '/',
      env: { PATH: '/usr/bin:/bin', GRACE: String(graceSeconds) },
      detached: true,
      stdio: ['ignore', 'ignore', 'ignore'],
    }).unref()
  } catch {}
}

export type ShellExitOptions = Readonly<{
  /** Stops owned processes and resolves after their bounded drain. */
  stopOwned: () => void | Promise<unknown>
  /** Bounds signal-handler drain, including all owned processes. */
  drainTimeoutMs?: number
  /** The bundled Bun binary this shell runs as (process.execPath). */
  execPath: string
  parentPid: () => number
  commandOf?: (pid: number) => string | undefined
  kill?: (pid: number, signal: NodeJS.Signals) => void
  exit?: (code: number) => void
  on?: (
    signal: (typeof SHELL_EXIT_SIGNALS)[number] | 'exit',
    listener: () => void | Promise<void>
  ) => void
  /** Ends at once what `stopOwned` would wait for: the last chance on a way out that cannot wait. */
  stopNow?: () => void
  /**
   * Electrobun's events. A quit from the menu, the last window or `Utils.quit` asks `before-quit`
   * and ends the process natively right after it, without 'exit' listeners.
   */
  app?: QuitEvents
}>

type QuitEvent = Readonly<{ response?: Readonly<{ allow?: boolean }> }>
export type QuitEvents = Pick<EventEmitter, 'on' | 'off'>

/** Runs `quitting` once no `before-quit` handler refused: always the last one, it knows them all. */
function onAcceptedQuit(app: QuitEvents, quitting: () => void): void {
  const asked = (event: QuitEvent) => {
    if (event.response?.allow !== false) quitting()
  }
  app.on('before-quit', asked)
  app.on('newListener', (name, added) => {
    if (name !== 'before-quit' || added === asked) return
    queueMicrotask(() => {
      app.off('before-quit', asked)
      app.on('before-quit', asked)
    })
  })
}

/**
 * Wires the quit path. A signal stops the owned processes itself, then the app's own launcher, then
 * exits. The quit and 'exit' listeners cover every other way out: neither can wait, so they start
 * the stop, and are a no-op once the owned processes were stopped.
 */
export function installShellExit(options: ShellExitOptions): () => Promise<void> {
  const on = options.on ?? ((signal, listener) => process.on(signal, listener))
  const commandOf = options.commandOf ?? processCommand
  const kill = options.kill ?? ((pid, signal) => process.kill(pid, signal))
  const exit = options.exit ?? ((code) => process.exit(code))
  let stopPromise: Promise<void> | undefined
  const stopOwned = (): Promise<void> => {
    if (!stopPromise) {
      try {
        stopPromise = Promise.resolve(options.stopOwned()).then(
          () => undefined,
          () => undefined
        )
      } catch {
        stopPromise = Promise.resolve()
      }
    }
    return stopPromise
  }
  const stopAtOnce = () => {
    void stopOwned()
    options.stopNow?.()
  }
  let signalShutdown: Promise<void> | undefined
  // A window-close request may enter the same bounded path as the signals.
  // Never install an additional signal handler.
  const shutdown = (): Promise<void> => {
    if (signalShutdown) return signalShutdown
    signalShutdown = (async () => {
      let timeout: ReturnType<typeof setTimeout> | undefined
      await Promise.race([
        stopOwned(),
        new Promise<void>((resolve) => {
          timeout = setTimeout(resolve, options.drainTimeoutMs ?? SHELL_EXIT_DRAIN_TIMEOUT_MS)
        }),
      ])
      if (timeout !== undefined) clearTimeout(timeout)
      stopAppLauncher(options.execPath, options.parentPid(), commandOf, kill)
      exit(0)
    })()
    return signalShutdown
  }
  for (const signal of SHELL_EXIT_SIGNALS) on(signal, shutdown)
  if (options.app) onAcceptedQuit(options.app, stopAtOnce)
  on('exit', () => {
    // Node's `exit` listeners cannot wait; signal handlers above perform the drain.
    stopAtOnce()
  })
  return shutdown
}
