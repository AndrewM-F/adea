#!/usr/bin/env bun
// The dry-run eligibility report for safe development-resource reuse and cleanup
// (adea-ai/adea#1567).
//
// It reads what is there and writes what may be done. It removes nothing.
//
//   bun scripts/dev-runtime/dev-resource-reuse-report.ts --report /tmp/eligibility.json
//   bun scripts/dev-runtime/dev-resource-reuse-report.ts --repo /path/to/repo
//
// Every read is bounded and every read that fails yields a protected item with
// the failure as its reason: a report that cannot see something must never
// claim that something may be removed.

import { Effect } from 'effect'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  lstatSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  writeFileSync,
} from 'node:fs'
import { hostname } from 'node:os'
import { isAbsolute, join } from 'node:path'

import {
  REGENERABLE_PROOF,
  boundedLivenessProbe,
  diskTelemetry,
  eligibilityReport,
  inventoryOwnedResources,
  planWorktreeReuse,
  preservationProof,
  regenerableKind,
  unknownIgnoredPaths,
} from './dev-resource-reuse.ts'
import type {
  DiskTelemetry,
  DockerResource,
  EligibilityReport,
  IgnoredContentEntry,
  IgnoredProof,
  InventoryError,
  LeaseRecord,
  OriginFacts,
  PreservationProof,
  ProcessProbe,
  ReusePlan,
  WorktreeFacts,
} from './dev-resource-reuse.ts'
import {
  RESOURCE_KIND,
  leaseDirectory,
  processIsAlive,
  scanLeases,
} from '../ci/integration-resource-lease.ts'
import { type HostOperationFailure, hostSync, runHostSync } from '../tooling/host-effect.ts'
/** The part of a spawned command's result that the command reads. */
export interface CommandResult {
  status: number | null
  stdout: string
  stderr: string
  error?: Error
}

/** Runs one command. The default is `spawnSync` with `encoding: 'utf8'`. */
export type RunCommand = (
  command: string,
  args: readonly string[],
  options?: { cwd?: string; encoding?: string; timeout?: number }
) => CommandResult

/** The file-system reads `ignoredContent` makes, injectable so a failure can be exercised. */
export interface IgnoredContentIo {
  readdirSync?: (path: string, options: { withFileTypes: true }) => import('node:fs').Dirent[]
  lstatSync?: (
    path: string
  ) => Pick<import('node:fs').Stats, 'isSymbolicLink' | 'isDirectory' | 'isFile' | 'size'>
  readlinkSync?: (path: string) => string
  readFileSync?: (path: string) => { length: number } & Uint8Array
}
export interface FetchOutcome {
  requested: boolean
  ok: boolean
  error: string | null
}

/** A checkout as the runner observed it. */
export interface ObservedWorktree extends WorktreeFacts {
  path: string
  physicalPath: string | null
  physicalPathResolved: boolean
  head: string | null
  branch: string | null
  localChanges: boolean
  ignoredUnknown: string[]
  ignoredUnreadable: boolean
  ignoredProofs: Record<string, IgnoredProof>
  ignoredContent: Record<string, IgnoredContentEntry>
  published: boolean
  origin: Required<OriginFacts>
  sizeBytes: number | null
}

export interface CollectedReport extends EligibilityReport {
  leaseDirectory: string
  leases: number
  unreadableLeaseRecords: string[]
  futureLeaseRecords: string[]
  leaseScanError: string | null
  repository: string | null
  inventoryErrors: InventoryError[]
  inventoryComplete: boolean
  ownershipSources: string[]
  ownershipBoundary: string
  originRefreshed: boolean
  fetchRequested: boolean
  fetchError: string | null
  preservation: PreservationProof
  disk: DiskTelemetry | null
}

type ObservedIgnoredContent = {
  digest: string
  files: number
  bytes: number
  truncated: boolean
}
type DirectoryEntry = import('node:fs').Dirent
type PathStatus = ReturnType<NonNullable<IgnoredContentIo['lstatSync']>>
type LeaseEvidence = {
  leases: LeaseRecord[]
  unreadable: string[]
  future: string[]
  scanError: string | null
}
type WorktreeInventory = {
  worktrees: ObservedWorktree[]
  fetch: FetchOutcome
  inventoryError?: InventoryError
}
type PlannedWorktree = ObservedWorktree & { plan: ReusePlan }

/** Runs one command through the command seam. */
const runEffect = (
  runCommand: RunCommand,
  command: string,
  args: readonly string[],
  options: { cwd?: string; encoding?: string; timeout?: number }
) => hostSync(() => runCommand(command, args, options))

