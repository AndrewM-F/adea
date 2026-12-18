#!/usr/bin/env node
// Opt-in Vite+ cache proof for the real `orch:build` graph (vite.config.ts, scripts/orchestration/orch-graph.ts). It runs the build
// graph once and reports what the task cache did; it changes nothing the required lanes run.
//
//   node scripts/orchestration/vite-plus-proof.ts [options]
//     --expect cold|warm        assert the cache hit pattern: cold = no hit, warm = every cacheable task hit
//     --fresh                   assert no workspace has a `dist` before the run
//     --expect-manifest <sha>   assert the sha256 over every workspace's `dist` afterwards
//
// The toolchain identity is the graph's own: every task fingerprints `ORCH_TOOLCHAIN` (the framework's toolchain-identity),
// computed from the node and bun that `vp` runs, so this script adds none.
// The root tsconfig targets ES2022; these scripts sort arrays and need the ES2023 array lib for `toSorted`.
/// <reference lib="es2023.array" />
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { Effect } from 'effect'

import { type HostOperationFailure, hostSync, runHostSync } from '../tooling/host-effect.ts'
import { buildTasks, discoverWorkspaces } from './orch-graph.ts'
import { expectedId } from '@adea-ai/app-framework/toolchain-identity'

const callerRoot = resolve(fileURLToPath(import.meta.url), '../../..')
export const TASK = 'orch:build'

/** One task that missed the cache, and why. */
export interface VpMiss {
  readonly command: string
  readonly reason: string
}

/** The cache summary one `vp run` printed. */
export interface VpRunSummary {
  readonly hits: number
  readonly total: number
  readonly missed: readonly VpMiss[]
  readonly toolchain: string | null
}

/** The cache counts a pattern is judged by. */
export interface VpCacheCounts {
  readonly hits: number
  readonly total: number
}

/** The cacheable tasks of the build graph, as the graph itself declares them. */
export interface GraphExpectation {
  readonly cacheableTasks: number
  readonly totalTasks: number
  readonly taskNames: string[]
}

/** One workspace's build output, as it was recorded. */
export interface OwnedManifestFile {
  readonly path: string
  readonly sha: string
}

/** A recorded manifest: the digest over every output and the files it covers. */
export interface OwnedManifest {
  readonly sha: string
  readonly count: number
  readonly files?: readonly OwnedManifestFile[]
}

/** The named differences between two recorded manifests. */
export interface ManifestComparison {
  readonly identical: boolean
  readonly reason: string
  readonly missing: string[]
  readonly extra: string[]
  readonly differing: string[]
}

/** Parse `vp run` output into the cache summary, the missed tasks, and the toolchain id the tasks fingerprinted. */
export function parseVpOutput(output: string): VpRunSummary {
  const summary = /vp run: (\d+)\/(\d+) cache hit/.exec(output)
  if (!summary) throw new Error(`vp run ${TASK} printed no cache summary`)
  const missed = [...output.matchAll(/^(.+?) ○ cache miss: (.+?)(?:, executing)?$/gm)].map((m) => ({
    command: m[1].replace(/^.*\bORCH_TOOLCHAIN=\S+ env -u FORCE_COLOR /, ''),
    reason: m[2],
  }))
  const toolchain = /ORCH_TOOLCHAIN=(\S+)/.exec(output)?.[1] ?? null
  return { hits: Number(summary[1]), total: Number(summary[2]), missed, toolchain }
}

/**
 * The cacheable tasks of the build graph, derived from the graph itself.
 *
 * The count is a property of the workspaces and their scripts, not a constant: a
 * workspace that gains or loses a build script changes it, and so does a rule
 * that stops caching a build. Deriving the expectation keeps the qualification
 * honest — a literal would keep asserting a number the graph no longer has.
 */
export function graphExpectation(root: string, toolchainId: string): GraphExpectation {
  const tasks = buildTasks(root, toolchainId)
  const group = tasks[TASK]
  if (!group) throw new Error(`the build graph has no ${TASK} task`)
  const names = (group.dependsOn ?? []).filter((name) => tasks[name]?.cache !== false)
  return {
    cacheableTasks: names.length,
    totalTasks: (group.dependsOn ?? []).length,
    taskNames: names,
  }
}

/** The cache summary a fully restored run prints, derived from the graph. */
export function expectedSummary(expectation: { cacheableTasks: number }): string {
  return `${expectation.cacheableTasks}/${expectation.cacheableTasks} cache hit`
}

