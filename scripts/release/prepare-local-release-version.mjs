#!/usr/bin/env node
// Prepare a Release Please-shaped version change from a clean, verified main.
// This only edits local source files. It never creates tags or publishes assets.
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { spawnSync } from 'node:child_process'

const root = resolve(import.meta.dirname, '../..')

function git(rootDir, args) {
  const result = spawnSync('git', args, { cwd: rootDir, encoding: 'utf8' })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(result.stderr.trim() || `git ${args.join(' ')} failed`)
  return result.stdout.trim()
}

function parseVersion(version) {
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(version)
  if (!match) throw new Error(`expected a stable x.y.z version, received ${version}`)
  return match.slice(1).map(Number)
}

function compareVersions(left, right) {
  const a = parseVersion(left)
  const b = parseVersion(right)
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] - b[i]
  return 0
}

function json(path) {
  return JSON.parse(readFileSync(path, 'utf8'))
}

/** Validate a local version proposal; apply only after source and remote refs agree. */
export function prepareLocalReleaseVersion({ rootDir, version, apply = false, runGit = git }) {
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
        return [ref, sha]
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
  const packagePaths = [
    'package.json',
    ...(config['extra-files'] ?? []).map((entry) => {
      if (entry.type !== 'json' || entry.jsonpath !== '$.version')
        throw new Error(`unsupported Release Please extra-file mapping: ${entry.path}`)
      return entry.path
    }),
  ]
  const packageFiles = [...new Set(packagePaths)].map((path) => {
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
    (heading) => `${heading}${releaseNotes}`
  )
  if (nextChangelog === changelog)
    throw new Error('CHANGELOG.md does not start with the expected heading')

  const plan = {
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

export function parseArguments(args) {
  const versions = args.filter((arg) => !arg.startsWith('--'))
  const flags = args.filter((arg) => arg.startsWith('--'))
  if (versions.length !== 1 || flags.some((flag) => flag !== '--apply') || flags.length > 1)
    throw new Error(
      'usage: node scripts/release/prepare-local-release-version.mjs <x.y.z> [--apply]'
    )
  return { version: versions[0], apply: flags.includes('--apply') }
}

function main(args) {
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