/** Reads one Docker listing and carries failures so an empty answer cannot look complete. */
const dockerLinesEffect = (
  args: readonly string[],
  runCommand: RunCommand = spawnSync as unknown as RunCommand
) =>
  Effect.gen(function* () {
    const result = yield* runEffect(runCommand, 'docker', args, {
      encoding: 'utf8',
      timeout: 60_000,
    })
    if (result.error || result.status !== 0) {
      return {
        lines: [] as string[],
        error: (result.error?.message || result.stderr || 'Docker listing failed').trim(),
      }
    }
    return {
      lines: result.stdout
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line !== ''),
      error: null,
    }
  })

/**
 * The Docker resources the host can see, with the project label that is the
 * ownership proof. A resource whose label cannot be read is reported without a
 * label, which protects it.
 */
export const dockerResourceInventoryEffect = (
  runCommand: RunCommand = spawnSync as unknown as RunCommand
) =>
  Effect.gen(function* () {
    const resources: DockerResource[] = []
    const errors: InventoryError[] = []
    const containers = yield* dockerLinesEffect(
      ['ps', '-a', '--format', '{{.Names}}\t{{.Label "com.docker.compose.project"}}'],
      runCommand
    )
    if (containers.error) errors.push({ source: 'docker containers', reason: containers.error })
    for (const line of containers.lines) {
      const [name, label] = line.split('\t')
      resources.push({ kind: RESOURCE_KIND.container, name: name ?? null, label: label || null })
    }
    const volumes = yield* dockerLinesEffect(
      ['volume', 'ls', '--format', '{{.Name}}\t{{.Label "com.docker.compose.project"}}'],
      runCommand
    )
    if (volumes.error) errors.push({ source: 'docker volumes', reason: volumes.error })
    for (const line of volumes.lines) {
      const [name, label] = line.split('\t')
      resources.push({ kind: RESOURCE_KIND.volume, name: name ?? null, label: label || null })
    }
    return { resources, errors }
  })

/** {@link dockerResourceInventoryEffect} for synchronous callers. */
export function dockerResourceInventory(
  runCommand: RunCommand = spawnSync as unknown as RunCommand
): {
  resources: DockerResource[]
  errors: InventoryError[]
} {
  return runHostSync(dockerResourceInventoryEffect(runCommand))
}

/** A real path is the ownership key; unresolved or relative paths never match. */
export const physicalWorktreePathEffect = (path: unknown) =>
  typeof path !== 'string' || path === '' || !isAbsolute(path)
    ? Effect.succeed(null)
    : hostSync((): string | null => realpathSync(path)).pipe(Effect.orElseSucceed(() => null))

/** {@link physicalWorktreePathEffect} for synchronous callers and resolver seams. */
export function physicalWorktreePath(path: unknown): string | null {
  return runHostSync(physicalWorktreePathEffect(path))
}

/** Exclude the primary checkout by physical identity, including symlink aliases. */
export function isPrimaryWorktreePath(
  entryPath: string,
  repoPath: string,
  resolvePath: (path: unknown) => string | null = physicalWorktreePath
): boolean {
  const entryIdentity = resolvePath(entryPath)
  const repoIdentity = resolvePath(repoPath)
  return entryIdentity !== null && repoIdentity !== null && entryIdentity === repoIdentity
}

/** Reads one Git fact. A failed read is `ok: false`, never a guess. */
const gitEffect = (
  args: readonly string[],
  cwd: string,
  runCommand: RunCommand = spawnSync as unknown as RunCommand
) =>
  runEffect(runCommand, 'git', args, { cwd, encoding: 'utf8', timeout: 60_000 }).pipe(
    Effect.map((result): { ok: boolean; stdout: string } =>
      result.error || result.status !== 0
        ? { ok: false, stdout: '' }
        : { ok: true, stdout: result.stdout.trim() }
    )
  )

/**
 * The ignored paths of a checkout.
 *
 * `git status --porcelain` does not list them, so a checkout that holds an
 * ignored receipt is indistinguishable from one that holds nothing. They are
 * read here, and the ones that are not proven regenerable output are reported
 * as content the checkout holds.
 *
 * The untracked files are listed explicitly: a repository that sets
 * `status.showUntrackedFiles=no` would otherwise hide ordinary untracked work
 * from the local-work check, and the checkout would look clean.
 */
const ignoredPathsEffect = (path: string) =>
  // The ignored paths are read collapsed, one entry per ignored directory or
  // file: the per-file listing of a checkout with a dependency tree is not
  // usable, and the collapsed listing still names every ignored path.
  gitEffect(['status', '--porcelain', '--ignored=matching', '--untracked-files=all'], path).pipe(
    Effect.map((result) => (result.ok ? parseIgnoredPaths(result.stdout) : null))
  )

