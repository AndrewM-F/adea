#!/usr/bin/env node
// Prepare a Release Please-shaped version change from a clean, verified main.
// This only edits local source files. It never creates tags or publishes assets.
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { Effect } from 'effect'
import { checkedHostCommandEffect } from '../tooling/host-command.ts'
import {
  type HostOperationFailure,
  hostNative,
  hostSync,
  runHostEffect,
  runHostMain,
} from '../tooling/host-effect.ts'

const root = resolve(import.meta.dirname, '../..')

/** A parsed JSON object: every field is read defensively. */
type JsonRecord = Record<string, unknown>

/** One `extra-files` mapping in release-please-config.json. */
interface ManifestExtraFile {
  readonly type?: unknown
  readonly jsonpath?: unknown
  readonly path: string
}

/** One package manifest the version change rewrites. */
interface VersionedManifest {
  readonly filePath: string
  readonly data: JsonRecord
}

/** What a version change would do, and the exact commit it was prepared from. */
export interface ReleasePlan {
  readonly source: string
  readonly previousVersion: string
  readonly version: string
  readonly files: string[]
}

export interface PrepareOptions {
  readonly rootDir: string
  readonly version: string
  readonly apply?: boolean
  /** A git runner for tests; the default owns a real `git` process. */
  readonly runGit?: (rootDir: string, args: readonly string[]) => string | PromiseLike<string>
}

/** The version arguments of one invocation. */
export interface PrepareArguments {
  readonly version: string
  readonly apply: boolean
}

function git(
  rootDir: string,
  args: readonly string[]
): Effect.Effect<string, HostOperationFailure> {
  return checkedHostCommandEffect('git', args, { cwd: rootDir, capture: true, timeoutMs: 60_000 })
}

function parseVersion(version: string): number[] {
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(version)
  if (!match) throw new Error(`expected a stable x.y.z version, received ${version}`)
  return match.slice(1).map(Number)
}

function compareVersions(left: string, right: string): number {
  const a = parseVersion(left)
  const b = parseVersion(right)
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] - b[i]
  return 0
}

function json(path: string): Effect.Effect<JsonRecord, HostOperationFailure> {
  return hostSync(() => JSON.parse(readFileSync(path, 'utf8')) as JsonRecord)
}

function fail(message: string): Effect.Effect<never, Error> {
  return Effect.fail(new Error(message))
}

