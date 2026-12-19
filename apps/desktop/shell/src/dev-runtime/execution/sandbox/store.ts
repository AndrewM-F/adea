// What the Sandbox provider (adea#329) remembers per session, on this host only: the sandbox's
// name, how it was provisioned, the guest's own working directory (asked from the guest, never
// derived from a host path), the panes it started and whether ADEA stopped it. Written before each
// side effect so a crash leaves a record to recover or clean up, never an unknown sandbox.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

import {
  isSessionAccess,
  type SessionAccess,
} from '../../../../../../../packages/types/src/execution-mode'
import {
  isSandboxSource,
  type SandboxSource,
} from '../../../../../../../packages/types/src/sandbox-session'

/**
 * - `creating`: `sbx create` may have run; nothing is known about the guest yet. A failed create
 *   whose removal could not be proven stays `creating` until the provider's `reconcile` removes it.
 * - `running`: ready, and ADEA expects it to be running.
 * - `stopped`: ADEA stopped it (stop or archive).
 * - `removed`: deleted; the record stays only until the session is forgotten.
 */
type SandboxRecordState = 'creating' | 'running' | 'stopped' | 'removed'

export type SandboxRecord = Readonly<{
  sessionId: string
  projectId: string
  /** The sandbox's `sbx` name (`adea-…`). */
  name: string
  /** How the code got in (`SandboxSource`). */
  source: SandboxSource
  /** `locked_read_only`: a locked review (adea#452), bound at launch. Absent is `write`. */
  access?: SessionAccess
  /** `worktree`: the host worktree made for the session, which the sandbox mounts. */
  worktreePath?: string
  /** The project's main checkout on this host (the clone source, and where handoff refs go). */
  basePath: string
  /** The ref the session started from, and the branch it works on in the guest. */
  ref?: string
  branch: string
  /** `git rev-parse --show-toplevel` in the guest. */
  guestPath?: string
  /** The guest user's login shell (`bash`), which its panes run: their tabs are named for it. */
  guestShell?: string
  /** The shared Claude Code folder on this host the sandbox mounts as the guest's `~/.claude`. */
  claudeHome?: string
  /** The agent kits it was made with (a warm sandbox is claimed only for the same ones). */
  kits?: readonly string[]
  state: SandboxRecordState
  /** Who stopped it: ADEA (stop, archive), or something else (a Docker Sandboxes restart). */
  stoppedBy?: 'adea' | 'outside'
  archived: boolean
  /** The guest commit the session started from; handoff exports everything after it. */
  baseSha?: string
  /** The panes started in the sandbox, each one host terminal's guest shell. */
  panes: readonly string[]
  /** Which host terminal shows which pane. */
  paneTerminals?: Readonly<Record<string, string>>
  /** Host ports published for the session (`sbx port publish`), host → guest. */
  ports: readonly Readonly<{ hostPort: number; guestPort: number }>[]
  generation: number
  updatedAt: string
}>

export type SandboxStore = Readonly<{
  get(sessionId: string): SandboxRecord | undefined
  put(record: SandboxRecord): void
  delete(sessionId: string): void
  list(): readonly SandboxRecord[]
}>

export function memorySandboxStore(): SandboxStore {
  const records = new Map<string, SandboxRecord>()
  return {
    get: (sessionId) => records.get(sessionId),
    put: (record) => void records.set(record.sessionId, record),
    delete: (sessionId) => void records.delete(sessionId),
    list: () => [...records.values()],
  }
}

function decode(value: unknown): SandboxRecord | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const record = value as Record<string, unknown>
  if (
    typeof record.sessionId !== 'string' ||
    typeof record.projectId !== 'string' ||
    typeof record.name !== 'string' ||
    !/^adea-[a-z0-9-]+$/.test(record.name) ||
    !isSandboxSource(record.source) ||
    (record.access !== undefined && !isSessionAccess(record.access)) ||
    (record.worktreePath !== undefined && typeof record.worktreePath !== 'string') ||
    (record.claudeHome !== undefined && typeof record.claudeHome !== 'string') ||
    (record.kits !== undefined &&
      (!Array.isArray(record.kits) || record.kits.some((kit) => typeof kit !== 'string'))) ||
    typeof record.basePath !== 'string' ||
    typeof record.branch !== 'string' ||
    !['creating', 'running', 'stopped', 'removed'].includes(record.state as string) ||
    typeof record.generation !== 'number' ||
    !Array.isArray(record.panes) ||
    !Array.isArray(record.ports)
  )
    return undefined
  return value as SandboxRecord
}

/** Records in one owner-only JSON file, replaced atomically on every change. */
export function fileSandboxStore(path: string): SandboxStore {
  let records: Map<string, SandboxRecord> | undefined
  function load(): Map<string, SandboxRecord> {
    if (records) return records
    records = new Map()
    if (existsSync(path)) {
      try {
        const parsed = JSON.parse(readFileSync(path, 'utf8')) as { records?: unknown[] }
        for (const entry of parsed.records ?? []) {
          const record = decode(entry)
          if (record) records.set(record.sessionId, record)
        }
      } catch {
        // An unreadable file starts empty; sandboxes it named are still listed by `sbx ls`.
      }
    }
    return records
  }
  function save(): void {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    const next = `${path}.tmp`
    writeFileSync(next, JSON.stringify({ version: 1, records: [...load().values()] }), {
      mode: 0o600,
    })
    renameSync(next, path)
  }
  return {
    get: (sessionId) => load().get(sessionId),
    put(record) {
      load().set(record.sessionId, record)
      save()
    },
    delete(sessionId) {
      if (load().delete(sessionId)) save()
    },
    list: () => [...load().values()],
  }
}