/**
 * The ignored paths in one porcelain listing.
 *
 * Only the `!!` entries are ignored paths. The listing also carries the
 * modified and untracked entries, and those are local work, not ignored
 * content: reading one as the other would report a dirty checkout as holding
 * an unknown artifact.
 */
export function parseIgnoredPaths(stdout: unknown): string[] {
  return String(stdout)
    .split('\n')
    .filter((line) => line.startsWith('!! '))
    .map((line) => line.slice('!! '.length).trim())
    .filter((line) => line !== '')
}

/** A read that fails yields null instead of failing the walk. */
const readOrNull = <A>(operation: () => A) =>
  hostSync(operation).pipe(Effect.orElseSucceed((): A | null => null))

/**
 * The content of one ignored path, with a digest over its bytes.
 *
 * The ignored listing collapses a directory to its name, so the files inside
 * it are never named by git. This walks the path itself and digests what it
 * finds: the digest is what a rebuild would have to reproduce, and the file
 * and byte counts say how much the checkout holds. A path too large to
 * inspect is reported as truncated, and a truncated path is never
 * reproducible - it is content the checkout holds.
 */
export const ignoredContentEffect = (
  worktreePath: string,
  entry: string,
  limits: { fileLimit?: number; byteLimit?: number } = {},
  io: IgnoredContentIo = {}
) =>
  Effect.gen(function* () {
    const readDirectory = io.readdirSync ?? readdirSync
    const readStatus = io.lstatSync ?? lstatSync
    const readLink = io.readlinkSync ?? readlinkSync
    const readContent = io.readFileSync ?? readFileSync
    const fileLimit = limits.fileLimit ?? 2000
    const byteLimit = limits.byteLimit ?? 32 * 1024 * 1024
    const root = join(worktreePath, entry)
    const files: string[] = []
    let bytes = 0
    let truncated = false
    // A read that fails is not an absence: the path is reported as truncated, which preserves it.
    const walk = (directory: string, prefix: string): Effect.Effect<void> =>
      Effect.gen(function* () {
        if (truncated) return
        const entries: readonly DirectoryEntry[] | null = yield* readOrNull(() =>
          readDirectory(directory, { withFileTypes: true })
        )
        if (entries === null) {
          truncated = true
          return
        }
        for (const item of entries) {
          if (truncated) return
          const relative = prefix === '' ? item.name : `${prefix}/${item.name}`
          const absolute = join(directory, item.name)
          const stats: PathStatus | null = yield* readOrNull(() => readStatus(absolute))
          if (stats === null) {
            truncated = true
            return
          }
          if (stats.isSymbolicLink()) {
            const target = yield* readOrNull(() => readLink(absolute))
            if (target === null) {
              truncated = true
              return
            }
            files.push(`${relative}\0link\0${target}`)
            continue
          }
          if (stats.isDirectory()) {
            yield* walk(absolute, relative)
            continue
          }
          if (!stats.isFile()) continue
          if (files.length >= fileLimit || bytes + stats.size > byteLimit) {
            truncated = true
            return
          }
          const content = yield* readOrNull(() => readContent(absolute))
          if (content === null) {
            truncated = true
            return
          }
          bytes += content.length
          files.push(
            `${relative}\0file\0${stats.size}\0${createHash('sha256').update(content).digest('hex')}`
          )
        }
      })
    yield* hostSync(() => readStatus(root)).pipe(
      Effect.flatMap((stats) =>
        Effect.gen(function* () {
          if (stats.isDirectory()) {
            yield* walk(root, '')
          } else if (stats.isFile()) {
            const content = yield* hostSync(() => readContent(root))
            bytes = content.length
            files.push(
              `\0file\0${stats.size}\0${createHash('sha256').update(content).digest('hex')}`
            )
          } else {
            truncated = true
          }
        })
      ),
      Effect.orElseSucceed(() => {
        truncated = true
      })
    )
    // oxlint-disable-next-line unicorn/no-array-sort -- ES2022 library target
    const sorted = [...files].sort()
    const digest = createHash('sha256').update(sorted.join('\n')).digest('hex')
    return { digest, files: files.length, bytes, truncated } satisfies ObservedIgnoredContent
  })

/** {@link ignoredContentEffect} for synchronous callers. */
export function ignoredContent(
  worktreePath: string,
  entry: string,
  limits: { fileLimit?: number; byteLimit?: number } = {},
  io: IgnoredContentIo = {}
): ObservedIgnoredContent {
  return runHostSync(ignoredContentEffect(worktreePath, entry, limits, io))
}

/**
 * The proof that an ignored path's content may be reproduced.
 *
 * The proof is about the bytes. A path that holds nothing has nothing to
 * reproduce. A path whose digest equals the digest a rebuild in an isolated
 * copy produced is reproducible, byte for byte. Everything else - including
 * every path that merely looks like a build output, and every path whose
 * content could not be read in full - is content the checkout holds, and it
 * is preserved.
 */
