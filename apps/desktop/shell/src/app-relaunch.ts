// Quit and reopen ADEA. macOS applies a new Screen Recording grant to an app only when it starts
// again, so the permissions page offers "Relaunch" instead of leaving the row at "Denied". A
// detached `/bin/sh` (its own session, so the app's exit does not take it down) waits for this
// process to exit and then opens the same bundle. The pid and bundle path are positional
// arguments of a fixed script: nothing is interpolated into it.
import { spawn as spawnProcess } from 'node:child_process'

import { appBundleFromExecutable } from './login-item'

const RELAUNCH_SCRIPT =
  'while /bin/kill -0 "$1" 2>/dev/null; do /bin/sleep 0.2; done; exec /usr/bin/open -n "$2"'

export function relaunchArgv(pid: number, bundle: string): readonly string[] {
  return ['/bin/sh', '-c', RELAUNCH_SCRIPT, 'adea-relaunch', String(pid), bundle]
}

type Spawn = (argv: readonly string[]) => void

const detachedSpawn: Spawn = (argv) => {
  const [command, ...args] = argv
  if (!command) throw new Error('relaunch_unavailable')
  const child = spawnProcess(command, args, { detached: true, stdio: 'ignore' })
  child.unref()
}

/**
 * The relaunch action, or undefined where it cannot work (not macOS, or a shell run from source
 * that has no app bundle to reopen).
 */
export function createAppRelaunch(input: {
  quit: () => void
  platform?: NodeJS.Platform
  execPath?: string
  pid?: number
  spawn?: Spawn
}): (() => void) | undefined {
  if ((input.platform ?? process.platform) !== 'darwin') return undefined
  const bundle = appBundleFromExecutable(input.execPath ?? process.execPath)
  if (!bundle) return undefined
  const spawn = input.spawn ?? detachedSpawn
  const pid = input.pid ?? process.pid
  return () => {
    spawn(relaunchArgv(pid, bundle))
    input.quit()
  }
}
