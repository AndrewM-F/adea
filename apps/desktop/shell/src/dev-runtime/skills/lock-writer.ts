// Writes the upstream `skills` lock files the way skills@1.9.0 does, so `npx skills` and every tool
// reading them agree with ADEA. ADEA writes the files and the lock itself instead of calling
// `installSkills` for the final write, which closes upstream's gap between placing files and
// recording them (#276).
//
// - Project lock, `<project>/skills-lock.json`: `{ version: 2, skills }`, keys sorted, two-space
//   JSON and a trailing newline. Each entry carries `computedHash`, the folder digest. A local
//   source is written relative to the project, as upstream does. Writers take upstream's
//   `skills-lock.json.lock` mutex.
// - Global lock, `$XDG_STATE_HOME/skills/.skill-lock.json` or `~/.agents/.skill-lock.json`:
//   `{ version: 3, skills, dismissed, ... }`, two-space JSON, other keys kept as they are. Each
//   entry carries `skillFolderHash` and `installedAt` / `updatedAt`.
//
// A lock that exists and cannot be read as that schema stops the operation before anything is
// written; it is never repaired or migrated here.
import { constants } from 'node:fs'
import { link, mkdir, open, readFile, rename, stat, unlink } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'

import type { SkillSourceType } from '../../../../../../packages/types/src/dev-runtime'

import { SkillError } from './errors'

export type LockKind = 'project' | 'global'

export type LockSource = Readonly<{
  /** `owner/repo` for GitHub, else the URL or absolute path. */
  source: string
  sourceType: SkillSourceType
  sourceUrl?: string
  ref?: string
  commit?: string
  /** The skill's SKILL.md inside the source, `/`-separated. */
  skillPath?: string
}>

type LockJson = { version: number; skills: Record<string, Record<string, unknown>> } & Record<
  string,
  unknown
>

/** The lock as it is on disk now: absent, or its raw text and parsed value. */
export type LockSnapshot = Readonly<{ path: string; kind: LockKind; raw: string | undefined }>

const LOCK_BYTES_MAX = 4 * 1024 * 1024
// Upstream's limits. A mutex older than the stale limit was left by a process that died holding it;
// the wait is longer, so ADEA started right after such a death still gets it.
const MUTEX_WAIT_MS = 10_000
const MUTEX_STALE_MS = 5000

function parseLock(raw: string, kind: LockKind, path: string): LockJson {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new SkillError('conflict', `${path} is not valid JSON; fix or remove it first`)
  }
  const lock = parsed as Partial<LockJson> | null
  const ok =
    typeof lock === 'object' &&
    lock !== null &&
    !Array.isArray(lock) &&
    typeof lock.version === 'number' &&
    typeof lock.skills === 'object' &&
    lock.skills !== null &&
    !Array.isArray(lock.skills) &&
    (kind === 'project' ? lock.version === 2 || lock.version === 1 : lock.version >= 3)
  if (!ok) throw new SkillError('conflict', `${path} is not a lock ADEA can update; fix it first`)
  for (const entry of Object.values(lock.skills!))
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry))
      throw new SkillError('conflict', `${path} has an unreadable entry; fix it first`)
  // Version 1 hashes used another algorithm; upstream migrates them on its own next read.
  if (kind === 'project' && lock.version === 1)
    throw new SkillError('conflict', `${path} is an old lock; run any skills command to migrate it`)
  return lock as LockJson
}

/** Reads the lock for a write. Absent is fine; anything unreadable stops the plan. */
export async function snapshotLock(path: string, kind: LockKind): Promise<LockSnapshot> {
  let handle
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { path, kind, raw: undefined }
    throw new SkillError('conflict', `${path} cannot be read`)
  }
  try {
    const stats = await handle.stat()
    if (!stats.isFile() || stats.size > LOCK_BYTES_MAX)
      throw new SkillError('conflict', `${path} is not a regular lock file`)
    const raw = await handle.readFile('utf8')
    parseLock(raw, kind, path)
    return { path, kind, raw }
  } finally {
    await handle.close()
  }
}

function portableLocalSource(source: string, lockDir: string): string {
  const absolute = isAbsolute(source) ? source : resolve(lockDir, source)
  const rel = relative(lockDir, absolute)
  if (isAbsolute(rel)) return absolute.split(sep).join('/')
  const portable = rel.split(sep).join('/')
  if (!portable) return '.'
  if (portable === '..' || portable.startsWith('../')) return portable
  return `./${portable}`
}

/**
 * The lock text with `name` set to an entry for these bytes, or removed when `entry` is
 * undefined. Pure, so the format is pinned by tests without a file system.
 */
