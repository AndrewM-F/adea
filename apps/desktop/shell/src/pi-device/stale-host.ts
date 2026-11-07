// Legacy Pi host pid records are bookkeeping, not proof of process ownership.
// A recycled pid or another Pi host can have the same command name. Never signal
// a process from this record; startup uses the existing free-loopback-port fallback.
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

export function recordPiHostPid(pidFile: string, pid: number): void {
  try {
    mkdirSync(dirname(pidFile), { recursive: true, mode: 0o700 })
    writeFileSync(pidFile, String(pid), { mode: 0o600 })
  } catch {
    // Bookkeeping failure does not affect the running host.
  }
}

/**
 * Retires a legacy pid-only record without signalling any process.
 * The name and false return preserve the existing startup call contract.
 * Safe automatic reaping needs instance ownership evidence, not a pid or argv match: host.ts
 * stops a previous instance only when it answers /health with the INSTANCE_ID it was given.
 */
export function reapStalePiHost(pidFile: string): boolean {
  try {
    rmSync(pidFile, { force: true })
  } catch {
    // An unreadable or unremovable record must not prevent startup.
  }
  return false
}
