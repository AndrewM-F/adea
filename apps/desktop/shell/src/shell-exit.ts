// The shell's quit path for the processes it owns (the Pi host, the Cortana add-on, the Voice
// helpers). A quit by
// signal (logout, Activity Monitor, `kill`) must stop them before the shell goes, and must not
// depend on Bun running 'exit' listeners after `process.exit` from a signal handler: on the M27
// run a SIGTERM to the shell left Cortana serving on its port, unsignalled.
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
export function processCommand(pid: number): string | undefined {
  try {
    const result = Bun.spawnSync(['ps', '-o', 'comm=', '-p', String(pid)], {
      stdout: 'pipe',
      stderr: 'ignore',
    })
    if (result.exitCode !== 0) return undefined
    const command = result.stdout.toString().trim()
    return command || undefined
  } catch {
    return undefined
  }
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
}>

/**
 * Wires the quit path. A signal stops the owned processes itself, then the app's own launcher
 * (only when the parent really is this bundle's launcher: it does not exit when the shell does, so
 * it lingered as an orphan), then exits. The 'exit' listener covers every other way out and is a
 * no-op once the owned processes were stopped.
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
  let signalShutdown: Promise<void> | undefined
  // Native quit requests may enter the same bounded path after cancelling the
  // platform's immediate exit. Never install an additional signal handler.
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
      const parent = options.parentPid()
      if (parent > 1 && commandOf(parent) === appLauncherPath(options.execPath))
        try {
          kill(parent, 'SIGTERM')
        } catch {}
      exit(0)
    })()
    return signalShutdown
  }
  for (const signal of SHELL_EXIT_SIGNALS) on(signal, shutdown)
  on('exit', () => {
    // Node's `exit` listeners cannot wait; signal handlers above perform the drain.
    void stopOwned()
  })
  return shutdown
}