export function proofForIgnoredPath(
  entry: string,
  {
    content = null,
    rebuildDigests = {},
    trackedClean = true,
  }: {
    content?: { digest: string; files: number; truncated?: boolean } | null
    rebuildDigests?: Record<string, string>
    trackedClean?: boolean
  } = {}
): IgnoredProof | null {
  if (!content || content.truncated) return null
  if (content.files === 0) return { kind: REGENERABLE_PROOF.empty, digest: content.digest }
  if (!trackedClean) return null
  const rebuilt = rebuildDigests?.[entry]
  if (typeof rebuilt === 'string' && rebuilt === content.digest) {
    return { kind: REGENERABLE_PROOF.contentMatch, digest: content.digest }
  }
  return null
}

/**
 * Whether the fetched ref is the remote's current commit.
 *
 * This is the binding the decision rests on. The fetched ref speaks for the
 * remote only while it is the commit the remote holds now: a ref that is
 * behind a branch that has since moved, and a branch the remote no longer
 * holds, are both a stale local fact rather than the remote's state.
 */
export function originIsBound(remoteSha: unknown, fetchedSha: unknown): boolean {
  if (typeof remoteSha !== 'string' || remoteSha === '') return false
  if (typeof fetchedSha !== 'string' || fetchedSha === '') return false
  return remoteSha === fetchedSha
}

/**
 * The branch heads the remote holds now.
 *
 * This is the remote's own answer, taken from the remote rather than from the
 * local refs, and it is what the fetched ref is compared with. A branch the
 * remote does not hold is not there, and a branch it holds at another commit
 * is there at that commit.
 */
export const remoteBranchHeadsEffect = (
  repo: string,
  runCommand: RunCommand = spawnSync as unknown as RunCommand
) =>
  gitEffect(['ls-remote', '--heads', 'origin'], repo, runCommand).pipe(
    Effect.map((result) => {
      if (!result.ok) return null
      const heads = new Map<string, string>()
      for (const line of result.stdout.split('\n')) {
        const [sha, ref] = line.split('\t')
        if (!sha || !ref) continue
        if (!ref.startsWith('refs/heads/')) continue
        heads.set(ref.slice('refs/heads/'.length), sha)
      }
      return heads
    })
  )

/** {@link remoteBranchHeadsEffect} for synchronous callers. */
export function remoteBranchHeads(
  repo: string,
  runCommand: RunCommand = spawnSync as unknown as RunCommand
): Map<string, string> | null {
  return runHostSync(remoteBranchHeadsEffect(repo, runCommand))
}

/**
 * The lease records of a directory, with the evidence that could not be read.
 *
 * A record that does not parse, or that is not yet valid, is not an absence: it
 * is evidence whose owner is unknown. A scan that fails is the same: nothing is
 * known, so everything is protected. None of it is discarded before the
 * decision.
 */
export const readLeaseEvidenceEffect = (
  directory: string,
  { now = Date.now() }: { now?: number } = {}
) =>
  hostSync(() => scanLeases(directory)).pipe(
    Effect.map((scanned) => ({
      // The lane's record and the reuse model's record describe the same file: the model reads the
      // checkout from `identity.worktree`, which the lane's own writer does not declare.
      leases: scanned.leases as unknown as LeaseRecord[],
      unreadable: [...scanned.unreadable],
      scanError: null as string | null,
    })),
    Effect.catch((failure) => {
      const error = failure.original
      return Effect.succeed({
        leases: [] as LeaseRecord[],
        unreadable: [] as string[],
        scanError: (error instanceof Error ? error.message : String(error)).trim(),
      })
    }),
    Effect.map(({ leases, unreadable, scanError }): LeaseEvidence => {
      // A record whose own timestamps are in the future is not yet a claim about
      // this world: it is evidence whose owner is unknown, and it protects what it
      // may name.
      const future = leases
        .filter((lease) => isFutureLease(lease, now))
        .map((lease) => lease.runId ?? 'unknown')
      return { leases, unreadable, future, scanError }
    })
  )

/** {@link readLeaseEvidenceEffect} for synchronous callers. */
export function readLeaseEvidence(
  directory: string,
  options: { now?: number } = {}
): LeaseEvidence {
  return runHostSync(readLeaseEvidenceEffect(directory, options))
}

/** Whether a lease record claims a time this host has not reached yet. */
export function isFutureLease(
  lease: { createdAt?: unknown; updatedAt?: unknown } | null | undefined,
  now = Date.now()
): boolean {
  const skew = 60_000
  for (const field of ['createdAt', 'updatedAt'] as const) {
    const value = lease?.[field]
    if (typeof value === 'number' && Number.isFinite(value) && value > now + skew) return true
  }
  return false
}

