// Install, update and removal of skills (`dev.skills.plan`, `dev.skills.apply`, #276).
//
// A plan stages and checks everything first and writes nothing to a harness folder: the selected
// skills are copied from a pinned preview into a private staging folder (links and duplicate names
// refused), checked file by file, hashed, and compared with what is on disk. The plan lists every
// path it would create, replace, link or delete, the lock file it would change, the conflicts it
// found and the choices that resolve them. Nothing is chosen for the person: no default scope, no
// default harness, no "all skills", and no harness reading a target folder is left unreported.
//
// Apply re-checks every path and the lock against the plan (a change in between is `stale-plan`,
// with zero writes), then works through a journal: each step is recorded before it runs, files go
// into a temporary folder and are renamed into place, a replaced or removed folder is renamed
// aside until the commit, and the manifest and the upstream lock are written last. Any failure,
// cancellation included, rolls back from the journal; a rollback that cannot finish is reported as
// `partial` with the exact paths left behind. A journal left by a crash is rolled back (or, after
// its commit, finished) the next time the shell starts. Nothing in a skill is ever run.
//
// Update and removal act only on skills ADEA's manifest owns, and only when the bytes on disk are
// the bytes ADEA recorded. Adopt is how a skill found on the computer becomes one ADEA owns: the
// plan names the folder and the harnesses that read it, and apply records them in the manifest
// with the digest on disk, after checking the bytes again. It writes nothing to a harness folder. A skill changed since then is a conflict with explicit choices for an
// update (keep it, replace it, or install the new version beside it) and is left alone by a
// removal. A folder other links still use is kept.
import { randomUUID } from 'node:crypto'
import { readdirSync, unlinkSync } from 'node:fs'
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  rmdir,
  symlink,
  unlink,
} from 'node:fs/promises'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'

import type {
  SkillConflictChoice,
  SkillHarness,
  SkillInventoryEntry,
  SkillInventorySnapshot,
  SkillPlan,
  SkillPlanConflict,
  SkillPlanRequest,
  SkillPlanSkill,
  SkillPlanWrite,
  SkillPreview,
  SkillReceipt,
  SkillScope,
} from '../../../../../../packages/types/src/dev-runtime'

import { createJsonlJournal } from '../jsonl-journal'
import { gitTreeDigest, skillDigest, type SkillFile } from './digest'
import { SkillError } from './errors'
import { readSkillTree } from './inventory'
import {
  lockTextWith,
  lockUnchanged,
  restoreLock,
  snapshotLock,
  temporaryFor,
  withLockMutex,
  writeFileAtomic,
  type LockKind,
  type LockSnapshot,
  type LockSource,
} from './lock-writer'
import { globalLockPath, projectLockPath } from './locks'
import {
  createSkillManifest,
  skillManifestFile,
  type ManagedSkillRecord,
  type SkillManifest,
} from './manifest'
import type { SkillPreviewService } from './preview'
import { readStagedSkill, writeSkillFiles } from './stage'
import {
  checkProjectRoot,
  resolveSkillTargets,
  skillFolderName,
  type SkillTargets,
} from './targets'

const PLAN_TTL_MS = 10 * 60_000
const PLANS_MAX = 8
/** Where an apply keeps new and replaced copies: `<harness folder>/.adea-skills-apply-<plan>`. */
const WORK_DIR_PREFIX = '.adea-skills-apply-'
const PROJECT_LOCK_FILE = 'skills-lock.json'

const HARNESS_LABELS: Readonly<Record<SkillHarness, string>> = {
  pi: 'Pi',
  codex: 'Codex',
  'claude-code': 'Claude Code',
}

type Step =
  | {
      kind: 'place'
      skill: string
      path: string
      files: readonly SkillFile[]
      digest: string
      /** The digest of the folder being replaced, checked again before apply. */
      replaces?: string
    }
  | { kind: 'link'; skill: string; path: string; target: string }
  | { kind: 'unlink'; skill: string; path: string; target: string }
  | { kind: 'delete'; skill: string; path: string; digest: string }
  /** Adopt: nothing is written, but the folder must still hold these bytes at apply. */
  | { kind: 'verify'; skill: string; path: string; digest: string }

type LockChange = {
  path: string
  kind: LockKind
  name: string
  entry?: { source: LockSource; digest: string }
  /** For a removal: drop the entry only while it still records one of these: the folder digest,
   *  or for a global GitHub entry the git tree id ADEA wrote. */
  onlyIfDigest?: readonly string[]
}

type RecordChange = (records: readonly ManagedSkillRecord[]) => ManagedSkillRecord[]

type HeldPlan = {
  plan: SkillPlan
  steps: Step[]
  locks: LockChange[]
  lockSnapshots: LockSnapshot[]
  manifestAtPlan: string
  records: RecordChange
  staging?: string
  expiresAt: number
  blocked: boolean
  timer: ReturnType<typeof setTimeout>
}

type JournalLine =
  | { t: 'place'; path: string; tmp: string; digest: string; backup?: string }
  | { t: 'link'; path: string; target: string }
  | { t: 'unlink'; path: string; target: string }
  | { t: 'delete'; path: string; backup: string }
  | { t: 'mkdir'; path: string }
  /** `next` is what this apply wrote; a rollback restores `previous` only over it. Journals from
   *  earlier builds have no `next`. */
  | { t: 'manifest'; previous: readonly ManagedSkillRecord[]; next?: readonly ManagedSkillRecord[] }
  | { t: 'lock'; path: string; tmp?: string; previous: string | null; next?: string }
  | { t: 'staging'; path: string }
  | { t: 'commit' }

const JOURNAL_KINDS = new Set([
  'place',
  'link',
  'unlink',
  'delete',
  'mkdir',
  'manifest',
  'lock',
  'staging',
  'commit',
])

function decodeJournalLine(value: unknown): JournalLine {
  if (
    typeof value !== 'object' ||
    value === null ||
    !JOURNAL_KINDS.has(String((value as { t?: unknown }).t))
  )
    throw new Error('not a skills journal line')
  const line = value as Record<string, unknown>
  for (const key of ['path', 'tmp', 'backup', 'target'])
    if (line[key] !== undefined && typeof line[key] !== 'string')
      throw new Error('not a skills journal line')
  return value as JournalLine
}

export type SkillLifecycleHooks = Readonly<{
  /** Test seam: runs before each apply step; throwing fails that step. */
  beforeStep?: (
    step: 'place' | 'link' | 'unlink' | 'delete' | 'manifest' | 'lock' | 'commit'
  ) => void | Promise<void>
  /** Test seam: stops apply at this step as a crash would, leaving the journal for recovery. */
  interruptAt?: 'place' | 'link' | 'unlink' | 'delete' | 'manifest' | 'lock' | 'commit'
}>