/**
 * Whether a run matches the expected cache pattern.
 *
 * `cold` allows no hit, `warm` needs every cacheable task to hit, and
 * `partial` is a restore that covered only some of them. When an expectation is
 * given, the run's own total must also be the graph's count: a run that reports
 * a different graph is not the graph under qualification.
 */
export function matchesPattern(
  result: VpCacheCounts,
  pattern: string,
  expectation?: { cacheableTasks: number } | null
): boolean {
  const total = expectation?.cacheableTasks ?? result.total
  if (pattern === 'cold') return result.hits === 0 && result.total === total && result.total > 0
  if (pattern === 'warm') return result.hits === total && result.total === total && result.total > 0
  if (pattern === 'partial')
    return result.hits > 0 && result.hits < result.total && result.total === total
  throw new Error(`unknown pattern ${pattern}`)
}

const distFiles = (root: string, dir: string): Effect.Effect<string[], HostOperationFailure> =>
  hostSync(() => {
    const dist = join(root, dir, 'dist')
    if (!existsSync(dist)) return []
    return readdirSync(dist, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name))
      .toSorted()
  })

/** sha256 over the relative path and content of every workspace's `dist` output, plus the file count. */
export const distManifestEffect = (
  root: string
): Effect.Effect<{ sha: string; count: number }, HostOperationFailure> =>
  Effect.gen(function* () {
    const hash = createHash('sha256')
    let count = 0
    for (const { dir } of yield* hostSync(() => discoverWorkspaces(root)))
      for (const file of yield* distFiles(root, dir)) {
        const bytes = yield* hostSync(() => readFileSync(file))
        hash.update(`${relative(root, file)}\0`)
        hash.update(bytes)
        hash.update('\0')
        count += 1
      }
    return { sha: hash.digest('hex'), count }
  })

/** sha256 over the relative path and content of every workspace's `dist` output, plus the file count. */
export function distManifest(root: string): { sha: string; count: number } {
  return runHostSync(distManifestEffect(root))
}

const withDist = (root: string) =>
  Effect.gen(function* () {
    const workspaces = yield* hostSync(() => discoverWorkspaces(root))
    return yield* Effect.filter(workspaces, ({ dir }) =>
      Effect.map(distFiles(root, dir), (files) => files.length > 0)
    )
  })

/**
 * The output directories the build graph declares for its cacheable build tasks.
 *
 * These are the outputs the qualification owns. Nothing else is read, compared or
 * removed: a file outside them belongs to the workspace, not to the cache.
 */
export function ownedOutputs(root: string, toolchainId: string): string[] {
  const tasks = buildTasks(root, toolchainId)
  const group = tasks[TASK]
  const names = (group?.dependsOn ?? []).filter((name) => tasks[name]?.cache !== false)
  const directories = new Set<string>()
  for (const name of names) {
    const cache = tasks[name]?.cache
    if (!cache) continue
    for (const glob of cache.output ?? []) {
      const [prefix] = glob.split('*')
      const directory = prefix.replace(/\/$/, '')
      if (directory) directories.add(directory)
    }
  }
  return [...directories].toSorted()
}

/** Every file under one owned output directory, relative to the root. */
const ownedFiles = (
  root: string,
  directory: string
): Effect.Effect<string[], HostOperationFailure> =>
  hostSync(() => {
    const base = join(root, directory)
    if (!existsSync(base)) return []
    return readdirSync(base, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => relative(root, join(entry.parentPath, entry.name)))
      .toSorted()
  })

/** The manifest of one owned output tree. */
interface OwnedOutputManifest {
  sha: string
  count: number
  outputs: string[]
  files: OwnedManifestFile[]
}

/** The manifest of exactly the declared owned outputs. */
export const ownedOutputManifestEffect = (
  root: string,
  toolchainId: string
): Effect.Effect<OwnedOutputManifest, HostOperationFailure> =>
  Effect.gen(function* () {
    const hash = createHash('sha256')
    const files: OwnedManifestFile[] = []
    for (const directory of yield* hostSync(() => ownedOutputs(root, toolchainId)))
      for (const file of yield* ownedFiles(root, directory)) {
        const bytes = yield* hostSync(() => readFileSync(join(root, file)))
        hash.update(`${file}\0`)
        hash.update(bytes)
        hash.update('\0')
        files.push({ path: file, sha: createHash('sha256').update(bytes).digest('hex') })
      }
    return {
      sha: hash.digest('hex'),
      count: files.length,
      outputs: yield* hostSync(() => ownedOutputs(root, toolchainId)),
      files,
    }
  })