/** The size of a directory in bytes, or null when it cannot be read. */
const directoryBytesEffect = (path: string) =>
  hostSync(() => spawnSync('du', ['-sk', path], { encoding: 'utf8', timeout: 60_000 })).pipe(
    Effect.map((result) => {
      if (result.error || result.status !== 0) return null
      const kilobytes = Number.parseInt(result.stdout.trim(), 10)
      return Number.isFinite(kilobytes) ? kilobytes * 1024 : null
    })
  )

/**
 * Refreshes the remote-tracking refs and reports what actually happened.
 *
 * A fetch that fails is not a fetch that succeeded quietly: the report says
 * so, and the origin stays unverified so that nothing is judged fresh.
 */
const fetchOriginEffect = (
  repo: string,
  runCommand: RunCommand = spawnSync as unknown as RunCommand
) =>
  runEffect(runCommand, 'git', ['fetch', '--quiet', 'origin'], {
    cwd: repo,
    encoding: 'utf8',
    timeout: 120_000,
  }).pipe(
    Effect.map((result): FetchOutcome => {
      if (result.error) {
        return { requested: true, ok: false, error: result.error.message ?? 'the fetch failed' }
      }
      if (result.status !== 0) {
        return {
          requested: true,
          ok: false,
          error: (result.stderr || result.stdout || 'the fetch failed').trim(),
        }
      }
      return { requested: true, ok: true, error: null }
    })
  )

/** One `git worktree list --porcelain` entry, as it is read line by line. */
interface ListedWorktree {
  path: string
  head?: string
  branch?: string
  detached?: boolean
}

/**
 * The registered worktrees of one repository, with the facts a reuse decision
 * needs: the head, whether the checkout carries local work, whether it
 * carries ignored artifacts that are not known build output, whether the
 * fetched origin ref contains the head, and whether the commits are published.
 *
 * A fact that cannot be read is reported as the pessimistic answer, so an
 * unreadable checkout is refused rather than reused.
 */
/** What the worktree inventory may refresh, and how it runs its reads. */
interface WorktreesOfOptions {
  refresh?: boolean
  rebuildDigests?: Record<string, string>
  runCommand?: RunCommand
}

