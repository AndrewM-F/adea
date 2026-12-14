// The newest Pi durable runtime this app has launched on its Pi stores (pi-runtime.ts): recorded
// before each host starts, and read before an update installs (update-pi-runtime-guard.ts).
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { writeFileDurably } from '../durable-file'
import { comparePiRuntime, parsePiRuntime } from './pi-runtime'

/** Where the newest runtime launched on this machine's Pi stores is kept (`components/pi-host`). */
export function piStoreRuntimePath(piHostRoot: string): string {
  return join(piHostRoot, 'runtime.json')
}

/** The newest runtime recorded under `piHostRoot`, or undefined when none was. */
export function readPiStoreRuntime(piHostRoot: string): string | undefined {
  try {
    const value = JSON.parse(readFileSync(piStoreRuntimePath(piHostRoot), 'utf8')) as {
      runtime?: unknown
    } | null
    return parsePiRuntime(value?.runtime)
  } catch {
    return undefined
  }
}

/**
 * Records `runtime` before a host that embeds it opens a store under `piHostRoot`, unless a newer
 * one is already recorded: the record only moves forward, like the stores themselves.
 */
export function recordPiStoreRuntime(piHostRoot: string, runtime: string | undefined): void {
  if (!parsePiRuntime(runtime)) return
  const recorded = readPiStoreRuntime(piHostRoot)
  if (recorded && comparePiRuntime(recorded, runtime!) >= 0) return
  try {
    writeFileDurably(
      piStoreRuntimePath(piHostRoot),
      `${JSON.stringify({ version: 1, runtime }, null, 2)}\n`,
      { mode: 0o600, directoryMode: 0o700 }
    )
  } catch {
    // Unrecorded, an update is checked as if these stores were never opened: nothing is held.
  }
}