export type SkillLifecycle = Readonly<{
  plan(request: SkillPlanRequest, signal?: AbortSignal): Promise<SkillPlan>
  apply(planId: string, signal?: AbortSignal): Promise<SkillReceipt>
  /** Rolls back (or finishes, after a commit) journals left by an interrupted apply. */
  recover(): Promise<Readonly<{ rolledBack: number; finished: number; failed: readonly string[] }>>
  /** Whether ADEA's manifest owns this folder. */
  isManaged(realPath: string): boolean
  /** The harnesses ADEA installed this folder for, when its manifest owns it. */
  managedHarnesses(realPath: string): readonly SkillHarness[] | undefined
  records(): readonly ManagedSkillRecord[]
  disposeAll(): Promise<void>
}>

export type SkillInventoryRead = (
  input: Readonly<{ scope: SkillScope; projectRoot?: string }>
) => Promise<SkillInventorySnapshot>

const exists = (path: string) =>
  lstat(path).then(
    () => true,
    () => false
  )

async function folderDigest(path: string): Promise<string | undefined> {
  const stats = await lstat(path).catch(() => undefined)
  if (!stats?.isDirectory()) return undefined
  const files = await readSkillTree(path).catch(() => 'budget' as const)
  return files === 'budget' ? undefined : skillDigest(files)
}

/** The git tree id of a folder, as a global lock records it for a GitHub source. */
async function folderTreeId(path: string): Promise<string | undefined> {
  const files = await readSkillTree(path).catch(() => 'budget' as const)
  return files === 'budget' ? undefined : gitTreeDigest(files)
}

/**
 * The path with every parent folder that exists resolved through links. The last segment is kept
 * as it is, so a link there is reported rather than followed. The inventory reports real paths, so
 * targets, links and ownership records use them too: a project, home or config folder reached
 * through a link (macOS `/var`, a dotfiles `~/.claude`) is still the folder ADEA wrote.
 */
async function realLocation(path: string): Promise<string> {
  const parent = dirname(path)
  if (parent === path) return path
  const real = await realpath(parent).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
    return realLocation(parent)
  })
  return join(real, basename(path))
}

const inside = (path: string, root: string) => path === root || path.startsWith(root + sep)

async function linkTarget(path: string): Promise<string | undefined> {
  const stats = await lstat(path).catch(() => undefined)
  if (!stats?.isSymbolicLink()) return undefined
  return resolve(dirname(path), await readlink(path))
}

function lockSourceFor(preview: SkillPreview, skillPath: string | undefined): LockSource {
  const { source } = preview
  const github =
    source.type === 'github'
      ? /github\.com\/([^/]+)\/([^/]+?)(?:\.git)?(?:\/|$)/.exec(source.url)
      : null
  const skillMd =
    skillPath === undefined ? undefined : skillPath === '.' ? 'SKILL.md' : `${skillPath}/SKILL.md`
  return {
    source: github ? `${github[1]}/${github[2]}` : source.url,
    sourceType: source.type,
    sourceUrl: source.url,
    ...(source.ref ? { ref: source.ref } : {}),
    ...(source.commit ? { commit: source.commit } : {}),
    ...(skillMd ? { skillPath: skillMd } : {}),
  }
}

/** The source an adopted skill is recorded with: the lock's, when it vouches for these bytes,
 *  otherwise the folder itself. */
function adoptedSource(entry: SkillInventoryEntry): ManagedSkillRecord['source'] {
  const provenance = entry.provenance
  if (!provenance) return { input: entry.realPath, type: 'local', url: entry.realPath }
  const url =
    provenance.sourceType === 'github' && !provenance.source.includes('://')
      ? `https://github.com/${provenance.source}`
      : provenance.source
  return {
    input: provenance.source,
    type: provenance.sourceType,
    url,
    ...(provenance.ref ? { ref: provenance.ref } : {}),
    ...(provenance.commit ? { commit: provenance.commit } : {}),
    ...(provenance.skillPath
      ? { skillPath: provenance.skillPath.replace(/\/?SKILL\.md$/u, '') || '.' }
      : {}),
  }
}

const sameSet = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((item) => b.includes(item))