export const worktreesOfEffect = (
  repo: string,
  {
    refresh = false,
    rebuildDigests = {},
    runCommand = spawnSync as unknown as RunCommand,
  }: WorktreesOfOptions = {}
): Effect.Effect<WorktreeInventory, HostOperationFailure> =>
  Effect.gen(function* () {
    // The origin freshness check is only as fresh as the last fetch. Refreshing
    // is opt-in, because it writes remote-tracking refs; without it the report
    // uses the last fetched state and refuses anything it cannot prove.
    const repoPhysicalPath = yield* physicalWorktreePathEffect(repo)
    if (repoPhysicalPath === null) {
      return {
        worktrees: [],
        fetch: {
          requested: refresh,
          ok: false,
          error: 'the repository path could not be resolved',
        },
        inventoryError: {
          source: 'git worktree list',
          reason: 'the repository path could not be resolved',
        },
      }
    }
    const fetch: FetchOutcome = refresh
      ? yield* fetchOriginEffect(repo, runCommand)
      : { requested: false, ok: false, error: null }
    const listed = yield* gitEffect(['worktree', 'list', '--porcelain'], repo, runCommand)
    if (!listed.ok) {
      return {
        worktrees: [],
        fetch,
        inventoryError: {
          source: 'git worktree list',
          reason: 'the worktree inventory could not be read',
        },
      }
    }
    // The remote's current branch heads, asked once. This is the remote's own
    // state; the local refs are compared with it below, so a ref that is behind
    // the remote cannot stand in for it.
    const remoteHeads = fetch.ok ? yield* remoteBranchHeadsEffect(repo, runCommand) : null
    const entries: ListedWorktree[] = []
    let current: ListedWorktree | null = null
    for (const line of listed.stdout.split('\n')) {
      if (line.startsWith('worktree ')) {
        current = { path: line.slice('worktree '.length) }
        entries.push(current)
      } else if (line.startsWith('HEAD ') && current) {
        current.head = line.slice('HEAD '.length)
      } else if (line.startsWith('branch ') && current) {
        current.branch = line.slice('branch '.length).replace('refs/heads/', '')
      } else if (line.startsWith('detached') && current) {
        current.detached = true
      }
    }
    const worktrees: ObservedWorktree[] = yield* Effect.forEach(
      entries.filter((entry) => entry.path && !isPrimaryWorktreePath(entry.path, repo)),
      (entry) =>
        Effect.gen(function* () {
          // The untracked files are listed explicitly: a repository that turns
          // `status.showUntrackedFiles` off would otherwise hide ordinary untracked
          // work, and the checkout would look clean when it is not.
          const status = yield* gitEffect(
            ['status', '--porcelain', '--untracked-files=all'],
            entry.path,
            runCommand
          )
          const localChanges = status.ok ? status.stdout !== '' : true
          const ignored = yield* ignoredPathsEffect(entry.path)
          const branch = entry.branch ?? null
          // The remote is asked what it holds, once, and the answer is the commit
          // the decision is made against. A remote-tracking ref can outlive the
          // branch it points at, and it can also be behind a branch that has since
          // moved, so the fetched ref is compared with what the remote says now:
          // only a ref that *is* the remote's current commit speaks for the remote.
          const remoteSha = branch && remoteHeads ? (remoteHeads.get(branch) ?? null) : null
          const fetched: { ok: boolean; stdout: string } = branch
            ? yield* gitEffect(
                ['rev-parse', '--verify', `refs/remotes/origin/${branch}`],
                repo,
                runCommand
              )
            : { ok: false, stdout: '' }
          const fetchedSha: string | null = fetched.ok ? fetched.stdout : null
          const bound = originIsBound(remoteSha, fetchedSha)
          const containsHead =
            // `bound` is only true for a string ref, so the fallback is unreachable.
            bound && entry.head
              ? (yield* gitEffect(
                  ['merge-base', '--is-ancestor', entry.head, fetchedSha ?? ''],
                  repo,
                  runCommand
                )).ok
              : false
          // The head is published when the remote's current commit contains it.
          // A head that only a stale local ref contains is not published by the
          // remote, and a head the remote's branch no longer contains was
          // rewritten away.
          const published = containsHead
          // The proof for each ignored path: its own bytes, and a rebuild that
          // reproduces them. The name and the presence of a build script are not
          // a proof, so they no longer grant one.
          const proofs: Record<string, IgnoredProof> = {}
          const contents: Record<string, ObservedIgnoredContent & { looks: string | null }> = {}
          for (const entryPath of ignored ?? []) {
            const content = yield* ignoredContentEffect(entry.path, entryPath)
            contents[entryPath] = { ...content, looks: regenerableKind(entryPath) }
            const proof = proofForIgnoredPath(entryPath, {
              content,
              trackedClean: !localChanges,
              rebuildDigests,
            })
            if (proof) proofs[entryPath] = proof
          }
          const physicalPath = yield* physicalWorktreePathEffect(entry.path)
          return {
            path: entry.path,
            physicalPath,
            physicalPathResolved: physicalPath !== null,
            head: entry.head ?? null,
            branch,
            localChanges,
            // An unreadable ignored list is not an empty one: it is content this
            // report cannot account for, so the checkout is not free.
            ignoredUnknown: ignored === null ? [] : unknownIgnoredPaths(ignored, proofs),
            ignoredUnreadable: ignored === null,
            ignoredProofs: proofs,
            // What each ignored path holds, with the digest a rebuild would have to
            // reproduce. The content is named and measured, not assumed.
            ignoredContent: contents,
            published,
            // A failed fetch leaves the local refs stale, so the origin is not
            // verified and nothing may be judged fresh. A branch the remote does
            // not hold is the same: the local ref is stale, not authority. And a
            // ref that is not the remote's current commit is stale in the other
            // direction: the remote has moved since the fetch.
            origin: {
              fresh: fetch.ok && bound,
              containsHead,
              remoteBranchPresent: Boolean(remoteSha),
              remoteSha,
              fetchedSha,
              bound,
            },
            sizeBytes: yield* directoryBytesEffect(entry.path),
          }
        })
    )
    return { worktrees, fetch }
  })

/** {@link worktreesOfEffect} for synchronous callers. */
export function worktreesOf(repo: string, options: WorktreesOfOptions = {}): WorktreeInventory {
  return runHostSync(worktreesOfEffect(repo, options))
}

/** What the planner may be given about the leases and the host. */
export interface PlanWorktreesOptions {
  unreadableLeases?: string[]
  leaseScanFailed?: boolean
  physicalPathOf?: (path: unknown) => string | null
  isProcessAlive?: ProcessProbe
  host?: string | null
  probe?: ProcessProbe | null
}

/**
 * The plan for every checkout, with the verified origin facts carried into it.
 *
 * The origin travels with the checkout, so the planner sees what the runner
 * actually observed instead of assuming it.
 */
