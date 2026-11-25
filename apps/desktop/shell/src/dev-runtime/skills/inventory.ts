// The skills inventory (`dev.skills.inventory`): every skill the selected scopes make visible to a
// harness, including skills installed outside ADEA. Read-only and bounded. It lists folders,
// reads files to hash them, and reads lock files; it never writes, migrates a lock, or runs a
// script. A folder reached through several links is one entry that keeps every harness that sees
// it. Two folders with the same name and different bytes stay two entries and name each other.
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, readdir, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join, sep } from 'node:path'

import {
  SKILL_INVENTORY_MAX,
  type SkillInventoryEntry,
  type SkillInventorySnapshot,
  type SkillProvenance,
  type SkillHarness,
  type SkillScope,
  type SkillState,
  type SkillVisibility,
  type SkillWarning,
} from '../../../../../../packages/types/src/dev-runtime'

import { gitTreeDigest, skillDigest, type SkillFile } from './digest'
import {
  globalLockPath,
  projectLockPath,
  readSkillLock,
  type SkillLock,
  type SkillLockEntry,
} from './locks'
import { resolveSkillRoots, type SkillPathRule, type SkillRoot } from './paths'
import { readSkillHead } from './read-head'
import { parseSkillFrontmatter } from './scan'

export type SkillInventoryLimits = Readonly<{
  /** Folder entries read per directory. */
  entriesPerDir: number
  filesPerSkill: number
  bytesPerSkill: number
  /** Files hashed across the whole scan. */
  totalFiles: number
  totalBytes: number
  /** Folder levels inside one skill. */
  treeDepth: number
  /** Folders climbed from the project looking for its git root. */
  ancestry: number
}>

const SKILL_INVENTORY_LIMITS: SkillInventoryLimits = Object.freeze({
  entriesPerDir: 2000,
  filesPerSkill: 512,
  bytesPerSkill: 8 * 1024 * 1024,
  totalFiles: 20_000,
  totalBytes: 256 * 1024 * 1024,
  treeDepth: 8,
  ancestry: 32,
})

export type SkillInventoryInput = Readonly<{
  scopes: readonly SkillScope[]
  projectRoot?: string
  home?: string
  /** The host environment; PI_CODING_AGENT_DIR, CODEX_HOME, CLAUDE_CONFIG_DIR and
   *  XDG_STATE_HOME are read from it. */
  env?: Readonly<Record<string, string | undefined>>
  rules?: readonly SkillPathRule[]
  limits?: Partial<SkillInventoryLimits>
  /** Whether ADEA's manifest owns this folder (#276). */
  managed?: (realPath: string, digest: string | undefined) => boolean
  /** The harnesses ADEA installed a managed folder for. */
  managedHarnesses?: (realPath: string) => readonly SkillHarness[] | undefined
  /** What running harness sessions have loaded; `unknown` unless the caller can tell. */
  sessionLoad?: (
    id: string,
    digest: string | undefined
  ) => SkillInventoryEntry['presence']['loadedInSession']
  now?: () => number
}>

const SKILL_FILE = 'SKILL.md'
const SKIPPED = new Set(['node_modules', '.git'])

/** Upstream's folder name for a skill name. */
function skillFolderName(name: string): string {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9._]+/g, '-')
      .replace(/^[.-]+|[.-]+$/g, '')
      .slice(0, 255) || 'unnamed-skill'
  )
}

const idFor = (path: string) => createHash('sha256').update(path).digest('hex')
const code = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code

/**
 * The project folder and its ancestors up to the git root (a folder holding `.git`, a folder in a
 * normal checkout and a file in a worktree), nearest first. Without a git root, only the project.
 */
async function projectAncestry(projectRoot: string, max = SKILL_INVENTORY_LIMITS.ancestry) {
  const start = await realpath(projectRoot).catch(() => projectRoot)
  const dirs: string[] = []
  let current = start
  for (let index = 0; index < max; index += 1) {
    dirs.push(current)
    if (
      await lstat(join(current, '.git')).then(
        () => true,
        () => false
      )
    )
      return dirs
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  return [start]
}

type Budget = { files: number; bytes: number; truncated: boolean }

async function readRegular(
  path: string,
  max: number
): Promise<{ bytes: Buffer; executable: boolean } | undefined> {
  // O_NONBLOCK: a FIFO swapped in after the directory listing must not hang the scan.
  const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK)
  try {
    const stats = await handle.stat()
    if (!stats.isFile()) return undefined
    if (stats.size > max) throw new RangeError('over budget')
    return { bytes: await handle.readFile(), executable: (stats.mode & 0o111) !== 0 }
  } finally {
    await handle.close()
  }
}