/** Validate a local version proposal; apply only after source and remote refs agree. */
export function prepareLocalReleaseVersionEffect({
  rootDir,
  version,
  apply = false,
  runGit,
}: PrepareOptions): Effect.Effect<ReleasePlan, Error | HostOperationFailure> {
  const run = (target: string, args: readonly string[]) =>
    runGit ? hostNative(async () => runGit(target, args)) : git(target, args)
  return Effect.gen(function* () {
    const target = resolve(rootDir)
    yield* hostSync(() => parseVersion(version))

    if (yield* run(target, ['status', '--porcelain']))
      return yield* fail('working tree must be clean before preparing a release version')

    const head = yield* run(target, ['rev-parse', 'HEAD'])
    const remoteRefs = yield* run(target, [
      'ls-remote',
      '--refs',
      'origin',
      'refs/heads/main',
      `refs/tags/v${version}`,
    ])
    const refs = new Map(
      remoteRefs
        .split('\n')
        .filter(Boolean)
        .map((line) => {
          const [sha, ref] = line.split(/\s+/)
          return [ref, sha] as const
        })
    )
    if (!refs.has('refs/heads/main'))
      return yield* fail('could not verify origin/main; refusing version preparation')
    if (refs.get('refs/heads/main') !== head)
      return yield* fail('HEAD is not the exact current origin/main commit')
    if (refs.has(`refs/tags/v${version}`))
      return yield* fail(`release tag v${version} already exists`)
    if (yield* run(target, ['tag', '--list', `v${version}`]))
      return yield* fail(`local release tag v${version} already exists`)

    const manifestPath = resolve(target, '.release-please-manifest.json')
    const manifest = yield* json(manifestPath)
    const current = manifest['.']
    if (typeof current !== 'string')
      return yield* fail('Release Please root version is missing from manifest')
    if (compareVersions(version, current) <= 0)
      return yield* fail(`proposed version ${version} must be greater than current ${current}`)

    const config = yield* json(resolve(target, 'release-please-config.json'))
    const extraFiles = Array.isArray(config['extra-files']) ? config['extra-files'] : []
    const packagePaths = ['package.json']
    for (const entry of extraFiles as ManifestExtraFile[]) {
      if (entry.type !== 'json' || entry.jsonpath !== '$.version')
        return yield* fail(`unsupported Release Please extra-file mapping: ${entry.path}`)
      packagePaths.push(entry.path)
    }
    const packageFiles: VersionedManifest[] = []
    for (const path of new Set(packagePaths)) {
      const filePath = resolve(target, path)
      const data = yield* json(filePath)
      if (data.version !== current)
        return yield* fail(`${path} version ${data.version} does not match manifest ${current}`)
      packageFiles.push({ filePath, data })
    }

    const changelogPath = resolve(target, 'CHANGELOG.md')
    const changelog = yield* hostSync(() => readFileSync(changelogPath, 'utf8'))
    const changes = yield* run(target, ['log', '--format=%s', `v${current}..HEAD`])
    const rows = changes
      .split('\n')
      .filter(Boolean)
      .map((subject) => `* ${subject}`)
    const releaseNotes = `## ${version}\n\n${rows.length ? rows.join('\n') : '* No conventional commits since the previous release.'}\n\n`
    const nextChangelog = changelog.replace(
      /^(# Changelog\s*\n+)/,
      (heading: string) => `${heading}${releaseNotes}`
    )
    if (nextChangelog === changelog)
      return yield* fail('CHANGELOG.md does not start with the expected heading')

    const plan: ReleasePlan = {
      source: head,
      previousVersion: current,
      version,
      files: [...packagePaths, '.release-please-manifest.json', 'CHANGELOG.md'],
    }
    if (!apply) return plan

    yield* hostSync(() => {
      for (const { filePath, data } of packageFiles) {
        data.version = version
        writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`)
      }
      manifest['.'] = version
      writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
      writeFileSync(changelogPath, nextChangelog)
    })
    return plan
  })
}

/** Promise form for callers outside Effect; failures keep their original error values. */
export function prepareLocalReleaseVersion(options: PrepareOptions): Promise<ReleasePlan> {
  return runHostEffect(prepareLocalReleaseVersionEffect(options))
}

export function parseArguments(args: readonly string[]): PrepareArguments {
  const versions = args.filter((arg) => !arg.startsWith('--'))
  const flags = args.filter((arg) => arg.startsWith('--'))
  if (versions.length !== 1 || flags.some((flag) => flag !== '--apply') || flags.length > 1)
    throw new Error(
      'usage: node scripts/release/prepare-local-release-version.ts <x.y.z> [--apply]'
    )
  return { version: versions[0], apply: flags.includes('--apply') }
}

function mainEffect(args: readonly string[]): Effect.Effect<void, Error | HostOperationFailure> {
  return Effect.gen(function* () {
    const { version, apply } = yield* hostSync(() => parseArguments(args))
    const plan = yield* prepareLocalReleaseVersionEffect({ rootDir: root, version, apply })
    yield* Effect.sync(() =>
      console.log(JSON.stringify({ ...plan, mode: apply ? 'applied' : 'dry-run' }, null, 2))
    )
  })
}

if (import.meta.main) {
  try {
    await runHostMain(mainEffect(process.argv.slice(2)))
  } catch (error) {
    console.error(error instanceof Error ? error.message : error)
    process.exitCode = 1
  }
}
