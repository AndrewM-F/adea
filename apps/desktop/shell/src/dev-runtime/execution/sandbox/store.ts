// What the Sandbox provider (adea#329) remembers per session, on this host only: the sandbox's
// name, how it was provisioned, the guest's own working directory (asked from the guest, never
// derived from a host path), the panes it started and whether ADEA stopped it. Written before each
// side effect so a crash leaves a record to recover or clean up, never an unknown sandbox.
import { existsSync, mkdirSync, readFileSync, renameSync } from 'node:fs'
import { dirname } from 'node:path'

import {
  isSessionAccess,
  type SessionAccess,
} from '../../../../../../../packages/types/src/execution-mode'
import {
  isSandboxSource,
  type SandboxSource,
} from '../../../../../../../packages/types/src/sandbox-session'
import { writeFileAtomicSync } from '../../../atomic-file'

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
  /** `worktree`: the host worktree made for the session. */
  worktreePath?: string
  /**
   * The guest works on its own clone and its commits are synced to `worktreePath`. Absent on a
   * `worktree` sandbox made before, which mounts the worktree and the repository's git folder.
   */
  worktreeSync?: true
  /** The guest commit the last sync put `worktreePath` on. */
  syncedSha?: string
  /** The commit of the guest's uncommitted files the project has a copy of. */
  unsavedSha?: string
  /** The project's main checkout on this host (the clone source, and where handoff refs go). */
  basePath: string
  /** The ref the session started from, and the branch it works on in the guest. */
  ref?: string
  branch: string
  /** `git rev-parse --show-toplevel` in the guest. */
  guestPath?: string
  /** The guest user's login shell (`bash`), which its panes run: their tabs are named for it. */
  guestShell?: string
  /** The project's Claude Code folder on this host, mounted as the guest's `~/.claude`. */
  claudeHome?: string
  /** The agent kits it was made with (a warm sandbox is claimed only for the same ones). */
  kits?: readonly string[]
  /** A warm sandbox made without this computer's MCP servers or another project's Claude folder. */
  apart?: true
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

/** The session a stored entry is for, whatever else it holds. */
const sessionOf = (entry: unknown): unknown =>
  (entry as { sessionId?: unknown } | null | undefined)?.sessionId

/**
 * Records in one owner-only JSON file, replaced atomically on every change. What this version
 * cannot read is never written over: each record is the only way back to a sandbox and the work in
 * it. An entry it does not know (a newer version's) stays in the file as it is, and a file that is
 * no JSON is kept beside the new one, as `<file>.unreadable`.
 */
export function fileSandboxStore(path: string): SandboxStore {
  let records: Map<string, SandboxRecord> | undefined
  let unknown: unknown[] = []
  function read(): Map<string, SandboxRecord> {
    const text = existsSync(path) ? readFileSync(path, 'utf8') : undefined
    const loaded = new Map<string, SandboxRecord>()
    let entries: unknown[] = []
    if (text !== undefined) {
      try {
        const parsed = JSON.parse(text) as { records?: unknown }
        if (!Array.isArray(parsed.records)) throw new Error('no records')
        entries = parsed.records
      } catch {
        renameSync(path, `${path}.unreadable`)
      }
    }
    for (const entry of entries) {
      const record = decode(entry)
      if (record) loaded.set(record.sessionId, record)
      else unknown.push(entry)
    }
    return loaded
  }
  const load = (): Map<string, SandboxRecord> => (records ??= read())
  /** The records now; none while the file cannot be opened, and a change then fails instead. */
  function peek(): ReadonlyMap<string, SandboxRecord> {
    try {
      return load()
    } catch {
      return new Map()
    }
  }
  function save(): void {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    writeFileAtomicSync(
      path,
      JSON.stringify({ version: 1, records: [...load().values(), ...unknown] })
    )
  }
  return {
    get: (sessionId) => peek().get(sessionId),
    put(record) {
      load().set(record.sessionId, record)
      unknown = unknown.filter((entry) => sessionOf(entry) !== record.sessionId)
      save()
    },
    delete(sessionId) {
      if (load().delete(sessionId)) save()
    },
    list: () => [...peek().values()],
  }
}