/** The manifest of exactly the declared owned outputs. */
export function ownedOutputManifest(root: string, toolchainId: string): OwnedOutputManifest {
  return runHostSync(ownedOutputManifestEffect(root, toolchainId))
}

/**
 * Removes the declared owned outputs, and nothing else.
 *
 * Only the directories the graph declares as its build outputs are removed, so
 * the workspace's own files are never touched. The count of the removed files is
 * returned, so a caller can tell a cleared tree from one that had no outputs.
 */
export const clearOwnedOutputsEffect = (
  root: string,
  toolchainId: string
): Effect.Effect<number, HostOperationFailure> =>
  Effect.gen(function* () {
    let removed = 0
    for (const directory of yield* hostSync(() => ownedOutputs(root, toolchainId))) {
      for (const file of yield* ownedFiles(root, directory)) {
        yield* hostSync(() => rmSync(join(root, file), { force: true }))
        removed += 1
      }
    }
    return removed
  })

/** Removes the declared owned outputs, and nothing else, returning the count of removed files. */
export function clearOwnedOutputs(root: string, toolchainId: string): number {
  return runHostSync(clearOwnedOutputsEffect(root, toolchainId))
}

/**
 * Whether two recorded manifests describe the same bytes.
 *
 * Two empty manifests are not the same build: a manifest without outputs proves
 * nothing, so an empty one never matches.
 */
export function compareManifests(
  expected: OwnedManifest | null | undefined,
  actual: OwnedManifest | null | undefined
): ManifestComparison {
  const same: ManifestComparison = {
    identical: true,
    reason: '',
    missing: [],
    extra: [],
    differing: [],
  }
  if (!expected?.count || !actual?.count) {
    return { ...same, identical: false, reason: 'an empty manifest proves nothing' }
  }
  if (expected.sha === actual.sha) return same
  const expectedFiles = new Map((expected.files ?? []).map((file) => [file.path, file.sha]))
  const actualFiles = new Map((actual.files ?? []).map((file) => [file.path, file.sha]))
  return {
    identical: false,
    reason: `the outputs differ (${expected.sha} against ${actual.sha})`,
    missing: [...expectedFiles.keys()].filter((path) => !actualFiles.has(path)).toSorted(),
    extra: [...actualFiles.keys()].filter((path) => !expectedFiles.has(path)).toSorted(),
    differing: [...expectedFiles.keys()]
      .filter((path) => actualFiles.has(path) && actualFiles.get(path) !== expectedFiles.get(path))
      .toSorted(),
  }
}

/** Reads a recorded manifest file: the sha and the file count it holds. */
const readManifestFile = (path: string) =>
  Effect.gen(function* () {
    const lines = (yield* hostSync(() => readFileSync(path, 'utf8'))).trim().split('\n')
    const [sha, count] = (lines[0] ?? '').split(/\s+/)
    if (!sha || count === undefined)
      return yield* Effect.fail(new Error(`${path} holds no manifest`))
    const files = lines.slice(1).flatMap((line) => {
      const [fileSha, ...rest] = line.split(/\s+/)
      return fileSha && rest.length ? [{ path: rest.join(' '), sha: fileSha }] : []
    })
    return { sha, count: Number(count), files }
  })

/** The named differences, in a form a failing lane can report. */
function describeDifferences(result: ManifestComparison): string {
  const parts: string[] = []
  if (result.missing.length) parts.push(`missing: ${result.missing.join(', ')}`)
  if (result.extra.length) parts.push(`extra: ${result.extra.join(', ')}`)
  if (result.differing.length) parts.push(`different bytes: ${result.differing.join(', ')}`)
  return parts.join('; ')
}

function check(label: string, condition: boolean, detail?: string): void {
  console.log(`${condition ? 'PASS' : 'FAIL'} ${label}${detail ? ` — ${detail}` : ''}`)
  if (!condition) process.exitCode = 1
}

const SHA256 = /^[0-9a-f]{64}$/
const FLAGS = new Set([
  '--expect',
  '--expect-manifest',
  '--fresh',
  '--print-expectation',
  '--print-manifest',
  '--check-pass',
  '--log',
  '--clear-outputs',
  '--compare-manifest',
])
const PASS_PATTERNS = new Set(['cold', 'warm', 'partial', 'observed'])

function value(args: readonly string[], flag: string): string | null {
  const index = args.indexOf(flag)
  if (index === -1) return null
  const found = args[index + 1]
  if (found === undefined || found.startsWith('--')) throw new Error(`${flag} needs a value`)
  return found
}