export function createSkillLifecycle(
  input: Readonly<{
    dataDir: string
    previews: SkillPreviewService
    inventory: SkillInventoryRead
    home: string
    env: Readonly<Record<string, string | undefined>>
    now?: () => number
    manifest?: SkillManifest
    hooks?: SkillLifecycleHooks
  }>
): SkillLifecycle {
  const now = input.now ?? Date.now
  const manifest = input.manifest ?? createSkillManifest(input.dataDir)
  const skillsDir = join(input.dataDir, 'dev-runtime', 'skills')
  const journalDir = join(skillsDir, 'journal')
  const plans = new Map<string, HeldPlan>()
  let cachedRecords: readonly ManagedSkillRecord[] | undefined
  let queue: Promise<unknown> = Promise.resolve()

  const loadRecords = () => {
    cachedRecords = manifest.load()
    return cachedRecords
  }
  const saveRecords = (records: readonly ManagedSkillRecord[]) => {
    manifest.save(records)
    cachedRecords = records
  }

  const release = async (planId: string) => {
    const held = plans.get(planId)
    if (!held) return
    plans.delete(planId)
    clearTimeout(held.timer)
    if (held.staging) await rm(held.staging, { recursive: true, force: true }).catch(() => {})
  }

  const lockPathFor = (scope: SkillScope, projectRoot?: string) =>
    scope === 'project' ? projectLockPath(projectRoot!) : globalLockPath(input.home, input.env)

  // ─── Plan ──────────────────────────────────────────────────────────────────

  async function stageSkills(
    previewId: string,
    names: readonly string[],
    renames: Record<string, string> | undefined,
    signal: AbortSignal | undefined
  ) {
    await mkdir(skillsDir, { recursive: true, mode: 0o700 })
    const staging = await mkdtemp(join(skillsDir, 'staging-'))
    try {
      const staged = await input.previews.stage(previewId, {
        names,
        dir: staging,
        ...(renames ? { rename: renames } : {}),
        ...(signal ? { signal } : {}),
      })
      return { staging, staged }
    } catch (error) {
      await rm(staging, { recursive: true, force: true }).catch(() => {})
      throw error
    }
  }

  async function plan(request: SkillPlanRequest, signal?: AbortSignal): Promise<SkillPlan> {
    const harnesses = [...new Set(request.harnesses)].toSorted() as SkillHarness[]
    if (harnesses.length === 0)
      throw new SkillError('unsupported-harness', 'choose at least one harness')
    const scope = request.skillScope
    const requestedRoot = checkProjectRoot(request.projectRoot, scope)
    const projectRoot =
      requestedRoot === undefined
        ? undefined
        : await realpath(requestedRoot).catch(() => realLocation(requestedRoot))
    const lockPath = lockPathFor(scope, projectRoot)
    const lockKind: LockKind = scope === 'project' ? 'project' : 'global'
    // A malformed lock stops the plan here, before anything is staged or written.
    const lockSnapshot = await snapshotLock(lockPath, lockKind)
    const records = [...loadRecords()]
    const manifestAtPlan = JSON.stringify(records)
    const snapshot = await input.inventory({ scope, ...(projectRoot ? { projectRoot } : {}) })
    const byPath = new Map<string, SkillInventoryEntry>()
    for (const entry of snapshot.entries)
      if (entry.presence.onDisk) byPath.set(entry.realPath, entry)
    const byId = new Map(snapshot.entries.map((entry) => [entry.id, entry]))

    const steps: Step[] = []
    const locks: LockChange[] = []
    const skills: SkillPlanSkill[] = []
    const conflicts: SkillPlanConflict[] = []
    const warnings: string[] = []
    const alsoVisible = new Set<SkillHarness>()
    let recordChange: RecordChange = (current) => [...current]
    const chain = (next: RecordChange) => {
      const previous = recordChange
      recordChange = (current) => next(previous(current))
    }
    let staging: string | undefined
    let preview: SkillPreview | undefined
    const at = new Date(now()).toISOString()

    const recordFor = (realPath: string) => records.find((record) => record.targetPath === realPath)
    // A path ADEA will write, through its real parent folders. A project install stays inside the
    // project: a folder linked out of it (a cloned repository can ship `.claude/skills` as a link
    // to anywhere) is refused, not followed.
    const confine = async (path: string) => {
      const real = await realLocation(path)
      if (projectRoot !== undefined && !inside(real, projectRoot))
        throw new SkillError('unsafe-path', `${path} leads out of the project through a link`)
      return real
    }
    const confineTargets = async (targets: SkillTargets): Promise<SkillTargets> => ({
      ...targets,
      canonical: await confine(targets.canonical),
      links: await Promise.all(
        targets.links.map(async (link) => ({ ...link, path: await confine(link.path) }))
      ),
    })

    try {
      if (request.action === 'install' || request.action === 'update') {
        if (!request.previewId)
          throw new SkillError('stale-plan', 'preview the source before planning')
        preview = input.previews.get(request.previewId)
        if (!preview) throw new SkillError('stale-plan', 'the preview expired; preview it again')
      }

      if (request.action === 'install') {
        const names = [...new Set(request.skills ?? [])]
        // Upstream reads an empty selection as every skill; ADEA refuses it before any call.
        if (names.length === 0) throw new SkillError('conflict', 'choose at least one skill')
        for (const name of names) {
          if (!preview!.skills.some((skill) => skill.name === name))
            throw new SkillError('conflict', `${name} is not in this source`)
          if (preview!.duplicates.some((duplicate) => duplicate.name === name))
            conflicts.push({
              path: name,
              kind: 'collision',
              reason: `${name} is declared more than once in the source`,
              choices: [],
            })
        }
        const { staging: dir, staged } = await stageSkills(
          request.previewId!,
          names,
          undefined,
          signal
        )
        staging = dir
        for (const name of names) {
          const stagedPath = staged.get(name)
          if (!stagedPath) throw new SkillError('upstream', `${name} was not staged`)
          const checked = await readStagedSkill(stagedPath, name)
          const digest = skillDigest(checked.files)
          const previewed = preview!.skills.find((skill) => skill.name === name)!
          if (previewed.digest !== digest)
            throw new SkillError(
              'stale-plan',
              `${name} changed since the preview; preview it again`
            )
          const folder = skillFolderName(name)
          const targets = await confineTargets(
            resolveSkillTargets({
              scope,
              ...(projectRoot ? { projectRoot } : {}),
              home: input.home,
              env: input.env,
              harnesses,
              folder,
            })
          )
          for (const harness of targets.alsoVisibleTo) alsoVisible.add(harness)
          const existing = byPath.get(targets.canonical)
          const record = recordFor(targets.canonical)
          let place = true
          let replaces: string | undefined
          if (await exists(targets.canonical)) {
            if (!record || !existing) {
              conflicts.push({
                path: targets.canonical,
                ...(existing ? { entryId: existing.id } : {}),
                kind: 'external',
                reason: 'A skill ADEA did not install is already in this folder',
                choices: [],
              })
              place = false
            } else if (existing.digest !== record.digest) {
              const resolution = request.onConflict
              conflicts.push({
                path: targets.canonical,
                entryId: existing.id,
                kind: 'modified',
                reason: 'Changed on disk since ADEA installed it',
                choices: ['keep-local', 'replace'],
              })
              if (resolution === 'replace') replaces = existing.digest
              else place = false
            } else if (existing.digest === digest) place = false
            else replaces = existing.digest
          }
          if (place)
            steps.push({
              kind: 'place',
              skill: name,
              path: targets.canonical,
              files: checked.files,
              digest,
              ...(replaces ? { replaces } : {}),
            })
          const links: { harness: SkillHarness; path: string }[] = []
          for (const link of targets.links) {
            const pointsAt = await linkTarget(link.path)
            if (pointsAt === targets.canonical) {
              links.push(link)
              continue
            }
            if (await exists(link.path)) {
              conflicts.push({
                path: link.path,
                ...(byPath.get(link.path) ? { entryId: byPath.get(link.path)!.id } : {}),
                kind: 'collision',
                reason: `${HARNESS_LABELS[link.harness]} already has a skill here`,
                choices: [],
              })
              continue
            }
            links.push(link)
            steps.push({ kind: 'link', skill: name, path: link.path, target: targets.canonical })
          }
          // Another skill with this name that a selected harness reads: both would load.
          for (const entry of snapshot.entries)
            if (
              entry.name === name &&
              entry.realPath !== targets.canonical &&
              entry.presence.visibleTo.some((harness) =>
                (harnesses as readonly string[]).includes(harness)
              )
            )
              warnings.push(`Another ${name} is visible at ${entry.realPath}`)
          if (checked.hasScripts)
            warnings.push(`${name} includes scripts. ADEA never runs them; a harness may.`)
          if (previewed.license.status !== 'known')
            warnings.push(
              previewed.license.status === 'restrictive'
                ? `${name} has a restrictive license${previewed.license.spdx ? ` (${previewed.license.spdx})` : ''}`
                : `${name} has no license ADEA recognises`
            )
          const lockDigest =
            lockKind === 'global' && preview!.source.type === 'github'
              ? gitTreeDigest(checked.files)
              : digest
          // The lock records these bytes only when they are what will be on disk.
          if (place || (links.length > 0 && existing?.digest === digest)) {
            locks.push({
              path: lockPath,
              kind: lockKind,
              name,
              entry: { source: lockSourceFor(preview!, previewed.path), digest: lockDigest },
            })
          }
          skills.push({
            name,
            targetPath: targets.canonical,
            ...(place ? { digest } : {}),
            ...(existing?.digest ? { currentDigest: existing.digest } : {}),
            hasScripts: checked.hasScripts,
            license: previewed.license,
          })
          if (place || links.length > 0) {
            const source = preview!.source
            chain((current) => {
              const previous = current.find((item) => item.targetPath === targets.canonical)
              const merged: ManagedSkillRecord = {
                id: previous?.id ?? randomUUID(),
                name,
                scope,
                ...(projectRoot ? { projectRoot } : {}),
                harnesses: [...new Set([...(previous?.harnesses ?? []), ...harnesses])].toSorted(),
                targetPath: targets.canonical,
                links: [
                  ...(previous?.links ?? []).filter(
                    (link) => !links.some((item) => item.path === link.path)
                  ),
                  ...links,
                ],
                digest: place ? digest : (previous?.digest ?? digest),
                source: {
                  input: source.input,
                  type: source.type,
                  url: source.url,
                  ...(source.ref ? { ref: source.ref } : {}),
                  ...(source.commit ? { commit: source.commit } : {}),
                  ...(previewed.path ? { skillPath: previewed.path } : {}),
                },
                license: previewed.license,
                lockPath,
                installedAt: previous?.installedAt ?? at,
                updatedAt: at,
              }
              return [...current.filter((item) => item !== previous), merged]
            })
          }
        }
      } else if (request.action === 'adopt') {
        const ids = [...new Set(request.entryIds ?? [])]
        if (ids.length === 0) throw new SkillError('conflict', 'choose at least one skill')
        if (request.previewId || (request.skills?.length ?? 0) > 0 || request.onConflict)
          throw new SkillError('conflict', 'adopt takes installed skills only')
        for (const id of ids) {
          const entry = byId.get(id)
          if (!entry || !entry.presence.onDisk || !entry.digest)
            throw new SkillError('stale-plan', 'that skill is no longer there; refresh')
          if ((entry.projectRoot ?? undefined) !== projectRoot || entry.scope !== scope)
            throw new SkillError('unsupported-harness', 'the scope does not match the skill')
          // Adopting records who reads the folder now; it never widens that.
          if (!harnesses.every((harness) => entry.presence.visibleTo.includes(harness)))
            throw new SkillError(
              'unsupported-harness',
              'choose only harnesses that read this skill'
            )
          skills.push({
            name: entry.name,
            targetPath: entry.realPath,
            currentDigest: entry.digest,
            hasScripts: false,
            ...(entry.provenance?.license ? { license: entry.provenance.license } : {}),
          })
          if (recordFor(entry.realPath)) {
            conflicts.push({
              path: entry.realPath,
              entryId: entry.id,
              kind: 'collision',
              reason: 'ADEA already manages this skill',
              choices: [],
            })
            continue
          }
          if (entry.state === 'invalid') {
            conflicts.push({
              path: entry.realPath,
              entryId: entry.id,
              kind: 'external',
              reason: 'This folder is not a valid skill',
              choices: [],
            })
            continue
          }
          steps.push({
            kind: 'verify',
            skill: entry.name,
            path: entry.realPath,
            digest: entry.digest,
          })
          const others = snapshot.entries.filter(
            (other) => other.name === entry.name && other.id !== entry.id
          )
          for (const other of others)
            if (
              other.presence.visibleTo.some((harness) => (harnesses as string[]).includes(harness))
            )
              warnings.push(`Another ${entry.name} is visible at ${other.realPath}`)
          const digest = entry.digest
          chain((current) => [
            ...current,
            {
              id: randomUUID(),
              name: entry.name,
              scope,
              ...(projectRoot ? { projectRoot } : {}),
              harnesses,
              targetPath: entry.realPath,
              // ADEA made no links for it, so a removal keeps any link it finds.
              links: [],
              digest,
              source: adoptedSource(entry),
              ...(entry.provenance?.license ? { license: entry.provenance.license } : {}),
              lockPath,
              installedAt: at,
              updatedAt: at,
            },
          ])
        }
      } else {
        const ids = [...new Set(request.entryIds ?? [])]
        if (ids.length === 0) throw new SkillError('conflict', 'choose at least one skill')
        const targetsToStage: { entry: SkillInventoryEntry; record: ManagedSkillRecord }[] = []
        for (const id of ids) {
          const entry = byId.get(id)
          if (!entry) throw new SkillError('stale-plan', 'that skill is no longer there; refresh')
          const record = recordFor(entry.realPath)
          if (!record) {
            conflicts.push({
              path: entry.realPath,
              entryId: entry.id,
              kind: 'external',
              reason: 'ADEA did not install this skill, so it stays as it is',
              choices: [],
            })
            continue
          }
          if (record.scope !== scope || (record.projectRoot ?? undefined) !== projectRoot)
            throw new SkillError('unsupported-harness', 'the scope does not match the install')
          // Update and removal never widen what a skill reaches.
          if (!harnesses.every((harness) => record.harnesses.includes(harness)))
            throw new SkillError(
              'unsupported-harness',
              'choose only harnesses the skill was installed for'
            )
          if (request.action === 'update' && !sameSet(harnesses, record.harnesses))
            throw new SkillError(
              'unsupported-harness',
              'an update keeps every harness the skill was installed for'
            )
          targetsToStage.push({ entry, record })
        }

        if (request.action === 'update') {
          for (const { entry, record } of targetsToStage) {
            const name = record.name
            const previewed = preview!.skills.find((skill) => skill.name === name)
            if (!previewed) throw new SkillError('conflict', `${name} is not in this source`)
            const modified = entry.digest !== record.digest
            const resolution: SkillConflictChoice | undefined = modified
              ? request.onConflict
              : undefined
            if (modified)
              conflicts.push({
                path: entry.realPath,
                entryId: entry.id,
                kind: 'modified',
                reason: 'Changed on disk since ADEA installed it',
                choices: ['keep-local', 'replace', 'side-by-side'],
              })
            if (modified && (!resolution || resolution === 'keep-local')) {
              skills.push({
                name,
                targetPath: entry.realPath,
                ...(entry.digest ? { currentDigest: entry.digest } : {}),
                hasScripts: previewed.hasScripts,
                license: previewed.license,
              })
              continue
            }
            const sideBySide = resolution === 'side-by-side'
            const newName = sideBySide
              ? `${name}-${(preview!.commit ?? previewed.digest).slice(0, 7)}`
              : name
            const { staging: dir, staged } = await stageSkills(
              request.previewId!,
              [name],
              sideBySide ? { [name]: newName } : undefined,
              signal
            )
            if (staging) await rm(staging, { recursive: true, force: true }).catch(() => {})
            staging = dir
            const stagedPath = staged.get(newName) ?? staged.get(name)
            if (!stagedPath) throw new SkillError('upstream', `${name} was not staged`)
            const checked = await readStagedSkill(stagedPath, newName)
            const digest = skillDigest(checked.files)
            if (!sideBySide && digest === entry.digest) {
              skills.push({
                name,
                targetPath: entry.realPath,
                currentDigest: entry.digest,
                hasScripts: checked.hasScripts,
                license: previewed.license,
              })
              continue
            }
            const target = sideBySide
              ? await confine(join(dirname(record.targetPath), skillFolderName(newName)))
              : record.targetPath
            if (sideBySide && (await exists(target)))
              conflicts.push({
                path: target,
                kind: 'collision',
                reason: 'Something is already in the folder for the new copy',
                choices: [],
              })
            steps.push({
              kind: 'place',
              skill: newName,
              path: target,
              files: checked.files,
              digest,
              ...(sideBySide ? {} : { replaces: entry.digest! }),
            })
            const newLinks = sideBySide
              ? await Promise.all(
                  record.links.map(async (link) => ({
                    harness: link.harness,
                    path: await confine(join(dirname(link.path), skillFolderName(newName))),
                  }))
                )
              : record.links
            if (sideBySide)
              for (const link of newLinks) {
                if (await exists(link.path))
                  conflicts.push({
                    path: link.path,
                    kind: 'collision',
                    reason: `${HARNESS_LABELS[link.harness]} already has a skill here`,
                    choices: [],
                  })
                steps.push({ kind: 'link', skill: newName, path: link.path, target })
              }
            if (checked.hasScripts)
              warnings.push(`${name} includes scripts. ADEA never runs them; a harness may.`)
            if (sideBySide) warnings.push(`Both copies stay visible: ${name} and ${newName}`)
            const lockDigest =
              lockKind === 'global' && preview!.source.type === 'github'
                ? gitTreeDigest(checked.files)
                : digest
            locks.push({
              path: lockPath,
              kind: lockKind,
              name: newName,
              entry: { source: lockSourceFor(preview!, previewed.path), digest: lockDigest },
            })
            skills.push({
              name: newName,
              targetPath: target,
              digest,
              ...(entry.digest ? { currentDigest: entry.digest } : {}),
              hasScripts: checked.hasScripts,
              license: previewed.license,
            })
            const source = preview!.source
            chain((current) => {
              const next: ManagedSkillRecord = {
                ...record,
                id: sideBySide ? randomUUID() : record.id,
                name: newName,
                targetPath: target,
                links: newLinks,
                digest,
                source: {
                  input: source.input,
                  type: source.type,
                  url: source.url,
                  ...(source.ref ? { ref: source.ref } : {}),
                  ...(source.commit ? { commit: source.commit } : {}),
                  ...(previewed.path ? { skillPath: previewed.path } : {}),
                },
                license: previewed.license,
                installedAt: sideBySide ? at : record.installedAt,
                updatedAt: at,
              }
              return sideBySide
                ? [...current, next]
                : current.map((item) => (item.id === record.id ? next : item))
            })
          }
        } else {
          // Remove.
          for (const { entry, record } of targetsToStage) {
            if (entry.digest !== record.digest) {
              conflicts.push({
                path: entry.realPath,
                entryId: entry.id,
                kind: 'modified',
                reason: 'Changed on disk since ADEA installed it, so ADEA leaves it',
                choices: [],
              })
              continue
            }
            const remaining = record.harnesses.filter((harness) => !harnesses.includes(harness))
            const linked = new Set(record.links.map((link) => link.harness))
            const servedByTarget = record.harnesses.filter((harness) => !linked.has(harness))
            const removedDirect = servedByTarget.filter((harness) => harnesses.includes(harness))
            if (remaining.length > 0 && removedDirect.length > 0) {
              const names = (list: readonly SkillHarness[]) =>
                list.map((harness) => HARNESS_LABELS[harness]).join(' and ')
              // The folder itself goes with these harnesses, and the others still use it, directly
              // or through a link to it.
              conflicts.push({
                path: entry.realPath,
                entryId: entry.id,
                kind: 'shared',
                reason: `${names(removedDirect)} ${removedDirect.length === 1 ? 'reads' : 'read'} the folder ${names(remaining)} also ${remaining.length === 1 ? 'uses' : 'use'}; remove them together`,
                choices: [],
              })
              continue
            }
            const ours = new Set([record.targetPath, ...record.links.map((link) => link.path)])
            // A sighting reached through a linked parent folder is still ours.
            const located = await Promise.all(
              entry.linkPaths.map((path) => realLocation(path).catch(() => path))
            )
            const outside = located.filter((path) => !ours.has(path))
            const unlinking = record.links.filter((link) => harnesses.includes(link.harness))
            for (const link of unlinking)
              if ((await linkTarget(link.path)) === record.targetPath)
                steps.push({
                  kind: 'unlink',
                  skill: record.name,
                  path: link.path,
                  target: record.targetPath,
                })
            const deleting = remaining.length === 0 && outside.length === 0
            if (deleting) {
              steps.push({
                kind: 'delete',
                skill: record.name,
                path: record.targetPath,
                digest: record.digest,
              })
              const recordLock = record.scope === 'project' ? 'project' : 'global'
              const treeId =
                recordLock === 'global' && record.source.type === 'github'
                  ? await folderTreeId(record.targetPath)
                  : undefined
              locks.push({
                path: record.lockPath,
                kind: recordLock,
                name: record.name,
                onlyIfDigest: treeId ? [record.digest, treeId] : [record.digest],
              })
            } else if (remaining.length === 0)
              warnings.push(`Kept ${record.targetPath}: other links still use it`)
            skills.push({
              name: record.name,
              targetPath: record.targetPath,
              currentDigest: record.digest,
              hasScripts: false,
              ...(record.license ? { license: record.license } : {}),
            })
            chain((current) =>
              remaining.length === 0
                ? current.filter((item) => item.id !== record.id)
                : current.map((item) =>
                    item.id === record.id
                      ? {
                          ...item,
                          harnesses: remaining,
                          links: item.links.filter((link) => !harnesses.includes(link.harness)),
                          updatedAt: at,
                        }
                      : item
                  )
            )
          }
        }
      }
    } catch (error) {
      if (staging) await rm(staging, { recursive: true, force: true }).catch(() => {})
      if (signal?.aborted) throw new SkillError('cancelled', 'cancelled')
      throw error
    }

    const lockSnapshots = [lockSnapshot]
    for (const change of locks)
      if (!lockSnapshots.some((item) => item.path === change.path))
        lockSnapshots.push(await snapshotLock(change.path, change.kind))
    const writes: SkillPlanWrite[] = steps.flatMap((step): SkillPlanWrite[] =>
      step.kind === 'verify'
        ? []
        : step.kind === 'place'
          ? [{ path: step.path, kind: step.replaces ? 'replace' : 'create', skill: step.skill }]
          : step.kind === 'link'
            ? [{ path: step.path, kind: 'link', skill: step.skill, target: step.target }]
            : step.kind === 'unlink'
              ? [{ path: step.path, kind: 'delete', skill: step.skill, target: step.target }]
              : [{ path: step.path, kind: 'delete', skill: step.skill }]
    )
    // Adopt writes only ADEA's own record; the plan still names the file.
    if (steps.some((step) => step.kind === 'verify')) {
      const file = skillManifestFile(input.dataDir)
      writes.push({ path: file, kind: (await exists(file)) ? 'replace' : 'create' })
    }
    for (const lock of lockSnapshots) {
      const changes = locks.filter((change) => change.path === lock.path)
      // A removal never creates a lock; with none on disk there is nothing to change.
      if (changes.length === 0 || (lock.raw === undefined && changes.every((c) => !c.entry)))
        continue
      writes.push({ path: lock.path, kind: lock.raw === undefined ? 'create' : 'replace' })
    }
    for (const warning of preview?.warnings ?? []) warnings.push(`Source: ${warning}`)
    // Pi loads project skills only for a trusted project (checked with Pi 1.6.1), so a project
    // install that Pi reads is not visible to Pi until the project is trusted there.
    if (
      scope === 'project' &&
      request.action !== 'remove' &&
      (harnesses.includes('pi') || alsoVisible.has('pi'))
    )
      warnings.push('Pi reads project skills only after you trust this project in Pi (/trust).')

    const blocked = conflicts.some(
      (conflict) =>
        conflict.choices.length === 0 ||
        (conflict.kind === 'modified' && request.onConflict === undefined)
    )
    const planId = randomUUID()
    const expiresAt = Math.min(
      now() + PLAN_TTL_MS,
      preview ? Date.parse(preview.expiresAt) : Number.POSITIVE_INFINITY
    )
    const result: SkillPlan = {
      planId,
      action: request.action,
      ...(preview ? { previewId: preview.previewId } : {}),
      ...(preview
        ? {
            source: {
              input: preview.source.input,
              type: preview.source.type,
              ...(preview.commit ? { commit: preview.commit } : {}),
            },
          }
        : {}),
      scope,
      ...(projectRoot ? { projectRoot } : {}),
      harnesses,
      alsoVisibleTo: [...alsoVisible].toSorted(),
      skills,
      writes,
      conflicts,
      ...(request.onConflict && conflicts.some((conflict) => conflict.kind === 'modified')
        ? { resolution: request.onConflict }
        : {}),
      reloadRequired: steps.some((step) => step.kind !== 'verify')
        ? [...new Set([...harnesses, ...alsoVisible])].toSorted()
        : [],
      warnings: warnings.slice(0, 256).map((warning) => warning.slice(0, 512)),
      expiresAt: new Date(expiresAt).toISOString(),
    }
    while (plans.size >= PLANS_MAX) await release(plans.keys().next().value!)
    const timer = setTimeout(() => void release(planId), Math.max(0, expiresAt - now()))
    timer.unref?.()
    plans.set(planId, {
      plan: result,
      steps,
      locks,
      lockSnapshots,
      manifestAtPlan,
      records: recordChange,
      ...(staging ? { staging } : {}),
      expiresAt,
      blocked,
      timer,
    })
    return result
  }

  // ─── Apply ─────────────────────────────────────────────────────────────────

  /** Every step's precondition, checked again right before the first write. */
  async function stillAsPlanned(held: HeldPlan): Promise<string | undefined> {
    for (const step of held.steps) {
      // A parent folder swapped for a link since the plan would move the write elsewhere.
      if ((await realLocation(step.path).catch(() => undefined)) !== step.path) return step.path
      if (step.kind === 'place') {
        if (step.replaces) {
          if ((await folderDigest(step.path)) !== step.replaces) return step.path
        } else if (await exists(step.path)) return step.path
      } else if (step.kind === 'link') {
        if (await exists(step.path)) return step.path
      } else if (step.kind === 'unlink') {
        if ((await linkTarget(step.path)) !== step.target) return step.path
        // `delete` and `verify` both need the folder to hold the planned bytes.
      } else if ((await folderDigest(step.path)) !== step.digest) return step.path
    }
    for (const snapshot of held.lockSnapshots)
      if (!(await lockUnchanged(snapshot))) return snapshot.path
    if (JSON.stringify(loadRecords()) !== held.manifestAtPlan) return 'manifest'
    return undefined
  }

  function journalFor(planId: string) {
    return createJsonlJournal<JournalLine>({
      file: join(journalDir, `${planId}.jsonl`),
      format: 'adea-skills-apply',
      version: 1,
      label: 'skills apply journal',
      decode: decodeJournalLine,
    })
  }

  /**
   * Undoes journal lines, newest first. Returns the lines it could not undo. Each undo acts
   * only on what this apply wrote: a folder, manifest or lock changed since (by the person, another
   * tool, or a later apply before a left-over journal is recovered) is left as it is and reported.
   */
  async function rollback(lines: readonly JournalLine[]): Promise<JournalLine[]> {
    const failed: JournalLine[] = []
    const changed = () => new Error('changed since this apply; left as it is')
    for (const line of lines.toReversed()) {
      try {
        if (line.t === 'place') {
          await rm(line.tmp, { recursive: true, force: true })
          if (line.backup) {
            if (await exists(line.backup)) {
              if ((await exists(line.path)) && (await folderDigest(line.path)) !== line.digest)
                throw changed()
              await rm(line.path, { recursive: true, force: true })
              await rename(line.backup, line.path)
            }
          } else if ((await folderDigest(line.path)) === line.digest)
            // Only the folder this apply wrote; anything else that appeared there is not ADEA's.
            await rm(line.path, { recursive: true, force: true })
        } else if (line.t === 'link') {
          if ((await linkTarget(line.path)) === line.target) await unlink(line.path)
        } else if (line.t === 'unlink') {
          if (!(await exists(line.path)))
            await symlink(relative(dirname(line.path), line.target), line.path)
        } else if (line.t === 'delete') {
          if ((await exists(line.backup)) && !(await exists(line.path)))
            await rename(line.backup, line.path)
        } else if (line.t === 'mkdir') {
          await rmdir(line.path).catch(() => {})
        } else if (line.t === 'manifest') {
          const current = JSON.stringify(loadRecords())
          if (current === JSON.stringify(line.previous)) continue
          if (line.next !== undefined && current !== JSON.stringify(line.next)) throw changed()
          saveRecords(line.previous)
        } else if (line.t === 'lock') {
          if (line.tmp) await rm(line.tmp, { force: true })
          const restore = async () => {
            const current = await readFile(line.path, 'utf8').catch(() => undefined)
            const previous = line.previous ?? undefined
            if (current === previous) return
            if (line.next !== undefined && current !== line.next) throw changed()
            await restoreLock({ path: line.path, kind: 'project', raw: previous })
          }
          // The project lock is checked and restored under upstream's mutex, as it is written.
          if (basename(line.path) === PROJECT_LOCK_FILE) await withLockMutex(line.path, restore)
          else await restore()
        } else if (line.t === 'staging') {
          await rm(line.path, { recursive: true, force: true })
        }
      } catch {
        failed.unshift(line)
      }
    }
    return failed
  }

  /**
   * After a rollback: the journal goes, or keeps only what is still to undo. A line already undone
   * must not run again at the next start, when it would remove a skill installed again since.
   */
  function settleJournal(
    planId: string,
    lines: readonly JournalLine[],
    left: readonly JournalLine[]
  ) {
    if (left.length === 0) return unlinkJournal(planId)
    // The folders made are kept too: removing one does nothing while it holds anything.
    const kept = lines.filter((line) => line.t === 'mkdir' || left.includes(line))
    try {
      journalFor(planId).rewrite(kept.map((line) => JSON.stringify(line)))
    } catch {
      // A full disk: the whole journal stays, as after a crash.
    }
  }

  /** After a commit: drops what was renamed aside, the work folders and the staging folder. */
  async function finish(lines: readonly JournalLine[]) {
    for (const line of lines) {
      if ((line.t === 'place' || line.t === 'delete') && line.backup)
        await rm(line.backup, { recursive: true, force: true }).catch(() => {})
      if (line.t === 'staging')
        await rm(line.path, { recursive: true, force: true }).catch(() => {})
    }
    for (const line of lines) {
      if (line.t === 'mkdir' && basename(line.path).startsWith(WORK_DIR_PREFIX))
        await rmdir(line.path).catch(() => {})
    }
  }

  async function ensureDir(dir: string, log: (line: JournalLine) => void) {
    const missing: string[] = []
    let current = dir
    while (!(await exists(current))) {
      missing.push(current)
      const parent = dirname(current)
      if (parent === current) break
      current = parent
    }
    for (const path of missing.toReversed()) {
      log({ t: 'mkdir', path })
      await mkdir(path)
    }
  }

  async function applyHeld(held: HeldPlan, signal?: AbortSignal): Promise<SkillReceipt> {
    const planId = held.plan.planId
    const changed = await stillAsPlanned(held)
    if (changed)
      throw new SkillError('stale-plan', `${changed} changed since the plan; plan it again`)
    await mkdir(journalDir, { recursive: true, mode: 0o700 })
    const journal = journalFor(planId)
    // A new journal: its header is written (and synced) before the first step.
    journal.rewrite([])
    const lines: JournalLine[] = []
    const log = (line: JournalLine) => {
      journal.append(JSON.stringify(line))
      lines.push(line)
    }
    const written: string[] = []
    const removed: string[] = []
    let manifestWritten = false
    let lockWritten = false
    const tag = planId.slice(0, 8)
    // New and replaced copies wait beside the harness skills folder, not in it, so no harness
    // started during an apply (or after a rollback that could not finish) sees a second copy.
    const workDirs = new Set<string>()
    const workDir = async (path: string) => {
      const dir = join(dirname(dirname(path)), `${WORK_DIR_PREFIX}${tag}`)
      if (!workDirs.has(dir)) {
        log({ t: 'mkdir', path: dir })
        await mkdir(dir)
        workDirs.add(dir)
      }
      return dir
    }
    const step = async (name: NonNullable<SkillLifecycleHooks['interruptAt']>) => {
      if (signal?.aborted) throw new SkillError('cancelled', 'cancelled')
      if (input.hooks?.interruptAt === name) throw new Interrupted()
      await input.hooks?.beforeStep?.(name)
    }
    try {
      if (held.staging) log({ t: 'staging', path: held.staging })
      for (const item of held.steps) {
        if (item.kind === 'place') {
          await step('place')
          await ensureDir(dirname(item.path), log)
          const work = await workDir(item.path)
          const tmp = join(work, `${basename(item.path)}.new`)
          const backup = item.replaces ? join(work, `${basename(item.path)}.old`) : undefined
          log({
            t: 'place',
            path: item.path,
            tmp,
            digest: item.digest,
            ...(backup ? { backup } : {}),
          })
          await writeSkillFiles(tmp, item.files)
          if ((await folderDigest(tmp)) !== item.digest)
            throw new SkillError('unsafe-path', `${item.skill} did not copy exactly`)
          if (backup) await rename(item.path, backup)
          else if (await exists(item.path))
            throw new SkillError('stale-plan', `${item.path} appeared during apply`)
          await rename(tmp, item.path)
          written.push(item.path)
        } else if (item.kind === 'link') {
          await step('link')
          await ensureDir(dirname(item.path), log)
          log({ t: 'link', path: item.path, target: item.target })
          await symlink(relative(dirname(item.path), item.target), item.path)
          written.push(item.path)
        } else if (item.kind === 'unlink') {
          await step('unlink')
          log({ t: 'unlink', path: item.path, target: item.target })
          if ((await linkTarget(item.path)) !== item.target)
            throw new SkillError('stale-plan', `${item.path} changed during apply`)
          await unlink(item.path)
          removed.push(item.path)
        } else if (item.kind === 'verify') {
          // Checked in stillAsPlanned; nothing to write.
          continue
        } else {
          await step('delete')
          const backup = join(await workDir(item.path), `${basename(item.path)}.old`)
          log({ t: 'delete', path: item.path, backup })
          await rename(item.path, backup)
          removed.push(item.path)
        }
      }
      await step('manifest')
      const previous = loadRecords()
      const next = held.records(previous)
      log({ t: 'manifest', previous, next })
      saveRecords(next)
      manifestWritten = true
      for (const change of held.locks) {
        await step('lock')
        const write = async () => {
          const snapshot = await snapshotLock(change.path, change.kind)
          if (change.onlyIfDigest && snapshot.raw !== undefined) {
            const recorded = (
              JSON.parse(snapshot.raw) as { skills: Record<string, Record<string, unknown>> }
            ).skills[change.name]
            const hash = recorded?.computedHash ?? recorded?.skillFolderHash
            // A lock entry someone else rewrote is theirs; it stays.
            if (!recorded || typeof hash !== 'string' || !change.onlyIfDigest.includes(hash)) return
          }
          if (change.onlyIfDigest && snapshot.raw === undefined) return
          const text = lockTextWith({
            kind: change.kind,
            path: change.path,
            raw: snapshot.raw,
            name: change.name,
            ...(change.entry ? { entry: change.entry } : {}),
            now: new Date(now()).toISOString(),
          })
          const tmp = temporaryFor(change.path)
          log({ t: 'lock', path: change.path, tmp, previous: snapshot.raw ?? null, next: text })
          await writeFileAtomic(change.path, text, tmp)
          lockWritten = true
        }
        if (change.kind === 'project') await withLockMutex(change.path, write)
        else await write()
      }
      await step('commit')
      log({ t: 'commit' })
    } catch (error) {
      if (error instanceof Interrupted)
        return {
          status: 'partial',
          written,
          removed,
          lockWritten,
          manifestWritten,
          failures: [
            {
              path: join(journalDir, `${planId}.jsonl`),
              code: 'cancelled',
              message: 'interrupted before commit; ADEA restores it on next start',
            },
          ],
        }
      const failure = error instanceof SkillError ? error : undefined
      const code = failure?.code ?? (signal?.aborted ? 'cancelled' : 'upstream')
      const message =
        (error instanceof Error ? error.message : String(error)).slice(0, 512) || 'apply failed'
      const remaining = await rollback(lines)
      settleJournal(planId, lines, remaining)
      const left = remaining.map(linePath)
      return left.length === 0
        ? {
            status: 'rolled-back',
            written: [],
            removed: [],
            lockWritten: false,
            manifestWritten: false,
            failures: [{ path: lastPath(lines) ?? planId, code, message }],
          }
        : {
            status: 'partial',
            written: written.filter((path) => left.includes(path)),
            removed: removed.filter((path) => left.includes(path)),
            lockWritten,
            manifestWritten,
            failures: [
              { path: lastPath(lines) ?? planId, code, message },
              ...left.map((path) => ({
                path,
                code: 'upstream' as const,
                message: 'could not be restored',
              })),
            ].slice(0, 256),
          }
    }
    await finish(lines)
    unlinkJournal(planId)
    return { status: 'applied', written, removed, lockWritten, manifestWritten, failures: [] }
  }

  function unlinkJournal(planId: string) {
    try {
      unlinkSync(join(journalDir, `${planId}.jsonl`))
    } catch {
      // Already gone.
    }
  }

  async function apply(planId: string, signal?: AbortSignal): Promise<SkillReceipt> {
    const run = async () => {
      const held = plans.get(planId)
      if (!held || held.expiresAt <= now())
        throw new SkillError('stale-plan', 'the plan expired; plan it again')
      if (held.blocked)
        throw new SkillError('conflict', 'resolve the conflicts in the plan before applying it')
      plans.delete(planId)
      clearTimeout(held.timer)
      try {
        return await applyHeld(held, signal)
      } finally {
        if (held.staging) await rm(held.staging, { recursive: true, force: true }).catch(() => {})
      }
    }
    // One apply at a time: two plans for the same folder must not interleave.
    const result = queue.then(run, run)
    queue = result.catch(() => {})
    return result
  }

  async function recover() {
    let names: string[]
    try {
      names = readdirSync(journalDir).filter((name) => name.endsWith('.jsonl'))
    } catch {
      return { rolledBack: 0, finished: 0, failed: [] }
    }
    let rolledBack = 0
    let finished = 0
    const failed: string[] = []
    for (const name of names) {
      const planId = basename(name, '.jsonl')
      try {
        const read = journalFor(planId).refresh()
        const lines = read.kind === 'reload' || read.kind === 'tail' ? [...read.lines] : []
        if (lines.some((line) => line.t === 'commit')) {
          await finish(lines)
          finished += 1
        } else {
          const left = await rollback(lines)
          settleJournal(planId, lines, left)
          if (left.length > 0) {
            failed.push(...left.map(linePath))
            continue
          }
          rolledBack += 1
        }
        unlinkJournal(planId)
      } catch {
        failed.push(join(journalDir, name))
      }
    }
    return { rolledBack, finished, failed }
  }

  return {
    plan,
    apply,
    recover,
    isManaged(realPath) {
      try {
        return (cachedRecords ?? loadRecords()).some((record) => record.targetPath === realPath)
      } catch {
        return false
      }
    },
    managedHarnesses(realPath) {
      try {
        return (cachedRecords ?? loadRecords()).find((record) => record.targetPath === realPath)
          ?.harnesses
      } catch {
        return undefined
      }
    },
    records: () => cachedRecords ?? loadRecords(),
    async disposeAll() {
      await Promise.all([...plans.keys()].map(release))
    },
  }
}

class Interrupted extends Error {
  constructor() {
    super('interrupted')
    this.name = 'Interrupted'
  }
}

const linePath = (line: JournalLine) => ('path' in line ? line.path : 'manifest')

function lastPath(lines: readonly JournalLine[]): string | undefined {
  for (const line of lines.toReversed()) if ('path' in line) return line.path
  return undefined
}