export function planWorktrees(
  worktrees: readonly ObservedWorktree[] = [],
  leases: readonly LeaseRecord[] = [],
  options: PlanWorktreesOptions = {}
): PlannedWorktree[] {
  const unreadableLeases = Array.isArray(options.unreadableLeases) ? options.unreadableLeases : []
  const leaseScanFailed = options.leaseScanFailed === true
  const resolvePath = options.physicalPathOf ?? physicalWorktreePath
  const unresolvedLeasePaths: string[] = []
  const physicalLeases = leases.map((lease) => {
    const path = lease?.identity?.worktree
    if (typeof path !== 'string' || path === '') return lease
    let physicalPath: string | null = null
    try {
      physicalPath = resolvePath(path)
    } catch {
      // A custom resolver is still untrusted evidence: its failure protects all.
    }
    if (typeof physicalPath !== 'string' || physicalPath === '') {
      unresolvedLeasePaths.push(lease.runId ?? 'unknown')
      return { ...lease, physicalWorktreePathResolved: false }
    }
    return {
      ...lease,
      physicalWorktreePath: physicalPath,
      physicalWorktreePathResolved: true,
    }
  })
  return worktrees.map((worktree) => {
    let physicalPath = worktree.physicalPathResolved ? worktree.physicalPath : null
    if (!worktree.physicalPathResolved) {
      try {
        physicalPath = resolvePath(worktree.path)
      } catch {
        // An unresolved checkout path is refused by the planner below.
      }
    }
    const physicalPathResolved = typeof physicalPath === 'string' && physicalPath !== ''
    return {
      ...worktree,
      plan: planWorktreeReuse({
        worktree: {
          ...worktree,
          physicalPath,
          physicalPathResolved,
          unresolvedLeasePaths,
        },
        origin: worktree.origin,
        leases: physicalLeases,
        unreadableLeases,
        leaseScanFailed,
        isProcessAlive: options.isProcessAlive,
        host: options.host,
        probe: options.probe,
      }),
    }
  })
}

/** What the report command is given: what to read, and how. */
export interface CollectReportOptions {
  repo?: string | null
  leaseDir?: string | null
  refresh?: boolean
  now?: string | null
  dockerResources?: DockerResource[]
  inventoryErrors?: InventoryError[]
  runId?: string | null
  host?: string
  probe?: ProcessProbe
  rebuildDigests?: Record<string, string>
  runCommand?: RunCommand
}

/**
 * The report, from what the runner observed.
 *
 * Every read that failed is carried into the decision: a lease record that
 * could not be read, a lease scan that failed, an ignored list that could not
 * be read, and a remote branch the remote does not hold. Each of them protects
 * what it may name, and the report says which.
 */
export const collectReportEffect = ({
  repo = null,
  leaseDir = null,
  refresh = false,
  now = null,
  dockerResources: resources = [],
  inventoryErrors = [],
  runId = null,
  host = hostname(),
  probe = processIsAlive,
  rebuildDigests = {},
  runCommand = spawnSync as unknown as RunCommand,
}: CollectReportOptions = {}) =>
  Effect.gen(function* () {
    const directory = leaseDir ?? leaseDirectory(process.env)
    const evidence = yield* readLeaseEvidenceEffect(directory)
    // The records that could not be read, and the records that are not yet valid,
    // are evidence of an unknown owner. They protect everything they may name.
    const unreadableLeases = [...evidence.unreadable, ...evidence.future]
    // The liveness probe the model is given is bounded: it answers "the owner is
    // absent" only when the owner names this host, the probe ran, and no process
    // holds the recorded pid. Every other answer is "alive", because an owner
    // that cannot be shown to be absent protects what it may name.
    const isProcessAlive = boundedLivenessProbe({ host, probe })
    const inventory = inventoryOwnedResources({
      runId,
      leases: evidence.leases,
      unreadableLeases,
      dockerResources: resources,
      identity: null,
      isProcessAlive,
      host,
      probe,
    })
    const worktreeInventory: WorktreeInventory = repo
      ? yield* worktreesOfEffect(repo, { refresh, rebuildDigests, runCommand })
      : { worktrees: [], fetch: { requested: false, ok: false, error: null } }
    const { worktrees, fetch } = worktreeInventory
    const readErrors: InventoryError[] = [
      ...(Array.isArray(inventoryErrors) ? inventoryErrors : []),
      ...(worktreeInventory.inventoryError ? [worktreeInventory.inventoryError] : []),
    ]
    const plans = planWorktrees(worktrees, evidence.leases, {
      unreadableLeases,
      leaseScanFailed: evidence.scanError !== null,
      isProcessAlive,
      host,
      probe,
    })
    const report: CollectedReport = eligibilityReport({
      resources: inventory.resources,
      worktrees: plans,
      disk: diskTelemetry({ worktrees }),
      now: now ?? new Date().toISOString(),
    }) as unknown as CollectedReport
    report.leaseDirectory = directory
    report.leases = evidence.leases.length
    // The unreadable records are preserved and named: their ownership is unknown,
    // so nothing may be reclaimed on their account.
    report.unreadableLeaseRecords = evidence.unreadable
    report.futureLeaseRecords = evidence.future
    report.leaseScanError = evidence.scanError
    report.repository = repo
    report.inventoryErrors = readErrors
    report.inventoryComplete = readErrors.length === 0
    // What the reuse decision was made from, and what it could not see. The
    // lease records are the only ownership this report knows; a checkout held by
    // a session or a task outside the lease model is invisible here, so an
    // eligible checkout is not a clearance to remove it.
    report.ownershipSources = ['lease']
    report.ownershipBoundary =
      'the reuse decision is made from the lease records alone; a checkout held by an owner outside the lease model is not visible here, so an eligible checkout is not a clearance to remove it'
    // What the fetch actually did, not what was asked of it. A fetch that was
    // not requested refreshed nothing, and a fetch that failed left the local
    // refs stale, so neither is reported as a refresh.
    report.originRefreshed = fetch.requested && fetch.ok
    report.fetchRequested = fetch.requested
    report.fetchError = fetch.error
    report.preservation = preservationProof({
      resources: inventory.resources,
      worktrees: plans,
      inventoryErrors: readErrors,
    })
    return { report, fetch, inventoryErrors: readErrors }
  })

