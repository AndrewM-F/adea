#!/usr/bin/env node
// Prepare a Release Please-shaped version change from a clean, verified main.
// This only edits local source files. It never creates tags or publishes assets.
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { spawnSync } from 'node:child_process'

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
  readonly runGit?: (rootDir: string, args: readonly string[]) => string
}

/** The version arguments of one invocation. */
export interface PrepareArguments {
  readonly version: string
  readonly apply: boolean
}

function git(rootDir: string, args: readonly string[]): string {
  const result = spawnSync('git', [...args], { cwd: rootDir, encoding: 'utf8' })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(result.stderr.trim() || `git ${args.join(' ')} failed`)
  return result.stdout.trim()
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

function json(path: string): JsonRecord {
  return JSON.parse(readFileSync(path, 'utf8')) as JsonRecord
}

/** Validate a local version proposal; apply only after source and remote refs agree. */
export function prepareLocalReleaseVersion({
  rootDir,
  version,
  apply = false,
  runGit = git,
}: PrepareOptions): ReleasePlan {
  const target = resolve(rootDir)
  parseVersion(version)

  if (runGit(target, ['status', '--porcelain']))
    throw new Error('working tree must be clean before preparing a release version')

  const head = runGit(target, ['rev-parse', 'HEAD'])
  const remoteRefs = runGit(target, [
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
    throw new Error('could not verify origin/main; refusing version preparation')
  if (refs.get('refs/heads/main') !== head)
    throw new Error('HEAD is not the exact current origin/main commit')
  if (refs.has(`refs/tags/v${version}`)) throw new Error(`release tag v${version} already exists`)
  if (runGit(target, ['tag', '--list', `v${version}`]))
    throw new Error(`local release tag v${version} already exists`)

  const manifestPath = resolve(target, '.release-please-manifest.json')
  const manifest = json(manifestPath)
  const current = manifest['.']
  if (typeof current !== 'string')
    throw new Error('Release Please root version is missing from manifest')
  if (compareVersions(version, current) <= 0)
    throw new Error(`proposed version ${version} must be greater than current ${current}`)

  const config = json(resolve(target, 'release-please-config.json'))
  const extraFiles = Array.isArray(config['extra-files']) ? config['extra-files'] : []
  const packagePaths = [
    'package.json',
    ...extraFiles.map((entry: ManifestExtraFile) => {
      if (entry.type !== 'json' || entry.jsonpath !== '$.version')
        throw new Error(`unsupported Release Please extra-file mapping: ${entry.path}`)
      return entry.path
    }),
  ]
  const packageFiles: VersionedManifest[] = [...new Set(packagePaths)].map((path) => {
    const filePath = resolve(target, path)
    const data = json(filePath)
    if (data.version !== current)
      throw new Error(`${path} version ${data.version} does not match manifest ${current}`)
    return { filePath, data }
  })

  const changelogPath = resolve(target, 'CHANGELOG.md')
  const changelog = readFileSync(changelogPath, 'utf8')
  const changes = runGit(target, ['log', '--format=%s', `v${current}..HEAD`])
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
    throw new Error('CHANGELOG.md does not start with the expected heading')

  const plan: ReleasePlan = {
    source: head,
    previousVersion: current,
    version,
    files: [...packagePaths, '.release-please-manifest.json', 'CHANGELOG.md'],
  }
  if (!apply) return plan

  for (const { filePath, data } of packageFiles) {
    data.version = version
    writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`)
  }
  manifest['.'] = version
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
  writeFileSync(changelogPath, nextChangelog)
  return plan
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

function main(args: readonly string[]): void {
  const { version, apply } = parseArguments(args)
  const plan = prepareLocalReleaseVersion({
    rootDir: root,
    version,
    apply,
  })
  console.log(JSON.stringify({ ...plan, mode: apply ? 'applied' : 'dry-run' }, null, 2))
}

if (import.meta.main) {
  try {
    main(process.argv.slice(2))
  } catch (error) {
    console.error(error instanceof Error ? error.message : error)
    process.exitCode = 1
  }
}
