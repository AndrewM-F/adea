// The shell's quit path for the processes it owns (the Pi host, the Cortana add-on). A quit by
// signal (logout, Activity Monitor, `kill`) must stop them before the shell goes, and must not
// depend on Bun running 'exit' listeners after `process.exit` from a signal handler: on the M27
// run a SIGTERM to the shell left Cortana serving on its port, unsignalled.
import { dirname, join } from 'node:path'

export const SHELL_EXIT_SIGNALS = ['SIGTERM', 'SIGINT', 'SIGHUP'] as const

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
  /** Stops every owned process; synchronous, signals only, never waits. */
  stopOwned: () => void
  /** The bundled Bun binary this shell runs as (process.execPath). */
  execPath: string
  parentPid: () => number
  commandOf?: (pid: number) => string | undefined
  kill?: (pid: number, signal: NodeJS.Signals) => void
  exit?: (code: number) => void
  on?: (signal: (typeof SHELL_EXIT_SIGNALS)[number] | 'exit', listener: () => void) => void
}>

/**
 * Wires the quit path. A signal stops the owned processes itself, then the app's own launcher
 * (only when the parent really is this bundle's launcher: it does not exit when the shell does, so
 * it lingered as an orphan), then exits. The 'exit' listener covers every other way out and is a
 * no-op once the owned processes were stopped.
 */
export function installShellExit(options: ShellExitOptions): void {
  const on = options.on ?? ((signal, listener) => process.on(signal, listener))
  const commandOf = options.commandOf ?? processCommand
  const kill = options.kill ?? ((pid, signal) => process.kill(pid, signal))
  const exit = options.exit ?? ((code) => process.exit(code))
  let stopped = false
  const stopOwned = () => {
    if (stopped) return
    stopped = true
    try {
      options.stopOwned()
    } catch {}
  }
  for (const signal of SHELL_EXIT_SIGNALS)
    on(signal, () => {
      stopOwned()
      const parent = options.parentPid()
      if (parent > 1 && commandOf(parent) === appLauncherPath(options.execPath))
        try {
          kill(parent, 'SIGTERM')
        } catch {}
      exit(0)
    })
  on('exit', stopOwned)
}