/** Every regular file in a skill folder, following only links that stay inside it. */
export async function readSkillTree(
  root: string,
  limits: SkillInventoryLimits = SKILL_INVENTORY_LIMITS,
  budget: Budget = { files: 0, bytes: 0, truncated: false }
): Promise<SkillFile[] | 'budget'> {
  const realRoot = await realpath(root)
  const files: SkillFile[] = []
  let bytes = 0
  const walk = async (dir: string, prefix: string, depth: number, seen: ReadonlySet<string>) => {
    const real = await realpath(dir)
    if (seen.has(real)) return
    const branch = new Set(seen).add(real)
    const entries = (await readdir(dir, { withFileTypes: true })).toSorted((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0
    )
    for (const entry of entries) {
      const full = join(dir, entry.name)
      const path = prefix + entry.name
      let isDirectory = entry.isDirectory()
      if (entry.isSymbolicLink()) {
        const target = await realpath(full).catch(() => undefined)
        if (!target || (target !== realRoot && !target.startsWith(realRoot + sep))) continue
        isDirectory = (await stat(target)).isDirectory()
      } else if (!isDirectory && !entry.isFile()) continue
      if (isDirectory) {
        if (entry.name === '.git') continue
        if (depth >= limits.treeDepth) throw new RangeError('over budget')
        await walk(full, `${path}/`, depth + 1, branch)
        continue
      }
      if (files.length >= limits.filesPerSkill || budget.files >= limits.totalFiles)
        throw new RangeError('over budget')
      const read = await readRegular(
        full,
        Math.min(limits.bytesPerSkill - bytes, limits.totalBytes - budget.bytes)
      )
      if (!read) continue
      bytes += read.bytes.byteLength
      budget.files += 1
      budget.bytes += read.bytes.byteLength
      files.push({ path, bytes: read.bytes, executable: read.executable })
    }
  }
  try {
    await walk(root, '', 0, new Set())
  } catch (error) {
    if (error instanceof RangeError) return 'budget'
    throw error
  }
  return files
}

type Sighting = {
  realPath: string
  linkPaths: Set<string>
  harnesses: Set<SkillVisibility>
  scope: SkillScope
  projectDir?: string
}

type Collector = {
  limits: SkillInventoryLimits
  sightings: Map<string, Sighting>
  warnings: SkillWarning[]
  truncated: boolean
}

function warn(collector: Collector, warning: SkillWarning) {
  if (collector.warnings.length < 256) collector.warnings.push(warning)
}

async function collect(
  collector: Collector,
  directory: string,
  root: SkillRoot,
  depth: number,
  skip: ReadonlySet<string>
) {
  if (collector.sightings.size >= SKILL_INVENTORY_MAX) {
    collector.truncated = true
    return
  }
  let names: string[]
  try {
    names = await readdir(directory)
  } catch (error) {
    if (code(error) === 'EACCES' || code(error) === 'EPERM')
      warn(collector, { code: 'inaccessible', path: directory })
    return
  }
  if (names.length > collector.limits.entriesPerDir) {
    collector.truncated = true
    warn(collector, { code: 'truncated', path: directory })
  }
  names = names.toSorted().slice(0, collector.limits.entriesPerDir)
  if (names.includes(SKILL_FILE)) {
    let real: string
    try {
      real = await realpath(directory)
    } catch {
      warn(collector, { code: 'broken-link', path: directory })
      return
    }
    const known = collector.sightings.get(real)
    if (known) {
      known.linkPaths.add(directory)
      for (const harness of root.harnesses) known.harnesses.add(harness)
      return
    }
    collector.sightings.set(real, {
      realPath: real,
      linkPaths: new Set([directory]),
      harnesses: new Set(root.harnesses),
      scope: root.scope,
      ...(root.projectDir ? { projectDir: root.projectDir } : {}),
    })
    // A skill's own folder holds its files, not more skills.
    return
  }
  if (depth <= 0) return
  for (const name of names) {
    if (SKIPPED.has(name) || skip.has(name)) continue
    const child = join(directory, name)
    try {
      // `stat` follows links: skills are often linked in from a shared folder.
      if (!(await stat(child)).isDirectory()) continue
    } catch (error) {
      if (
        await lstat(child).then(
          (entry) => entry.isSymbolicLink(),
          () => false
        )
      )
        warn(collector, { code: 'broken-link', path: child })
      else if (code(error) === 'EACCES' || code(error) === 'EPERM')
        warn(collector, { code: 'inaccessible', path: child })
      continue
    }
    await collect(collector, child, root, depth - 1, new Set())
  }
}

type Draft = {
  id: string
  name: string
  description?: string
  sighting: Sighting
  digest?: string
  gitTree?: string
  invalid: boolean
  warnings: SkillWarning[]
  lockEntry?: { lock: SkillLock; entry: SkillLockEntry }
  state?: SkillState
  provenance?: SkillProvenance
}

function lockMatch(
  lock: SkillLock | undefined,
  name: string,
  folder: string
): { lock: SkillLock; entry: SkillLockEntry } | undefined {
  if (!lock) return undefined
  const entry =
    lock.entries.get(name) ??
    [...lock.entries.values()].find((candidate) => skillFolderName(candidate.name) === folder)
  return entry ? { lock, entry } : undefined
}

export async function inventorySkills(input: SkillInventoryInput): Promise<SkillInventorySnapshot> {
  const limits = { ...SKILL_INVENTORY_LIMITS, ...input.limits }
  const home = input.home ?? homedir()
  const env = input.env ?? process.env
  const now = input.now ?? Date.now
  const scopes = [...new Set(input.scopes)]
  const projectDirs =
    scopes.includes('project') && input.projectRoot
      ? await projectAncestry(input.projectRoot, limits.ancestry)
      : []
  const roots = resolveSkillRoots({
    home,
    env,
    scopes,
    projectDirs,
    ...(input.rules ? { rules: input.rules } : {}),
  })
  const collector: Collector = { limits, sightings: new Map(), warnings: [], truncated: false }
  for (const root of roots)
    await collect(collector, root.path, root, root.depth, new Set(root.skip))

  // Locks: one per project folder in the ancestry, and the global one.
  const projectLocks = new Map<string, SkillLock>()
  for (const dir of projectDirs) {
    const read = await readSkillLock(projectLockPath(dir), 'project')
    if (read.kind === 'lock') projectLocks.set(dir, read.lock)
    else if (read.kind === 'malformed') warn(collector, { code: 'malformed-lock', path: read.path })
  }
  let globalLock: SkillLock | undefined
  if (scopes.includes('global')) {
    const read = await readSkillLock(globalLockPath(home, env), 'global')
    if (read.kind === 'lock') globalLock = read.lock
    else if (read.kind === 'malformed') warn(collector, { code: 'malformed-lock', path: read.path })
  }

  const budget: Budget = { files: 0, bytes: 0, truncated: false }
  const drafts: Draft[] = []
  for (const sighting of [...collector.sightings.values()].toSorted((a, b) =>
    a.realPath < b.realPath ? -1 : 1
  )) {
    const warnings: SkillWarning[] = []
    const folder = basename(sighting.realPath)
    const head = await readSkillHead(join(sighting.realPath, SKILL_FILE))
    const front = head === undefined ? {} : parseSkillFrontmatter(head)
    const invalid = head === undefined || !front.name || !front.description
    if (head === undefined)
      warnings.push({ code: 'unreadable', path: join(sighting.realPath, SKILL_FILE) })
    else if (invalid)
      warnings.push({ code: 'invalid-frontmatter', path: join(sighting.realPath, SKILL_FILE) })
    const draft: Draft = {
      id: idFor(sighting.realPath),
      name: front.name ?? (folder.slice(0, 128) || 'skill'),
      ...(front.description ? { description: front.description } : {}),
      sighting,
      invalid,
      warnings,
    }
    try {
      const files = await readSkillTree(sighting.realPath, limits, budget)
      if (files === 'budget') {
        draft.invalid = true
        warnings.push({ code: 'budget', path: sighting.realPath })
        collector.truncated ||=
          budget.files >= limits.totalFiles || budget.bytes >= limits.totalBytes
      } else {
        draft.digest = skillDigest(files)
        draft.gitTree = gitTreeDigest(files)
      }
    } catch {
      draft.invalid = true
      warnings.push({ code: 'unreadable', path: sighting.realPath })
    }
    const lock =
      sighting.scope === 'project'
        ? sighting.projectDir
          ? projectLocks.get(sighting.projectDir)
          : undefined
        : globalLock
    const match = lockMatch(lock, draft.name, folder)
    if (match) draft.lockEntry = match
    drafts.push(draft)
  }

  // Tracked only when the recorded digest is these exact bytes.
  for (const draft of drafts) {
    if (draft.invalid) {
      draft.state = 'invalid'
      continue
    }
    if (!draft.lockEntry) {
      draft.state = 'untracked'
      continue
    }
    const { entry, lock } = draft.lockEntry
    const actual = entry.digestKind === 'git-tree' ? draft.gitTree : draft.digest
    if (entry.digest && actual === entry.digest) {
      draft.state = 'tracked'
      draft.provenance = {
        source: entry.source,
        sourceType: entry.sourceType,
        ...(entry.ref ? { ref: entry.ref } : {}),
        ...(entry.commit ? { commit: entry.commit } : {}),
        ...(entry.skillPath ? { skillPath: entry.skillPath } : {}),
        recordedDigest: entry.digest,
        recordedIn: lock.path,
      }
    } else draft.state = 'modified'
  }

  // Same name, different bytes: both stay, and every copy the lock does not vouch for conflicts.
  const byName = new Map<string, Draft[]>()
  for (const draft of drafts) byName.set(draft.name, [...(byName.get(draft.name) ?? []), draft])
  const conflicts = new Map<string, string[]>()
  for (const group of byName.values()) {
    if (group.length < 2) continue
    for (const draft of group) {
      const others = group.filter(
        (other) => other !== draft && (other.digest === undefined || other.digest !== draft.digest)
      )
      if (others.length === 0) continue
      conflicts.set(draft.id, others.map((other) => other.id).slice(0, 64))
      if (draft.state === 'untracked' || draft.state === 'modified') draft.state = 'conflicting'
    }
  }

  const managedFor = (realPath: string) => {
    const harnesses = input.managedHarnesses?.(realPath)
    return harnesses && harnesses.length > 0 ? { managedHarnesses: [...harnesses] } : {}
  }
  const entries: SkillInventoryEntry[] = drafts.map((draft) => {
    const { sighting } = draft
    return {
      id: draft.id,
      name: draft.name,
      ...(draft.description ? { description: draft.description } : {}),
      realPath: sighting.realPath,
      linkPaths: [...sighting.linkPaths].toSorted().slice(0, 64),
      scope: sighting.scope,
      ...(sighting.projectDir ? { projectRoot: sighting.projectDir } : {}),
      ...(draft.digest ? { digest: draft.digest } : {}),
      state: draft.state!,
      presence: {
        onDisk: true,
        managedByAdea: input.managed?.(sighting.realPath, draft.digest) ?? false,
        visibleTo: [...sighting.harnesses].toSorted(),
        loadedInSession: input.sessionLoad?.(draft.id, draft.digest) ?? 'unknown',
      },
      ...(draft.provenance ? { provenance: draft.provenance } : {}),
      ...managedFor(sighting.realPath),
      conflictsWith: conflicts.get(draft.id) ?? [],
      warnings: draft.warnings,
    }
  })

  // Lock entries with nothing on disk: missing, with no provenance to vouch for.
  const missing = (lock: SkillLock, scope: SkillScope, base: string, projectDir?: string) => {
    for (const entry of lock.entries.values()) {
      const found = drafts.some(
        (draft) =>
          draft.lockEntry?.lock === lock &&
          draft.lockEntry.entry === entry &&
          draft.sighting.scope === scope
      )
      if (found || entries.length >= SKILL_INVENTORY_MAX) continue
      const expected = join(base, '.agents', 'skills', skillFolderName(entry.name))
      entries.push({
        id: idFor(expected),
        name: entry.name.slice(0, 128),
        realPath: expected,
        linkPaths: [],
        scope,
        ...(projectDir ? { projectRoot: projectDir } : {}),
        state: 'missing',
        presence: {
          onDisk: false,
          managedByAdea: false,
          visibleTo: [],
          loadedInSession: 'unknown',
        },
        conflictsWith: [],
        warnings: [],
      })
    }
  }
  for (const [dir, lock] of projectLocks) missing(lock, 'project', dir, dir)
  if (globalLock) missing(globalLock, 'global', home)

  return {
    entries: entries
      .toSorted((a, b) => a.name.localeCompare(b.name) || a.realPath.localeCompare(b.realPath))
      .slice(0, SKILL_INVENTORY_MAX),
    scopes,
    ...(projectDirs[0] ? { projectRoot: projectDirs[0] } : {}),
    truncated: collector.truncated,
    warnings: collector.warnings,
    observedAt: new Date(now()).toISOString(),
  }
}
