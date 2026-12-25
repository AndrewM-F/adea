// Machine-wide janitor authority (owner follow-up #3): the stateful half of
// the janitor over the pure model — the scan cache, lazy bounded sizing, and
// the explicit plan/commit cleanup pair.
//
// The safety contract lives in the model's header; this module adds the
// authority mechanics: a scan bumps the observation generation a plan binds;
// the plan digests the named items' proven identities; the commit is single
// use, re-proves every identity immediately before its disposal, moves
// recoverable items into the user's Trash, and reports one typed outcome per
// item — skipped or failed items never fail the whole run silently, and a
// changed identity is never disposed.
import { ExpiringMap } from '../bounded-map'
import { closeSync, lstatSync, openSync, readdirSync, readSync, renameSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'

import type {
  JanitorCommitResult,
  JanitorItem,
  JanitorMeasurePage,
  JanitorPlan,
  JanitorScanReport,
  JanitorWorktreeChanges,
  Scope,
} from '../../../../../../packages/types/src/dev-runtime'

import { runGit, runGitChecked } from '../worktrees/git-run'
import { createSlicedYield } from '../sliced-yield'
import {
  basenameOf,
  discoverRepositoryRoots,
  identityMatches,
  JANITOR_QUICK_CLEAN_SECTIONS,
  janitorExtraRoots,
  janitorItemId,
  janitorPathLabel,
  janitorPlanDigest,
  janitorSectionRoots,
  janitorWorktreeCandidates,
  measureBytes,
  modifiedAtOf,
  parseWorktreePorcelain,
  proveLeftoverTemp,
  provenGone,
  registeredCheckoutGuard,
  TEMP_MIN_AGE_MS,
  staleArtifactCandidates,
  trashDestinationName,
  worktreePathAllowed,
  type JanitorFs,
  type JanitorFsEntry,
  type JanitorScanEntry,
  type JanitorSectionKind,
} from './janitor-model'

/** Sections that only the repository phase fills. */
const REPOSITORY_SECTIONS: ReadonlySet<JanitorSectionKind> = new Set([
  'worktree',
  'build_artifacts',
])

export type JanitorScanPhase = 'all' | 'junk' | 'repositories' | 'stop'

const MEASURE_FRESH_MS = 15 * 60_000
const MEASURE_ITEM_BUDGET_MS = 2_000
const MEASURE_GLOBAL_BUDGET_MS = 6_000
const MEASURE_MAX_ENTRIES = 200_000
const MEASURE_MAX_DEPTH = 12
/** Time to prove shared-temp entries left over: all of them in one scan, and one
 * again right before it is removed. */
const TEMP_SCAN_BUDGET_MS = 1_500
const TEMP_COMMIT_BUDGET_MS = 2_000
const PLAN_TTL_MS = 10 * 60_000
/** The most items one plan names (the reply decoder's bound). */
const JANITOR_MAX_PLAN_ITEMS = 100
/** Per-section list bounds; their sum stays under the scan reply's 2048. */
const SECTION_MAX_ITEMS: Readonly<Record<JanitorSectionKind, number>> = {
  derived_data: 150,
  xcode: 150,
  dev_cache: 150,
  build_artifacts: 300,
  cache: 400,
  logs: 150,
  temp: 150,
  trash: 150,
  worktree: 600,
}
/** Home-wide repository search bounds. */
const SEARCH_MAX_DEPTH = 4
const SEARCH_MAX_ENTRIES = 40_000
const SEARCH_MAX_REPOSITORIES = 400
const SEARCH_BUDGET_MS = 3_000
/** `git worktree list` fan-out across the discovered repositories. */
const LIST_CONCURRENCY = 6
const LIST_BUDGET_MS = 10_000
const FACTS_CONCURRENCY = 6
const ARTIFACT_BUDGET_MS = 6_000
const ARTIFACT_PROJECT_LIMIT = 800
const POINTER_READ_BYTES = 1024

export type JanitorWorktreeFacts = Readonly<{
  changes: JanitorWorktreeChanges
  unpushedCommits?: number
}>

/** Fixed-argv, bounded, read-only: which of `relativePaths` Git ignores in
 * the project at `root`. A git failure or timeout offers nothing. */
export async function readJanitorIgnoredPaths(
  root: string,
  relativePaths: readonly string[]
): Promise<readonly string[]> {
  if (relativePaths.length === 0) return []
  const result = await runGit(['check-ignore', '--', ...relativePaths], {
    cwd: root,
    timeoutMs: 5_000,
  })
  // Exit 0: some are ignored; 1: none are; anything else is a failure.
  if (result.exitCode !== 0) return []
  // A name Git has to quote (unusual characters) never matches, so it is
  // simply not offered.
  return result.stdout.split('\n').filter((entry) => entry.length > 0)
}

/** Fixed-argv, bounded, read-only: whether the checkout holds uncommitted work
 * (tracked changes or untracked files) and how many commits on its HEAD no
 * remote-tracking ref has. A git failure or timeout reads as `unknown` /
 * absent, never as clean. */
export async function readJanitorWorktreeFacts(path: string): Promise<JanitorWorktreeFacts> {
  const [status, ahead] = await Promise.all([
    runGit(['status', '--porcelain=v1', '--untracked-files=normal', '--ignore-submodules=none'], {
      cwd: path,
      timeoutMs: 4_000,
    }).catch(() => undefined),
    runGit(['rev-list', '--count', 'HEAD', '--not', '--remotes'], {
      cwd: path,
      timeoutMs: 4_000,
    }).catch(() => undefined),
  ])
  const changes: JanitorWorktreeChanges =
    status === undefined || status.exitCode !== 0
      ? 'unknown'
      : status.stdout.trim().length > 0
        ? 'uncommitted'
        : 'clean'
  const count = ahead && ahead.exitCode === 0 ? Number.parseInt(ahead.stdout.trim(), 10) : NaN
  return {
    changes,
    ...(Number.isSafeInteger(count) && count >= 0 ? { unpushedCommits: count } : {}),
  }
}

/** Fixed-argv: drops the one stale registration at `path` (its folder is gone).
 * `git worktree prune` would drop every stale registration of the repository,
 * including the ones the person did not pick and a checkout on a drive that is
 * not mounted right now. Git itself refuses a locked entry. */
export async function pruneJanitorWorktree(root: string, path: string): Promise<void> {
  await runGitChecked(['worktree', 'remove', '--', path], { cwd: root, timeoutMs: 10_000 })
}

/** The reply decoder's text bounds: one longer text would refuse the whole list. */
const LABEL_MAX_CHARS = 256
const PATH_LABEL_MAX_CHARS = 512

/** Keeps both ends of a text that is too long for the reply. */
function shortened(text: string, max: number): string {
  if (text.length <= max) return text
  const head = Math.ceil((max - 1) / 2)
  return `${text.slice(0, head)}…${text.slice(text.length - (max - 1 - head))}`
}

type JanitorError = Readonly<{ code: string; message: string; retryable?: boolean }>

function janitorError(code: string, message: string): JanitorError {
  return { code, message, retryable: false }
}

export type CreateJanitorAuthorityInput = Readonly<{
  /** The command scope the plan binds. */
  scope: Scope
  /** Fixed-argv `git worktree list --porcelain` for one root; a failing or
   * missing git contributes no worktree items (truthful absence). */
  gitWorktreeList?(root: string): Promise<string> | string
  /** Drops one stale worktree registration of a repository, and no other. */
  gitWorktreePrune?(root: string, path: string): Promise<void> | void
  /** Lock the linked worktree's admin directory before a recoverable move. */
  gitWorktreeLock?(root: string, path: string, reason: string): Promise<void> | void
  /** Repair the moved checkout's Git pointers without removing its lock. */
  gitWorktreeRepair?(root: string, path: string): Promise<void> | void
  /** Canonical roots Adea registers, in any workspace; those keep their own
   * lifecycle, and no item may be one or hold one. */
  registeredRoots(): readonly string[]
  /** The configured scan roots; the composition defaults these to the
   * register's authorized repository roots. */
  scanRoots(): readonly string[]
  /** Folders searched (bounded, read-only) for repositories beyond the scan
   * roots, so worktrees Adea never created still surface. Absent searches
   * nothing; the composition passes the home. */
  searchRoots?(): readonly string[]
  /** Fixed-argv reads of one worktree's uncommitted work and unpushed
   * commits (`status --porcelain`, `rev-list --count HEAD --not --remotes`).
   * Absent leaves the facts unread. */
  gitWorktreeFacts?(path: string): Promise<JanitorWorktreeFacts>
  /** Fixed-argv `git check-ignore -z -- <paths>` in one project: the subset of
   * `relativePaths` Git ignores. Stale dependency and build folders are
   * offered only through this proof; absent offers none. */
  gitIgnoredPaths?(root: string, relativePaths: readonly string[]): Promise<readonly string[]>
  home?: string
  /** The shared temp root whose stale entries are offered; defaults to
   * `/private/tmp`. */
  tmpRoot?: string
  fs?: JanitorFs
  now?: () => number
  randomId?: () => string
}>

type CachedItem = Readonly<{
  entry: JanitorScanEntry
  /** Measured size state, updated by measure. */
  bytes: number | undefined
  itemState: 'discovered' | 'measuring' | 'measured' | 'stale' | 'unreadable'
  measuredAt: number | undefined
  /** A worktree's read changes/unpushed facts, filled lazily with the size. */
  facts?: JanitorWorktreeFacts
  factsAt?: number
  /** The repository root a prune item belongs to. */
  repoRoot?: string
}>

type PlanEntry = Readonly<{
  planId: string
  digest: string
  generation: number
  items: readonly CachedItem[]
  expiresAt: number
  /** Removes every item for good instead of moving it to the Trash. */
  quickClean: boolean
}>

/** The node filesystem narrowed to the janitor's read/move surface. */
const nodeJanitorFs: JanitorFs = {
  lstat(path) {
    let presented: ReturnType<typeof lstatSync>
    try {
      presented = lstatSync(path, { throwIfNoEntry: false })
    } catch {
      return undefined // Inside a folder this user may not enter.
    }
    if (!presented) return undefined
    return {
      isDirectory: presented.isDirectory(),
      isFile: presented.isFile(),
      isSymbolicLink: presented.isSymbolicLink(),
      identity: { device: String(presented.dev), inode: String(presented.ino) },
      // Allocated blocks where reported (sparse-honest), else apparent size.
      bytes:
        presented.blocks !== undefined && presented.blocks > 0
          ? presented.blocks * 512
          : presented.size,
      mtimeMs: presented.mtimeMs,
      ctimeMs: presented.ctimeMs,
    }
  },
  readdir(path) {
    return readdirSync(path)
  },
  rename(from, to) {
    renameSync(from, to)
  },
  // An emptied Trash entry can be a whole dependency tree; its removal runs off the event loop.
  removeRecursive(path) {
    return rm(path, { recursive: true, force: false })
  },
  readText(path) {
    let descriptor: number | undefined
    try {
      descriptor = openSync(path, 'r')
      const buffer = Buffer.alloc(POINTER_READ_BYTES)
      const read = readSync(descriptor, buffer, 0, POINTER_READ_BYTES, 0)
      return buffer.subarray(0, read).toString('utf8')
    } catch {
      return undefined
    } finally {
      if (descriptor !== undefined) closeSync(descriptor)
    }
  },
}

export function createJanitorAuthority(input: CreateJanitorAuthorityInput): {
  scan(phase?: JanitorScanPhase): Promise<JanitorScanReport>
  measure(ids: readonly string[]): Promise<JanitorMeasurePage>
  plan(
    body: Readonly<{
      itemIds: readonly string[]
      expectedGeneration: number
      /** Remove the items for good; every item must be quick-clean junk. */
      quickClean?: boolean
    }>
  ): Promise<JanitorPlan>
  commit(
    body: Readonly<{ planId: string; planDigest: string }>,
    resource: Readonly<{ kind: string; id: string; generation: number }>
  ): Promise<JanitorCommitResult>
} {
  const home = input.home ?? homedir()
  const fs = input.fs ?? nodeJanitorFs
  const now = input.now ?? Date.now
  const randomId = input.randomId ?? (() => randomBytes(12).toString('hex'))
  const sectionRoots = janitorSectionRoots(home)

  let items = new Map<string, CachedItem>()
  let observationGeneration = 0
  /** Phase bookkeeping: a newer junk scan supersedes older ones; the running
   * repository search can be stopped or superseded. */
  let junkToken = 0
  let junkReady = false
  let junkTruncated = false
  let repoTruncated = false
  let discoveryFacts: Readonly<{ searched: boolean; repositoriesChecked: number }> | undefined
  type RepoRun = { stopped: boolean; done: Promise<void> }
  let repoRun: RepoRun | undefined

  function toCached(entry: JanitorScanEntry, repoRoot?: string): CachedItem {
    return {
      entry,
      bytes: undefined,
      itemState: 'discovered',
      measuredAt: undefined,
      ...(repoRoot !== undefined ? { repoRoot } : {}),
    }
  }

  function toItem(cached: CachedItem): JanitorItem {
    const { entry } = cached
    const facts = entry.worktree
    const worktree =
      facts === undefined
        ? undefined
        : {
            registered: facts.registered,
            ...(facts.branchLabel !== undefined
              ? { branchLabel: shortened(facts.branchLabel, LABEL_MAX_CHARS) }
              : {}),
            ...(facts.prunableReason !== undefined
              ? { prunableReason: shortened(facts.prunableReason, LABEL_MAX_CHARS) }
              : {}),
            ...(facts.repoLabel !== undefined
              ? { repoLabel: shortened(facts.repoLabel, LABEL_MAX_CHARS) }
              : {}),
            ...(cached.facts !== undefined
              ? {
                  changes: cached.facts.changes,
                  ...(cached.facts.unpushedCommits !== undefined
                    ? { unpushedCommits: cached.facts.unpushedCommits }
                    : {}),
                }
              : {}),
          }
    return {
      id: entry.id,
      section: entry.section,
      label: shortened(entry.label, LABEL_MAX_CHARS),
      pathLabel: shortened(entry.pathLabel, PATH_LABEL_MAX_CHARS),
      ...(cached.bytes !== undefined ? { bytes: String(cached.bytes) } : {}),
      state: cached.itemState,
      ...(entry.modifiedAt !== undefined ? { modifiedAt: entry.modifiedAt } : {}),
      disposal: entry.disposal,
      ...(worktree !== undefined ? { worktree } : {}),
      observedAt: new Date(now()).toISOString(),
    }
  }

  function junkEntry(
    section: JanitorSectionKind,
    path: string,
    label: string,
    presented: JanitorFsEntry
  ): JanitorScanEntry {
    const modifiedAt = modifiedAtOf(presented.mtimeMs, now)
    return {
      id: janitorItemId(path),
      section,
      canonicalPath: path,
      pathLabel: janitorPathLabel(home, path),
      label,
      disposal: section === 'trash' ? 'trash_empty' : 'trash',
      identity: presented.identity,
      ...(modifiedAt ? { modifiedAt } : {}),
      isDirectory: presented.isDirectory,
      worktree: undefined,
    }
  }

  /** Refuses a checkout Adea uses and any folder that holds one. Read again
   * at every commit: a session may have started there since the scan. */
  function checkoutGuard() {
    return registeredCheckoutGuard(fs, [...input.registeredRoots(), ...input.scanRoots()])
  }

  /** A bounded per-section collector for one scan phase. */
  function collector(): {
    next: Map<string, CachedItem>
    admit(entry: JanitorScanEntry, repoRoot?: string): void
    truncated(): boolean
    markTruncated(): void
  } {
    const next = new Map<string, CachedItem>()
    const counts = new Map<JanitorSectionKind, number>()
    let full = false
    return {
      next,
      /** Admits one item, bounded per section; a full section reports
       * truncation instead of silently dropping the rest. */
      admit(entry, repoRoot) {
        const count = counts.get(entry.section) ?? 0
        if (count >= SECTION_MAX_ITEMS[entry.section]) {
          full = true
          return
        }
        if (next.has(entry.id)) return
        counts.set(entry.section, count + 1)
        next.set(entry.id, toCached(entry, repoRoot))
      },
      truncated: () => full,
      markTruncated() {
        full = true
      },
    }
  }

  function report(): JanitorScanReport {
    return {
      items: [...items.values()].map(toItem),
      observationGeneration,
      ...(discoveryFacts !== undefined
        ? {
            discovery: {
              repositoriesChecked: discoveryFacts.repositoriesChecked,
              truncated: junkTruncated || repoTruncated,
            },
          }
        : {}),
      observedAt: new Date(now()).toISOString(),
    }
  }

  /** Phase one: the fixed junk locations. Fast, so the sheet can show the
   * first results immediately; a newer scan supersedes it. */
  async function scanJunk(): Promise<JanitorScanReport> {
    junkToken += 1
    const token = junkToken
    // A fresh scan supersedes any repository search still running.
    repoRun = undefined
    const yieldNow = createSlicedYield(now)
    const collected = collector()
    const holdsCheckout = checkoutGuard()
    const admit = (
      section: JanitorSectionKind,
      path: string,
      label: string,
      presented: JanitorFsEntry
    ): void => {
      if (!holdsCheckout(path, presented))
        collected.admit(junkEntry(section, path, label, presented))
    }

    // The four primary junk roots: first-level entries only, symlinks and
    // non-directories skipped except in the Trash, where files are junk too.
    for (const [section, root] of Object.entries(sectionRoots) as readonly [
      Exclude<JanitorSectionKind, 'worktree' | 'xcode' | 'dev_cache' | 'temp'>,
      string,
    ][]) {
      const rootEntry = fs.lstat(root)
      if (!rootEntry || rootEntry.isSymbolicLink || !rootEntry.isDirectory) continue
      let names: readonly string[]
      try {
        names = fs.readdir(root)
      } catch {
        continue
      }
      for (const name of names) {
        await yieldNow()
        if (name.startsWith('.adea-')) continue // Adea's own quarantine trash.
        const path = join(root, name)
        const presented = fs.lstat(path)
        if (!presented || presented.isSymbolicLink) continue
        if (!presented.isDirectory && section !== 'trash') continue
        // Another disk mounted here: its contents are nobody's junk.
        if (presented.identity.device !== rootEntry.identity.device) continue
        admit(section, path, name, presented)
      }
    }

    // The fixed developer-tool, Xcode, and shared-temp locations.
    const tempDeadline = now() + TEMP_SCAN_BUDGET_MS
    for (const extra of janitorExtraRoots(home, input.tmpRoot)) {
      const rootEntry = fs.lstat(extra.root)
      if (!rootEntry || rootEntry.isSymbolicLink || !rootEntry.isDirectory) continue
      if (extra.mode === 'self') {
        admit(extra.section, extra.root, extra.label, rootEntry)
        continue
      }
      let names: readonly string[]
      try {
        names = fs.readdir(extra.root)
      } catch {
        continue
      }
      for (const name of names) {
        await yieldNow()
        if (name.startsWith('.adea-')) continue
        if (extra.skipPrefixes?.some((prefix) => name.startsWith(prefix))) continue
        const path = join(extra.root, name)
        const presented = fs.lstat(path)
        if (!presented || presented.isSymbolicLink) continue
        if (!presented.isDirectory && extra.section !== 'temp') continue
        // Another disk mounted here: its contents are nobody's cache.
        if (presented.identity.device !== rootEntry.identity.device) continue
        if (extra.minAgeMs !== undefined) {
          const since = now() - extra.minAgeMs
          if (presented.mtimeMs > since) continue
          const proof = await proveLeftoverTemp(fs, path, since, tempDeadline, now, { yieldNow })
          if (proof === 'unproven') collected.markTruncated()
          if (proof !== 'leftover') continue
        }
        admit(
          extra.section,
          path,
          extra.section === 'temp' ? name : `${extra.label} · ${name}`,
          presented
        )
      }
    }

    if (token !== junkToken) return report() // Superseded: apply nothing.
    items = collected.next
    junkTruncated = collected.truncated()
    repoTruncated = false
    discoveryFacts = undefined
    junkReady = true
    observationGeneration += 1
    return report()
  }

  /** Phase two: repositories, worktrees and stale folders. Cooperative and
   * cancellable; the observation generation does not change, so a plan made
   * from phase-one items stays valid while this phase streams in. */
  async function scanRepositories(): Promise<JanitorScanReport> {
    const run: RepoRun = { stopped: false, done: Promise.resolve() }
    repoRun = run
    const yieldNow = createSlicedYield(now)
    const aborted = (): boolean => repoRun !== run || run.stopped
    const collected = collector()
    const admit = (entry: JanitorScanEntry, repoRoot?: string): void =>
      collected.admit(entry, repoRoot)
    let truncated = false
    let repositoriesChecked = 0
    let searched = false
    run.done = (async () => {
      // Worktree discovery. Repositories come from the configured scan roots
      // plus a bounded read-only search of the home, so a worktree surfaces
      // wherever it lives and whoever made it; each repository then lists its
      // own worktrees through fixed-argv git (the primary checkout, Adea's
      // registered roots, and locked worktrees are never candidates).
      /** Project folders whose stale dependency/build folders are examined. */
      const projects = new Set<string>()
      if (input.gitWorktreeList) {
        const repositories = new Set(input.scanRoots())
        if (input.searchRoots) {
          searched = true
          const discovered = await discoverRepositoryRoots(
            fs,
            home,
            input.searchRoots(),
            {
              maxDepth: SEARCH_MAX_DEPTH,
              maxEntries: SEARCH_MAX_ENTRIES,
              maxRepositories: SEARCH_MAX_REPOSITORIES,
              deadlineMs: now() + SEARCH_BUDGET_MS,
            },
            now,
            { yieldNow, aborted }
          )
          if (discovered.truncated) truncated = true
          for (const root of discovered.repositories) repositories.add(root)
        }
        const roots = [...repositories].toSorted()
        const listings = new Map<string, string>()
        const listDeadline = now() + LIST_BUDGET_MS
        let cursor = 0
        await Promise.all(
          Array.from({ length: Math.min(LIST_CONCURRENCY, roots.length) }, async () => {
            while (cursor < roots.length) {
              if (aborted()) {
                truncated = true
                return
              }
              if (now() > listDeadline) {
                truncated = true
                return
              }
              const root = roots[cursor] as string
              cursor += 1
              try {
                listings.set(
                  root,
                  await (input.gitWorktreeList as (r: string) => Promise<string>)(root)
                )
              } catch {
                // A non-repository root contributes no worktree items.
              }
            }
          })
        )
        repositoriesChecked = listings.size
        const registered = input.registeredRoots()
        const holdsCheckout = checkoutGuard()
        for (const root of roots) {
          await yieldNow()
          const stdout = listings.get(root)
          if (stdout === undefined) continue
          if (!registered.includes(root)) projects.add(root)
          const candidates = janitorWorktreeCandidates({
            entries: parseWorktreePorcelain(stdout),
            root,
            registeredRoots: registered,
            home,
          })
          for (const candidate of candidates) {
            await yieldNow()
            if (!worktreePathAllowed(home, candidate.canonicalPath)) continue
            const presented = fs.lstat(candidate.canonicalPath)
            if (holdsCheckout(candidate.canonicalPath, presented)) continue
            if (candidate.disposal === 'trash') {
              // A healthy unregistered worktree is a move-to-Trash candidate:
              // a real directory carrying a `.git` pointer file. Anything else
              // Git happens to list is not offered.
              if (!presented || presented.isSymbolicLink || !presented.isDirectory) continue
              const pointer = fs.lstat(`${candidate.canonicalPath}/.git`)
              if (!pointer || pointer.isSymbolicLink || !pointer.isFile) continue
              projects.add(candidate.canonicalPath)
            } else if (!presented && !provenGone(fs, candidate.canonicalPath)) {
              // Git calls a worktree it may not look at gone, too.
              continue
            }
            const modifiedAt = presented ? modifiedAtOf(presented.mtimeMs, now) : undefined
            admit(
              {
                id: janitorItemId(candidate.canonicalPath),
                section: 'worktree',
                canonicalPath: candidate.canonicalPath,
                pathLabel: candidate.pathLabel,
                label: candidate.label,
                disposal: candidate.disposal,
                identity: presented?.identity ?? { device: 'missing', inode: 'missing' },
                ...(modifiedAt ? { modifiedAt } : {}),
                isDirectory: presented?.isDirectory ?? false,
                worktree: {
                  registered: false,
                  repoLabel: candidate.repoLabel,
                  ...(candidate.branchLabel !== undefined
                    ? { branchLabel: candidate.branchLabel }
                    : {}),
                  ...(candidate.prunableReason !== undefined
                    ? { prunableReason: candidate.prunableReason }
                    : {}),
                },
              },
              root
            )
          }
        }
      }

      // Stale dependency and build-output folders of every project the search
      // reached: primary checkouts and unregistered worktrees (Adea's registered
      // roots keep their own lifecycle). A folder is offered only when it is old
      // (and so is its project's activity) and Git proves it ignored.
      if (input.gitIgnoredPaths && projects.size > 0) {
        const ignored = input.gitIgnoredPaths
        const queue = [...projects].toSorted().slice(0, ARTIFACT_PROJECT_LIMIT)
        if (projects.size > ARTIFACT_PROJECT_LIMIT) truncated = true
        const artifactDeadline = now() + ARTIFACT_BUDGET_MS
        const holdsCheckout = checkoutGuard()
        let artifactCursor = 0
        await Promise.all(
          Array.from({ length: Math.min(LIST_CONCURRENCY, queue.length) }, async () => {
            while (artifactCursor < queue.length) {
              if (aborted() || now() > artifactDeadline) {
                truncated = true
                return
              }
              const root = queue[artifactCursor] as string
              artifactCursor += 1
              await yieldNow()
              const candidates = staleArtifactCandidates(fs, root, now)
              if (candidates.length === 0) continue
              let proven: readonly string[]
              try {
                proven = await ignored(
                  root,
                  candidates.map((candidate) => candidate.relativePath)
                )
              } catch {
                continue // Unproven is never offered.
              }
              const provenSet = new Set(proven)
              const parts = root.split('/').filter((part) => part.length > 0)
              const project = parts.slice(-2).join('/')
              for (const candidate of candidates) {
                if (!provenSet.has(candidate.relativePath)) continue
                if (holdsCheckout(candidate.path, undefined)) continue
                const lastUsed = modifiedAtOf(candidate.lastUsedMs, now)
                admit({
                  id: janitorItemId(candidate.path),
                  section: 'build_artifacts',
                  canonicalPath: candidate.path,
                  pathLabel: janitorPathLabel(home, candidate.path),
                  label: `${project} · ${candidate.relativePath}`,
                  disposal: 'trash',
                  identity: candidate.identity,
                  ...(lastUsed ? { modifiedAt: lastUsed } : {}),
                  isDirectory: true,
                  scanMtimeMs: candidate.mtimeMs,
                })
              }
            }
          })
        )
      }
    })()
    await run.done
    if (repoRun !== run) return report() // Superseded by a newer scan: discard.
    repoRun = undefined
    items = new Map([
      ...[...items].filter(([, cached]) => !REPOSITORY_SECTIONS.has(cached.entry.section)),
      ...collected.next,
    ])
    repoTruncated = truncated || collected.truncated() || run.stopped
    discoveryFacts = { searched, repositoriesChecked }
    return report()
  }

  async function scan(phase: JanitorScanPhase = 'all'): Promise<JanitorScanReport> {
    if (phase === 'stop') {
      // Ends a running repository search; its partial results are kept and
      // reported as truncated. Nothing running reads as the current state.
      const running = repoRun
      if (running) {
        running.stopped = true
        await running.done
      }
      return report()
    }
    if (phase === 'repositories' && junkReady) return scanRepositories()
    await scanJunk()
    if (phase === 'junk') return report()
    return scanRepositories()
  }

  /** Adds measured facts to a listed item. A scan may have finished while they
   * were read: an item it dropped or listed anew keeps what that scan said. */
  function record(measured: CachedItem, facts: Partial<CachedItem>): void {
    const current = items.get(measured.entry.id)
    if (current?.entry !== measured.entry) return
    items = new Map(items).set(measured.entry.id, { ...current, ...facts })
  }

  async function measure(ids: readonly string[]): Promise<JanitorMeasurePage> {
    const deadline = now() + MEASURE_GLOBAL_BUDGET_MS
    const measureYield = createSlicedYield(now)
    const touched = new Set<string>()
    for (const id of ids) {
      const cached = items.get(id)
      if (!cached) continue // Unknown ids read as absent, never as zero.
      if (
        cached.itemState === 'measured' &&
        cached.measuredAt !== undefined &&
        now() - cached.measuredAt < MEASURE_FRESH_MS
      ) {
        touched.add(id)
        continue
      }
      if (now() > deadline) break
      const outcome = await measureBytes(
        fs,
        cached.entry.canonicalPath,
        {
          deadlineMs: Math.min(deadline, now() + MEASURE_ITEM_BUDGET_MS),
          maxEntries: MEASURE_MAX_ENTRIES,
          maxDepth: MEASURE_MAX_DEPTH,
        },
        now,
        { yieldNow: measureYield }
      )
      record(cached, {
        ...(outcome.state === 'unreadable'
          ? { bytes: undefined }
          : outcome.bytes !== undefined
            ? { bytes: outcome.bytes }
            : {}),
        itemState: outcome.state,
        measuredAt: now(),
      })
      touched.add(id)
    }

    // A worktree's uncommitted work and unpushed commits ride the same pass:
    // read lazily and bounded, so the confirmation can name what a Trash move
    // would carry away. A read that fails or runs out of time is `unknown`,
    // never `clean`.
    const readFacts = input.gitWorktreeFacts
    if (readFacts) {
      const wanted = ids.filter((id) => {
        const cached = items.get(id)
        return (
          cached !== undefined &&
          cached.entry.section === 'worktree' &&
          cached.entry.disposal === 'trash' &&
          (cached.factsAt === undefined || now() - cached.factsAt >= MEASURE_FRESH_MS)
        )
      })
      let cursor = 0
      await Promise.all(
        Array.from({ length: Math.min(FACTS_CONCURRENCY, wanted.length) }, async () => {
          while (cursor < wanted.length) {
            if (now() > deadline) return
            const id = wanted[cursor] as string
            cursor += 1
            const cached = items.get(id)
            if (!cached) continue
            let facts: JanitorWorktreeFacts
            try {
              facts = await readFacts(cached.entry.canonicalPath)
            } catch {
              facts = { changes: 'unknown' }
            }
            record(cached, { facts, factsAt: now() })
            touched.add(id)
          }
        })
      )
    }
    const measured = [...new Set(ids)]
      .filter((id) => touched.has(id))
      .map((id) => items.get(id))
      .filter((cached): cached is CachedItem => cached !== undefined)
      .map(toItem)
    return { items: measured, observedAt: new Date(now()).toISOString() }
  }

  async function plan(
    body: Readonly<{ itemIds: readonly string[]; expectedGeneration: number; quickClean?: boolean }>
  ): Promise<JanitorPlan> {
    const quickClean = body.quickClean === true
    if (observationGeneration === 0 || items.size === 0) {
      throw janitorError('invalid_state', 'scan before planning a cleanup')
    }
    if (body.expectedGeneration !== observationGeneration) {
      throw janitorError('stale_generation', 'the sheet scanned an older machine state')
    }
    const planned: CachedItem[] = []
    for (const id of body.itemIds) {
      const cached = items.get(id)
      if (!cached) throw janitorError('not_found', `unknown janitor item ${id}`)
      planned.push(cached)
    }
    if (planned.length === 0) throw janitorError('invalid_state', 'plan at least one item')
    if (planned.length > JANITOR_MAX_PLAN_ITEMS) {
      throw janitorError('invalid_state', `plan at most ${JANITOR_MAX_PLAN_ITEMS} items at once`)
    }
    if (
      quickClean &&
      planned.some(
        (cached) =>
          !JANITOR_QUICK_CLEAN_SECTIONS.has(cached.entry.section) ||
          cached.entry.disposal !== 'trash'
      )
    ) {
      throw janitorError(
        'invalid_state',
        'a quick clean only removes caches, logs, temporary files and developer caches'
      )
    }
    const digest = janitorPlanDigest(
      planned.map((cached) => ({
        id: cached.entry.id,
        disposal: quickClean ? 'delete' : cached.entry.disposal,
        identity: cached.entry.identity,
      })),
      observationGeneration
    )
    const planId = randomId()
    const expiresAt = now() + PLAN_TTL_MS
    const janitorPlan: JanitorPlan = {
      plan: {
        id: planId,
        operation: 'dev.resources.janitorCommit',
        scope: { ...input.scope },
        resource: { kind: 'janitor_plan', id: planId, generation: observationGeneration },
        factVersions: { itemsDigest: digest },
        steps: planned.map((cached, index) => ({
          id: `item-${index}`,
          kind: quickClean ? 'delete' : cached.entry.disposal,
          targetId: cached.entry.id,
          dependsOn: [],
        })),
        blockers: [],
        requiredApprovalIds: [],
        digest,
        expiresAt: new Date(expiresAt).toISOString(),
      },
      items: planned.map(toItem),
      ...(!planned.some((cached) => cached.bytes === undefined)
        ? {
            totalBytes: String(planned.reduce((sum, cached) => sum + (cached.bytes ?? 0), 0)),
          }
        : {}),
      observedAt: new Date(now()).toISOString(),
    }
    plans.set(planId, {
      planId,
      digest,
      generation: observationGeneration,
      items: planned,
      expiresAt,
      quickClean,
    })
    return janitorPlan
  }

  async function commit(
    body: Readonly<{ planId: string; planDigest: string }>,
    resource: Readonly<{ kind: string; id: string; generation: number }>
  ): Promise<JanitorCommitResult> {
    const entry = plans.get(body.planId)
    if (!entry || entry.expiresAt <= now()) {
      plans.delete(body.planId)
      throw janitorError('plan_stale', 'the plan is unknown, expired, or already consumed')
    }
    // The envelope binds the single-use plan itself: kind, id, and the scan
    // generation the plan was minted under (a rescan invalidates the plan).
    if (resource.kind !== 'janitor_plan' || resource.id !== body.planId) {
      throw janitorError('identity_mismatch', 'resource binding does not name the staged plan')
    }
    if (resource.generation !== entry.generation || entry.generation !== observationGeneration) {
      throw janitorError('stale_generation', 'the plan is bound to another scan generation')
    }
    if (entry.digest !== body.planDigest) {
      throw janitorError('invalid_state', 'the plan digest does not match the staged plan')
    }
    plans.delete(body.planId) // Single use.
    const outcomes: Array<JanitorCommitResult['outcomes'][number]> = []
    for (const cached of entry.items) {
      const outcome = await commitItem(cached, entry.quickClean)
      outcomes.push(
        outcome.detail === undefined
          ? outcome
          : { ...outcome, detail: shortened(outcome.detail, PATH_LABEL_MAX_CHARS) }
      )
    }
    return { outcomes, observedAt: new Date(now()).toISOString() }
  }

  async function commitItem(
    cached: CachedItem,
    quickClean = false
  ): Promise<JanitorCommitResult['outcomes'][number]> {
    const { entry } = cached
    if (checkoutGuard()(entry.canonicalPath, fs.lstat(entry.canonicalPath))) {
      return { itemId: entry.id, outcome: 'skipped', detail: 'ADEA uses this checkout' }
    }
    if (entry.disposal === 'prune') {
      // Git's own prunable reason said the directory is gone at scan time;
      // re-prove that immediately before the prune so a reappeared checkout
      // is never pruned.
      if (fs.lstat(entry.canonicalPath)) {
        return { itemId: entry.id, outcome: 'skipped', detail: 'the worktree directory exists' }
      }
      if (!provenGone(fs, entry.canonicalPath)) {
        return { itemId: entry.id, outcome: 'skipped', detail: 'the folder could not be read' }
      }
      if (!input.gitWorktreePrune || !cached.repoRoot) {
        return { itemId: entry.id, outcome: 'failed', detail: 'prune is unavailable' }
      }
      try {
        await input.gitWorktreePrune(cached.repoRoot, entry.canonicalPath)
        return { itemId: entry.id, outcome: 'pruned' }
      } catch (error) {
        return {
          itemId: entry.id,
          outcome: 'failed',
          detail: (error as Error).message.slice(0, 512),
        }
      }
    }
    // Identity re-proof immediately before the disposal.
    const presented = fs.lstat(entry.canonicalPath)
    if (!presented) {
      return { itemId: entry.id, outcome: 'skipped', detail: 'already gone' }
    }
    if (!identityMatches(presented, entry.identity, entry.isDirectory)) {
      return { itemId: entry.id, outcome: 'skipped', detail: 'changed on disk since the scan' }
    }
    // A stale dependency or build folder was offered because nothing touched
    // it for weeks; something touching it since the scan means it is in use.
    if (entry.scanMtimeMs !== undefined && presented.mtimeMs > entry.scanMtimeMs) {
      return { itemId: entry.id, outcome: 'skipped', detail: 'used since the scan' }
    }
    if (entry.section === 'temp') {
      const proof = await proveLeftoverTemp(
        fs,
        entry.canonicalPath,
        now() - TEMP_MIN_AGE_MS,
        now() + TEMP_COMMIT_BUDGET_MS,
        now,
        { yieldNow: createSlicedYield(now) }
      )
      if (proof !== 'leftover') {
        return { itemId: entry.id, outcome: 'skipped', detail: 'used since the scan' }
      }
      if (!identityMatches(fs.lstat(entry.canonicalPath), entry.identity, entry.isDirectory)) {
        return { itemId: entry.id, outcome: 'skipped', detail: 'changed on disk since the scan' }
      }
    }
    if (entry.disposal === 'trash_empty' || quickClean) {
      // Reached for entries discovered inside the Trash (the OS already
      // classified them deleted), or for a quick clean, whose plan proved
      // every item is a cache, log, temp entry or developer cache that apps
      // rebuild. Both are the permanent step.
      try {
        await fs.removeRecursive(entry.canonicalPath)
        return { itemId: entry.id, outcome: quickClean ? 'deleted' : 'emptied' }
      } catch (error) {
        return {
          itemId: entry.id,
          outcome: 'failed',
          detail: (error as Error).message.slice(0, 512),
        }
      }
    }
    // Move into the user's Trash (recoverable), same volume in practice; a
    // cross-volume rename fails the item instead of deleting anything.
    const trashRoot = sectionRoots.trash
    let existing: readonly string[] = []
    try {
      existing = fs.readdir(trashRoot)
    } catch {
      return { itemId: entry.id, outcome: 'failed', detail: 'the Trash is unavailable' }
    }
    let destination = join(trashRoot, trashDestinationName(existing, trashBaseName(entry)))
    // A linked checkout's index, HEAD and reflog live outside its directory.
    // Lock them BEFORE moving: an ordinary prune (including a later janitor
    // prune item) must not discard staged-only data or detached history.
    const recovery = entry.section === 'worktree'
    if (recovery) {
      if (!cached.repoRoot || !input.gitWorktreeLock || !input.gitWorktreeRepair) {
        return { itemId: entry.id, outcome: 'failed', detail: 'Git recovery is unavailable' }
      }
      try {
        await input.gitWorktreeLock(
          cached.repoRoot,
          entry.canonicalPath,
          'Adea Trash recovery; restore and repair before unlocking'
        )
      } catch {
        // An existing lock belongs to somebody else. A timeout may also have
        // acquired a lock: never guess ownership or unlock after a failure.
        return {
          itemId: entry.id,
          outcome: 'failed',
          detail: 'Git recovery lock failed; not moved; a lock may remain; verify manually',
        }
      }
      // Acquiring the lock is asynchronous. Re-prove the selected directory
      // again with no await between this check and the rename.
      const locked = fs.lstat(entry.canonicalPath)
      if (checkoutGuard()(entry.canonicalPath, locked)) {
        return {
          itemId: entry.id,
          outcome: 'skipped',
          detail: 'ADEA uses this checkout; Git recovery lock may remain; verify manually',
        }
      }
      if (!identityMatches(locked, entry.identity, entry.isDirectory)) {
        return {
          itemId: entry.id,
          outcome: 'skipped',
          detail: 'changed on disk; Git recovery lock may remain; verify manually',
        }
      }
    }
    try {
      // Another cleanup may have populated Trash while the Git lock awaited.
      // Pick a fresh name with no await between deduplication and the rename.
      if (recovery) {
        destination = join(
          trashRoot,
          trashDestinationName(fs.readdir(trashRoot), trashBaseName(entry))
        )
      }
      fs.rename(entry.canonicalPath, destination)
    } catch (error) {
      let recoveryDetail = ''
      if (recovery) {
        // Git's unlock operation has no ownership token. Another actor may
        // have replaced our lock while this operation was running, even if
        // the checkout's identity is unchanged. Leave any lock for review.
        recoveryDetail = '; Git recovery lock may remain; verify manually'
      }
      return {
        itemId: entry.id,
        outcome: 'failed',
        detail: `move to Trash failed: ${(error as Error).message.slice(0, 350)}${recoveryDetail}`,
      }
    }
    // Post-move revalidation: the moved entry must be the same directory.
    const moved = fs.lstat(destination)
    if (!identityMatches(moved, entry.identity, entry.isDirectory)) {
      return {
        itemId: entry.id,
        outcome: 'failed',
        detail: recovery
          ? 'the moved entry changed identity; Git recovery lock may remain; verify manually'
          : 'the moved entry changed identity',
      }
    }
    const where = janitorPathLabel(home, destination)
    let registry: string | undefined
    if (recovery) {
      try {
        // This also repairs relative .git pointers. Keep the lock even after
        // repair so pruning cannot destroy recovery if Trash is moved again.
        await input.gitWorktreeRepair!(cached.repoRoot!, destination)
        registry = 'Git recovery lock retained'
      } catch {
        registry = 'Git recovery lock retained; Git links need repair'
      }
    }
    return {
      itemId: entry.id,
      outcome: 'trashed',
      detail: registry !== undefined ? `${where} · ${registry}` : where,
    }
  }

  /** The Trash name: the entry's own name, except a worktree, whose branch
   * label can hold slashes and repeats across repositories; it is named after
   * its repository and folder instead. */
  function trashBaseName(entry: JanitorScanEntry): string {
    if (entry.section !== 'worktree') return entry.label.replaceAll('/', '-')
    const base = basenameOf(entry.canonicalPath)
    const repo = entry.worktree?.repoLabel
    if (repo === undefined) return base
    if (base === repo) {
      const parent = basenameOf(entry.canonicalPath.slice(0, entry.canonicalPath.lastIndexOf('/')))
      return `${parent}-${base}`
    }
    return base.startsWith(repo) ? base : `${repo}-${base}`
  }

  const plans = new ExpiringMap<PlanEntry>(now)

  return { scan, measure, plan, commit }
}
