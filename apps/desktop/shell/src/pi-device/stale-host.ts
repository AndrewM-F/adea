// A Pi host the shell started and did not get to stop (a quit that ran no handler, or a crash)
// keeps running and keeps its port. The shell records each host's pid and, on the next start,
// stops the one it recorded, so a leftover never outlives the run that made it.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

export function recordPiHostPid(pidFile: string, pid: number): void {
  try {
    mkdirSync(dirname(pidFile), { recursive: true, mode: 0o700 })
    writeFileSync(pidFile, String(pid), { mode: 0o600 })
  } catch {
    // Failing to record only means a leftover cannot be reaped later.
  }
}

/** Stops the host recorded in `pidFile` when that process is still a Pi host. Never throws. */
export function reapStalePiHost(
  pidFile: string,
  describe: (pid: number) => string = processCommand
): boolean {
  let pid: number
  try {
    pid = Number(readFileSync(pidFile, 'utf8').trim())
  } catch {
    return false
  }
  rmSync(pidFile, { force: true })
  if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) return false
  // The pid may belong to something else by now: only a process that is a Pi host is stopped.
  if (!describe(pid).includes('pi-host')) return false
  try {
    process.kill(pid, 'SIGTERM')
    return true
  } catch {
    return false
  }
}

function processCommand(pid: number): string {
  try {
    const result = Bun.spawnSync(['ps', '-p', String(pid), '-o', 'command='])
    return result.stdout.toString()
  } catch {
    return ''
  }
}
