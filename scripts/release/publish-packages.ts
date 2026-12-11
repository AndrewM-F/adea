import { spawnSync, type SpawnSyncReturns } from 'node:child_process'
import { cp, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isFirstPublishRefusal, PUBLISH_PACKAGES, shouldPublishVersion } from './publish-version.ts'
import { readBuildPlan } from './publish-build-plan.ts'

// GitLab OIDC publishes the allowlisted packages at their manifest versions.
// The shared design system publishes @adea-ai/ui from its own repository.

const repoRoot = resolve(fileURLToPath(new URL('../..', import.meta.url)))

/** A workspace package manifest, as the publish lane reads it. */
interface PackageManifest {
  name: string
  version: string
  private?: boolean
  dependencies?: Record<string, string | undefined>
  devDependencies?: Record<string, string | undefined>
  peerDependencies?: Record<string, string | undefined>
}

/** Narrowing at the JSON boundary: a manifest is a JSON object, and its fields are read as declared. */
function parseManifest(text: string): PackageManifest {
  const value: unknown = JSON.parse(text)
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    throw new Error('a package manifest is not a JSON object')
  return value as PackageManifest
}

function sh(
  args: readonly string[],
  cwd: string,
  extraEnv?: Readonly<Record<string, string | undefined>>
): SpawnSyncReturns<string> {
  const result = spawnSync(args[0], args.slice(1), {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, ...extraEnv },
  })
  if (result.error) throw result.error
  return result
}

async function registryVersion(name: string, version?: string): Promise<string | null> {
  const spec = version ? `${name}@${version}` : name
  const field = version ? 'version' : 'dist-tags.latest'
  const result = sh(['npm', 'view', spec, field], repoRoot)
  if (result.status === 0) {
    const resolved = result.stdout.trim()
    if (!resolved) throw new Error(`[publish] registry returned no ${field} for ${spec}`)
    return resolved
  }
  const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`
  if (/\bE404\b/.test(output)) return null
  throw new Error(`[publish] registry lookup failed for ${spec}: ${output.trim()}`)
}

// Workspace manifests are the source of truth for workspace: ranges; bun
// links workspace members lazily, so node_modules lookups are unreliable.
const workspaceVersions = new Map<string, string>()
for (const kind of ['packages', 'apps']) {
  let entries = []
  try {
    entries = await readdir(join(repoRoot, kind), { withFileTypes: true })
  } catch {
    continue
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    try {
      const manifest = parseManifest(
        await readFile(join(repoRoot, kind, entry.name, 'package.json'), 'utf8')
      )
      workspaceVersions.set(manifest.name, manifest.version)
    } catch {
      // Not a workspace package manifest; skip.
    }
  }
}

const selectedPackages: readonly string[] = process.env.NPM_PUBLICATION_PLAN
  ? readBuildPlan(repoRoot, process.env.NPM_PUBLICATION_PLAN).map(
      (pkg: { path: string }) => pkg.path
    )
  : PUBLISH_PACKAGES
for (const relative of selectedPackages) {
  const source = resolve(repoRoot, relative)
  const manifest = parseManifest(await readFile(join(source, 'package.json'), 'utf8'))
  const { name, version } = manifest
  if (manifest.private) {
    throw new Error(`[publish] refusing to publish ${name}: remove "private": true first`)
  }
  const exactVersion = await registryVersion(name, version)
  const latestVersion = exactVersion === version ? null : await registryVersion(name)
  if (!shouldPublishVersion(version, exactVersion, latestVersion)) {
    console.log(`[publish] ${name}@${version} already published; skipping.`)
    continue
  }
  // Stage an isolated copy with workspace: ranges resolved to their locked
  // versions so the published tarball has no workspace: protocol leftovers.
  const stage = await mkdtemp(join(tmpdir(), 'adea-publish-'))
  await cp(source, join(stage, 'package'), { recursive: true })
  const stagedManifestPath = join(stage, 'package', 'package.json')
  const staged = parseManifest(await readFile(stagedManifestPath, 'utf8'))
  const sections = ['dependencies', 'devDependencies', 'peerDependencies'] as const
  for (const section of sections) {
    const declared = staged[section]
    if (declared === undefined) continue
    for (const [dep, range] of Object.entries(declared)) {
      if (typeof range === 'string' && range.startsWith('workspace:')) {
        const depVersion = workspaceVersions.get(dep)
        if (!depVersion) {
          throw new Error(`[publish] cannot resolve ${range} for ${dep} in ${name}`)
        }
        declared[dep] = `^${depVersion}`
      }
    }
  }
  await writeFile(stagedManifestPath, `${JSON.stringify(staged, null, 2)}\n`)
  // Ship the repository license inside the tarball so registry consumers and
  // license scanners see it without visiting the repository.
  await cp(join(repoRoot, 'LICENSE'), join(stage, 'package', 'LICENSE'))
  console.log(`[publish] publishing ${name}@${version}...`)
  // Keep the CI runner's npm credentials out of the trusted publishing command.
  const result = sh(
    [
      'npm',
      'publish',
      '--access',
      'public',
      '--registry=https://registry.npmjs.org',
      '--userconfig=/dev/null',
      `--globalconfig=${join(stage, 'global-npmrc')}`,
    ],
    join(stage, 'package')
  )
  await rm(stage, { recursive: true, force: true })
  if (result.status !== 0) {
    // Tolerate publish races: concurrent lanes may both pass the version
    // check, then exactly one wins the PUT. A 403 overwrite for the version
    // we wanted is convergence, not failure. Registry reads lag writes by
    // seconds, so retry the version check before concluding anything.
    const output = `${result.stdout ?? ''}
${result.stderr ?? ''}`
    // npm words it as a 403 "cannot publish over the previously published versions" or, newer,
    // an E409 "Cannot publish over previously staged version".
    if (/cannot publish over (the )?previously (published|staged) version/i.test(output)) {
      let converged = false
      for (let attempt = 1; attempt <= 6 && !converged; attempt++) {
        await new Promise((done) => setTimeout(done, 10_000))
        converged = (await registryVersion(name, version)) === version
      }
      if (converged) {
        console.log(`[publish] ${name}@${version} won by a concurrent lane; continuing.`)
        continue
      }
    }
    if (isFirstPublishRefusal(latestVersion, output)) {
      console.warn(
        `[publish] ${name} is not on npm yet, and trusted publishing cannot create it. ` +
          `Publish ${name}@${version} once by hand and add the GitLab trusted publisher; ` +
          `later releases publish from CI. Skipping.`
      )
      continue
    }
    console.error('%s', output.trim())
    throw new Error(`[publish] failed for ${name}@${version}`)
  }
  console.log(`[publish] published ${name}@${version}.`)
}