export function lockTextWith(
  input: Readonly<{
    kind: LockKind
    path: string
    raw: string | undefined
    name: string
    entry?: Readonly<{ source: LockSource; digest: string }>
    now: string
  }>
): string {
  const lock: LockJson =
    input.raw === undefined
      ? input.kind === 'project'
        ? { version: 2, skills: {} }
        : { version: 3, skills: {}, dismissed: {} }
      : parseLock(input.raw, input.kind, input.path)
  const skills = { ...lock.skills }
  if (!input.entry) delete skills[input.name]
  else if (input.kind === 'project') {
    const { source } = input.entry
    skills[input.name] = {
      source:
        source.sourceType === 'local'
          ? portableLocalSource(source.source, dirname(input.path))
          : source.source,
      ...(source.sourceUrl ? { sourceUrl: source.sourceUrl } : {}),
      ...(source.ref ? { ref: source.ref } : {}),
      ...(source.commit ? { commit: source.commit } : {}),
      sourceType: source.sourceType,
      ...(source.skillPath ? { skillPath: source.skillPath } : {}),
      computedHash: input.entry.digest,
    }
  } else {
    const { source } = input.entry
    const previous = skills[input.name]
    skills[input.name] = {
      source: source.source,
      sourceType: source.sourceType,
      sourceUrl: source.sourceUrl ?? source.source,
      ...(source.ref ? { ref: source.ref } : {}),
      ...(source.commit ? { commit: source.commit } : {}),
      ...(source.skillPath ? { skillPath: source.skillPath } : {}),
      skillFolderHash: input.entry.digest,
      installedAt: typeof previous?.installedAt === 'string' ? previous.installedAt : input.now,
      updatedAt: input.now,
    }
  }
  if (input.kind === 'project') {
    const sorted = Object.fromEntries(
      Object.keys(skills)
        .toSorted()
        .map((key) => [key, skills[key]!])
    )
    return `${JSON.stringify({ version: 2, skills: sorted }, null, 2)}\n`
  }
  return JSON.stringify({ ...lock, skills }, null, 2)
}

/** A fresh temporary file name beside `path`. */
export const temporaryFor = (path: string) =>
  `${path}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`

/** Writes a file through a temporary file in the same folder and a rename. */
export async function writeFileAtomic(
  path: string,
  content: string,
  temporary = temporaryFor(path)
): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  const handle = await open(temporary, 'wx', 0o644)
  try {
    try {
      await handle.writeFile(content, 'utf8')
      await handle.sync()
    } finally {
      await handle.close()
    }
    await rename(temporary, path)
  } catch (error) {
    await unlink(temporary).catch(() => {})
    throw error
  }
}

/**
 * Takes a dead process's mutex away as upstream does: renamed first, so only one waiter removes
 * it, and put back when it turns out to be a newer one.
 */
async function breakStaleMutex(mutex: string, staleMtimeMs: number): Promise<void> {
  const claimed = `${mutex}.${process.pid}.${randomBytes(6).toString('hex')}.stale`
  try {
    await rename(mutex, claimed)
  } catch {
    return
  }
  const moved = await stat(claimed).catch(() => undefined)
  if (moved && moved.mtimeMs !== staleMtimeMs) await link(claimed, mutex).catch(() => {})
  await unlink(claimed).catch(() => {})
}

/** Holds upstream's project-lock mutex (`<lock>.lock`, created exclusively) around `run`. */
export async function withLockMutex<T>(lockPath: string, run: () => Promise<T>): Promise<T> {
  const mutex = `${lockPath}.lock`
  const deadline = Date.now() + MUTEX_WAIT_MS
  for (;;) {
    try {
      await mkdir(dirname(mutex), { recursive: true })
      await (await open(mutex, 'wx')).close()
      break
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      const held = await stat(mutex).catch(() => undefined)
      if (held && Date.now() - held.mtimeMs > MUTEX_STALE_MS)
        await breakStaleMutex(mutex, held.mtimeMs)
      if (Date.now() >= deadline)
        throw new SkillError('conflict', `${lockPath} is in use by another skills command`)
      await new Promise((settle) => setTimeout(settle, 20))
    }
  }
  try {
    return await run()
  } finally {
    await unlink(mutex).catch(() => {})
  }
}

/** Restores a lock to what a snapshot held: the same text, or no file. */
export async function restoreLock(snapshot: LockSnapshot): Promise<void> {
  if (snapshot.raw === undefined) {
    await unlink(snapshot.path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
    })
    return
  }
  const current = await readFile(snapshot.path, 'utf8').catch(() => undefined)
  if (current !== snapshot.raw) await writeFileAtomic(snapshot.path, snapshot.raw)
}

/** Whether the lock still holds what the snapshot read (a concurrent edit makes a plan stale). */
export async function lockUnchanged(snapshot: LockSnapshot): Promise<boolean> {
  const exists = await stat(snapshot.path).then(
    () => true,
    () => false
  )
  if (!exists) return snapshot.raw === undefined
  const current = await readFile(snapshot.path, 'utf8').catch(() => undefined)
  return current === snapshot.raw
}