/**
 * Validate the command line before anything runs. A warm run must name the cold run's dist manifest: without it the
 * restored outputs would never be compared with what the cold run built, and a warm "proof" would only count hits.
 * A cold run needs no earlier manifest.
 */
export function parseArgs(args: readonly string[]): {
  wanted: string | null
  manifest: string | null
  fresh: boolean
  pass: string | null
  log: string | null
  printExpectation: boolean
  printManifest: boolean
  clearOutputs: boolean
  compare: string | null
} {
  const unknown = args.filter((arg) => arg.startsWith('--') && !FLAGS.has(arg))
  if (unknown.length) throw new Error(`unknown option ${unknown.join(', ')}`)
  const wanted = value(args, '--expect')
  const manifest = value(args, '--expect-manifest')
  const pass = value(args, '--check-pass')
  const log = value(args, '--log')
  if (wanted !== null && wanted !== 'cold' && wanted !== 'warm')
    throw new Error(`--expect must be cold or warm, not ${wanted}`)
  if (manifest !== null && !SHA256.test(manifest))
    throw new Error('--expect-manifest must be a lowercase 64-character sha256')
  if (wanted === 'warm' && manifest === null)
    throw new Error('--expect warm requires --expect-manifest <the cold run sha256>')
  if (pass !== null && !PASS_PATTERNS.has(pass))
    throw new Error(`--check-pass must be one of ${[...PASS_PATTERNS].join(', ')}, not ${pass}`)
  if (pass !== null && log === null) throw new Error('--check-pass requires --log <the build log>')
  if (log !== null && pass === null) throw new Error('--log requires --check-pass')
  const printExpectation = args.includes('--print-expectation')
  const printManifest = args.includes('--print-manifest')
  const clearOutputs = args.includes('--clear-outputs')
  const compare = value(args, '--compare-manifest')
  const exclusive = [
    wanted !== null,
    pass !== null,
    printExpectation,
    printManifest,
    clearOutputs,
    compare !== null,
  ].filter(Boolean).length
  if (exclusive > 1) throw new Error('only one expectation may be asked for at a time')
  if (compare !== null && compare.split(',').length !== 2)
    throw new Error('--compare-manifest needs two manifest files, separated by a comma')
  return {
    wanted,
    manifest,
    fresh: args.includes('--fresh'),
    pass,
    log,
    printExpectation,
    printManifest,
    clearOutputs,
    compare,
  }
}

/** The manifest of the declared owned outputs, as it is recorded. */
const ownedManifest = (root: string) =>
  Effect.flatMap(
    hostSync(() => expectedId(root)),
    (toolchainId) => ownedOutputManifestEffect(root, toolchainId)
  )

/**
 * The manifest of the declared owned outputs, as it is recorded.
 *
 * A manifest without outputs proves nothing, so it is refused: two empty
 * manifests must never pass a comparison.
 */
export function recordedManifest(owned: OwnedManifest | null): {
  sha: string
  count: number
} | null {
  if (!owned || owned.count === 0) return null
  return { sha: owned.sha, count: owned.count }
}

