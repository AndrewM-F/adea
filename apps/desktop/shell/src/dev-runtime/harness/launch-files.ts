// Files a harness launch reads instead of a long flag value: Claude Code's `--mcp-config` document,
// written per session under the app's data folder, readable by the person only (0600), and removed
// when the session is archived. The servers' env can carry a session's IDs, and inline JSON made a
// typed launch line too long for the terminal (Andrew, Dec 18: OpenPencil's MCP server).
import { randomUUID } from 'node:crypto'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

function sessionLaunchDir(dataDir: string, runtimeSessionId: string): string | undefined {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(runtimeSessionId)) return undefined
  return join(dataDir, 'dev-runtime', 'harness', 'launch', runtimeSessionId)
}

/** A new path among the session's launch files, for a file the launched harness writes. */
export function sessionLaunchFilePath(
  dataDir: string,
  runtimeSessionId: string,
  suffix: string
): string | undefined {
  const dir = sessionLaunchDir(dataDir, runtimeSessionId)
  return dir ? join(dir, `${randomUUID()}${suffix}`) : undefined
}

/** Writes `content` to a new 0600 file of the session's and returns its path. */
export function writeSessionLaunchFile(
  dataDir: string,
  runtimeSessionId: string,
  suffix: string,
  content: string
): string | undefined {
  const dir = sessionLaunchDir(dataDir, runtimeSessionId)
  if (!dir) return undefined
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const path = join(dir, `${randomUUID()}${suffix}`)
  writeFileSync(path, content, { mode: 0o600 })
  return path
}

/** Removes every launch file of the session. */
export function removeSessionLaunchFiles(dataDir: string, runtimeSessionId: string): void {
  const dir = sessionLaunchDir(dataDir, runtimeSessionId)
  if (dir) rmSync(dir, { recursive: true, force: true })
}