/** {@link collectReportEffect} for synchronous callers. */
export function collectReport(options: CollectReportOptions = {}): {
  report: CollectedReport
  fetch: FetchOutcome
  inventoryErrors: InventoryError[]
} {
  return runHostSync(collectReportEffect(options))
}

/** The command line this report was invoked with. */
interface ReportArgs {
  report: string | null
  repo: string | null
  leaseDir: string | null
  fetch: boolean
}

function parseArgs(argv: readonly string[]): ReportArgs {
  const args: ReportArgs = { report: null, repo: null, leaseDir: null, fetch: false }
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index]
    if (flag === '--report') args.report = argv[++index] ?? null
    else if (flag === '--repo') args.repo = argv[++index] ?? null
    else if (flag === '--lease-dir') args.leaseDir = argv[++index] ?? null
    else if (flag === '--fetch') args.fetch = true
  }
  return args
}

/** What the command is given: its arguments and every seam it writes through. */
export interface ReportCommandOptions {
  argv?: readonly string[]
  env?: Record<string, string | undefined>
  runCommand?: RunCommand
  writeReport?: (path: string, content: string) => void
  writeOutput?: (text: string) => unknown
}

export const mainEffect = ({
  argv = process.argv.slice(2),
  env = process.env,
  runCommand = spawnSync as unknown as RunCommand,
  writeReport = writeFileSync,
  writeOutput = (text: string) => process.stdout.write(text),
}: ReportCommandOptions = {}) =>
  Effect.gen(function* () {
    const args = parseArgs(argv)
    const dockerInventory = yield* dockerResourceInventoryEffect(runCommand)
    const { report, fetch, inventoryErrors } = yield* collectReportEffect({
      repo: args.repo,
      leaseDir: args.leaseDir,
      refresh: args.fetch,
      dockerResources: dockerInventory.resources,
      inventoryErrors: dockerInventory.errors,
      runId: env.ADEA_INTEGRATION_RUN_ID ?? null,
      runCommand,
    })
    const serialized = `${JSON.stringify(report, null, 2)}\n`
    const summary = report.summary as
      | { eligibleResources: number; eligibleWorktrees: number; preserved: number }
      | undefined
    if (args.report) {
      const target = args.report
      yield* hostSync(() => writeReport(target, serialized))
      yield* hostSync(() =>
        writeOutput(
          `wrote ${args.report}: ${summary?.eligibleResources} eligible resource(s), ` +
            `${summary?.eligibleWorktrees} reusable checkout(s), ` +
            `${summary?.preserved} preserved\n`
        )
      )
    } else {
      yield* hostSync(() => writeOutput(serialized))
    }
    // The report is the output. Nothing is removed here, and nothing may be.
    if (!report.preservation.ok) process.exitCode = 1
    // A refresh that was asked for and did not happen leaves the origin
    // unverified, so the report says nothing is fresh. It fails closed, and it
    // says so in its exit status.
    if (fetch.requested && !fetch.ok) process.exitCode = 1
    // A lease directory that could not be read leaves the ownership unknown, so
    // nothing may be reclaimed on its account. It fails closed, and it says so.
    if (report.leaseScanError) process.exitCode = 1
    if (inventoryErrors.length > 0) process.exitCode = 1
  })

/** The command: writes the report and sets a failing exit code when it cannot vouch for it. */
export function main(options: ReportCommandOptions = {}): void {
  runHostSync(mainEffect(options))
}

if (import.meta.main) main()