/** One proof run: parse the command line, then do the one thing it asks for. */
const proofEffect = (args: readonly string[]) =>
  Effect.gen(function* () {
    const {
      wanted,
      manifest,
      fresh,
      pass,
      log,
      printExpectation,
      printManifest,
      clearOutputs,
      compare,
    } = yield* Effect.try({ try: () => parseArgs(args), catch: (error) => error as Error })
    const toolchainId = hostSync(() => expectedId(callerRoot))
    if (clearOutputs) {
      // Only the outputs the graph declares are removed, so the workspace's own
      // files are never touched.
      const removed = yield* clearOwnedOutputsEffect(callerRoot, yield* toolchainId)
      console.log(`cleared ${removed} owned output files`)
      return
    }
    if (compare !== null) {
      const [left, right] = compare.split(',')
      const result = compareManifests(yield* readManifestFile(left), yield* readManifestFile(right))
      check(
        'the restored outputs are the same bytes',
        result.identical,
        [result.reason, describeDifferences(result)].filter(Boolean).join(' — ')
      )
      return
    }
    if (printExpectation) {
      // The expectation a fully restored run must reach, derived from the graph.
      const id = yield* toolchainId
      const expectation = yield* hostSync(() => graphExpectation(callerRoot, id))
      console.log(expectedSummary(expectation))
      return
    }
    if (printManifest) {
      // The manifest of the declared owned outputs, so two passes can be compared.
      // An empty manifest proves nothing, so it is refused: two empty manifests
      // must never pass a comparison.
      const owned = yield* ownedManifest(callerRoot)
      const recorded = recordedManifest(owned)
      if (!recorded) {
        process.stderr.write('the declared owned outputs are empty; there is nothing to compare\n')
        process.exitCode = 1
        return
      }
      console.log(`${recorded.sha} ${recorded.count}`)
      for (const file of owned.files) console.log(`${file.sha}  ${file.path}`)
      return
    }
    if (pass) {
      // A recorded build log is checked against the graph, so a pass is judged by
      // the graph it ran and not by a number written down earlier. parseArgs refuses `--check-pass`
      // without `--log`, so the log is named here.
      const output = yield* hostSync(() => readFileSync(log!, 'utf8'))
      const result = yield* Effect.try({
        try: () => parseVpOutput(output),
        catch: (error) => error as Error,
      })
      const id = result.toolchain ?? (yield* toolchainId)
      const expectation = yield* hostSync(() => graphExpectation(callerRoot, id))
      const detail = `${result.hits}/${result.total} of ${expectation.cacheableTasks} graph tasks`
      if (pass === 'observed') {
        console.log(`observed: ${detail}`)
        const missed = result.missed.map((m) => `${m.command} (${m.reason})`)
        if (missed.length) console.log(`misses:\n  ${missed.join('\n  ')}`)
        return
      }
      const matches = yield* Effect.try({
        try: () => matchesPattern(result, pass, expectation),
        catch: (error) => error as Error,
      })
      check(`expected ${pass}`, matches, detail)
      return
    }
    if (fresh) {
      const built = (yield* withDist(callerRoot)).map(({ dir }) => dir)
      check('no workspace has a dist before the run', built.length === 0, built.join(', '))
    }
    const run = yield* hostSync(() =>
      spawnSync(join(callerRoot, 'node_modules/.bin/vp'), ['run', '--cache', TASK], {
        cwd: callerRoot,
        encoding: 'utf8',
        env: { ...process.env, NO_COLOR: '1' },
        maxBuffer: 64 * 1024 * 1024,
      })
    )
    const output = `${run.stdout}${run.stderr}`
    // The raw `vp run` output stays in the job log, so a miss can be read without trusting the wrapper's summary.
    if (process.env.GITHUB_ACTIONS)
      console.log(`::group::raw vp run ${TASK} output\n${output}\n::endgroup::`)
    if (run.status !== 0) {
      process.stderr.write(output)
      return yield* Effect.fail(new Error(`vp run ${TASK} failed (exit ${run.status})`))
    }
    const result = yield* Effect.try({
      try: () => parseVpOutput(output),
      catch: (error) => error as Error,
    })
    const dist = yield* distManifestEffect(callerRoot)
    const id = result.toolchain ?? (yield* toolchainId)
    const expectation = yield* hostSync(() => graphExpectation(callerRoot, id))
    console.log(`vite-plus proof (${TASK}): ${result.hits}/${result.total} cache hit`)
    console.log(`expected cache: ${expectedSummary(expectation)}`)
    console.log(`toolchain: ${result.toolchain}`)
    console.log(`dist outputs: ${dist.count} files, sha256 ${dist.sha}`)
    const missed = result.missed.map((m) => `${m.command} (${m.reason})`)
    if (missed.length) console.log(`misses:\n  ${missed.join('\n  ')}`)
    const stepSummary = process.env.GITHUB_STEP_SUMMARY
    if (stepSummary)
      yield* hostSync(() =>
        appendFileSync(
          stepSummary,
          `### Vite+ proof, \`${TASK}\` (${wanted ?? 'observed'})\n\n- toolchain: \`${result.toolchain}\`\n- cache: ${result.hits}/${result.total} hit\n- dist: ${dist.count} files, sha256 \`${dist.sha}\`\n${missed.map((m) => `- miss: ${m}`).join('\n')}\n`
        )
      )
    if (wanted)
      check(
        `expected ${wanted}`,
        matchesPattern(result, wanted, expectation),
        `${result.hits}/${result.total} of ${expectation.cacheableTasks} graph tasks`
      )
    if (manifest) check('dist manifest matches', dist.sha === manifest, dist.sha)
    const builtWorkspaces = (yield* withDist(callerRoot)).length
    check(
      'dist was emitted',
      dist.count > 0,
      `${dist.count} files in ${builtWorkspaces} workspaces`
    )
  })

// Importable for tests; only a direct run does anything.
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  runHostSync(proofEffect(process.argv.slice(2)))
