// The upstream `skills` lock files, read-only. A project lock (`<project>/skills-lock.json`,
// version 1 or 2) records `computedHash`, the folder hash `skillDigest` reproduces. The global lock
// (`$XDG_STATE_HOME/skills/.skill-lock.json`, else `~/.agents/.skill-lock.json`, version 3+)
// records `skillFolderHash`: a git tree id for GitHub sources, the folder hash for local ones.
// A lock that cannot be read as that schema is reported as malformed and ignored; it is never
// rewritten or migrated here.
import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { join } from 'node:path'

import {
  SKILL_SOURCE_TYPES,
  type SkillSourceType,
} from '../../../../../../packages/types/src/dev-runtime'

export type SkillLockEntry = Readonly<{
  name: string
  source: string
  sourceType: SkillSourceType
  ref?: string
  commit?: string
  skillPath?: string
  /** sha256 folder hash, or a 40-character git tree id. */
  digest?: string
  digestKind?: 'folder' | 'git-tree'
}>

export type SkillLock = Readonly<{ path: string; entries: ReadonlyMap<string, SkillLockEntry> }>

export type SkillLockRead =
  | Readonly<{ kind: 'absent' }>
  | Readonly<{ kind: 'malformed'; path: string }>
  | Readonly<{ kind: 'lock'; lock: SkillLock }>

const LOCK_BYTES_MAX = 4 * 1024 * 1024
const SHA256 = /^[0-9a-f]{64}$/
const GIT_TREE = /^[0-9a-f]{40}$/

const text = (value: unknown, max: number): string | undefined =>
  typeof value === 'string' && value.length > 0 && value.length <= max ? value : undefined

/** Parses lock JSON already read; `undefined` when it is not a lock this reader understands. */
function parseSkillLock(
  raw: string,
  kind: 'project' | 'global'
): Map<string, SkillLockEntry> | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
  const { version, skills } = parsed as { version?: unknown; skills?: unknown }
  if (typeof version !== 'number') return undefined
  if (kind === 'project' && version !== 1 && version !== 2) return undefined
  if (kind === 'global' && version < 3) return undefined
  if (typeof skills !== 'object' || skills === null || Array.isArray(skills)) return undefined
  const entries = new Map<string, SkillLockEntry>()
  for (const [name, value] of Object.entries(skills).slice(0, 4000)) {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
    const item = value as Record<string, unknown>
    const source = text(item.source, 1024)
    const sourceType = item.sourceType
    if (!text(name, 128) || !source) return undefined
    if (!(SKILL_SOURCE_TYPES as readonly unknown[]).includes(sourceType)) return undefined
    const recorded = kind === 'project' ? item.computedHash : item.skillFolderHash
    // A version 1 project hash used another algorithm; it cannot vouch for these bytes.
    const digest =
      typeof recorded === 'string' && !(kind === 'project' && version === 1)
        ? SHA256.test(recorded)
          ? { digest: recorded, digestKind: 'folder' as const }
          : GIT_TREE.test(recorded)
            ? { digest: recorded, digestKind: 'git-tree' as const }
            : {}
        : {}
    const ref = text(item.ref, 256)
    const commit = text(item.commit, 64)
    const skillPath = text(item.skillPath, 4096)
    entries.set(name, {
      name,
      source,
      sourceType: sourceType as SkillSourceType,
      ...(ref ? { ref } : {}),
      ...(commit ? { commit } : {}),
      ...(skillPath ? { skillPath } : {}),
      ...digest,
    })
  }
  return entries
}

async function readBounded(path: string): Promise<string | undefined> {
  let handle
  try {
    // O_NONBLOCK: a FIFO planted at the lock path must not hang the scan.
    handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  try {
    const stats = await handle.stat()
    if (!stats.isFile() || stats.size > LOCK_BYTES_MAX) throw new Error('not a bounded file')
    return await handle.readFile('utf8')
  } finally {
    await handle.close()
  }
}

export async function readSkillLock(
  path: string,
  kind: 'project' | 'global'
): Promise<SkillLockRead> {
  let raw: string | undefined
  try {
    raw = await readBounded(path)
  } catch {
    return { kind: 'malformed', path }
  }
  if (raw === undefined) return { kind: 'absent' }
  const entries = parseSkillLock(raw, kind)
  return entries ? { kind: 'lock', lock: { path, entries } } : { kind: 'malformed', path }
}

export const projectLockPath = (projectDir: string) => join(projectDir, 'skills-lock.json')

export function globalLockPath(
  home: string,
  env: Readonly<Record<string, string | undefined>>
): string {
  const state = env.XDG_STATE_HOME?.trim()
  return state
    ? join(state, 'skills', '.skill-lock.json')
    : join(home, '.agents', '.skill-lock.json')
}
