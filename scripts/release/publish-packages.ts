import { cp, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Effect, Option, type Scope } from 'effect'
import { hostCommandEffect, type HostCommandResult } from '../tooling/host-command.ts'
import { HostOperationFailure, hostNative, hostSync, runHostMain } from '../tooling/host-effect.ts'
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

function readManifest(path: string): Effect.Effect<PackageManifest, HostOperationFailure> {
  return hostNative(() => readFile(path, 'utf8')).pipe(
    Effect.flatMap((text) => hostSync(() => parseManifest(text)))
  )
}

/** npm runs as an owned process: its group is stopped if the lane is interrupted or overruns. */
function sh(
  args: readonly string[],
  cwd: string,
  timeoutMs: number
): Effect.Effect<HostCommandResult, HostOperationFailure> {
  return hostCommandEffect(args[0], args.slice(1), { cwd, capture: true, timeoutMs })
}

function registryVersion(
  name: string,
  version?: string
): Effect.Effect<string | null, HostOperationFailure | Error> {
  return Effect.gen(function* () {
    const spec = version ? `${name}@${version}` : name
    const field = version ? 'version' : 'dist-tags.latest'
    const result = yield* sh(['npm', 'view', spec, field], repoRoot, 120_000)
    if (result.status === 0) {
      const resolved = result.stdout.trim()
      if (!resolved)
        return yield* Effect.fail(new Error(`[publish] registry returned no ${field} for ${spec}`))
      return resolved
    }
    const output = `${result.stdout}\n${result.stderr}`
    if (/\bE404\b/.test(output)) return null
    return yield* Effect.fail(
      new Error(`[publish] registry lookup failed for ${spec}: ${output.trim()}`)
    )
  })
}

// Workspace manifests are the source of truth for workspace: ranges; bun
// links workspace members lazily, so node_modules lookups are unreliable.
function workspaceVersions(): Effect.Effect<Map<string, string>> {
  return Effect.gen(function* () {
    const versions = new Map<string, string>()
    for (const kind of ['packages', 'apps']) {
      const entries = yield* hostNative(() =>
        readdir(join(repoRoot, kind), { withFileTypes: true })
      ).pipe(Effect.orElseSucceed(() => []))
      for (const entry of entries) {
        if (!entry.isDirectory()) continue
        const manifest = yield* readManifest(join(repoRoot, kind, entry.name, 'package.json')).pipe(
          // Not a workspace package manifest; skip.
          Effect.option
        )
        if (Option.isSome(manifest)) versions.set(manifest.value.name, manifest.value.version)
      }
    }
    return versions
  })
}

/** An isolated copy of one package, removed however its publication ends. */
function stagedPackage(source: string): Effect.Effect<string, HostOperationFailure, Scope.Scope> {
  return Effect.acquireRelease(
    hostNative(() => mkdtemp(join(tmpdir(), 'adea-publish-'))),
    (stage) => hostNative(() => rm(stage, { recursive: true, force: true })).pipe(Effect.ignore)
  ).pipe(
    Effect.tap((stage) => hostNative(() => cp(source, join(stage, 'package'), { recursive: true })))
  )
}

type Outcome = 'skipped' | 'published' | 'converged'

function publishPackage(
  relative: string,
  versions: ReadonlyMap<string, string>
): Effect.Effect<Outcome, HostOperationFailure | Error> {
  return Effect.scoped(
    Effect.gen(function* () {
      const source = resolve(repoRoot, relative)
      const manifest = yield* readManifest(join(source, 'package.json'))
      const { name, version } = manifest
      if (manifest.private)
        return yield* Effect.fail(
          new Error(`[publish] refusing to publish ${name}: remove "private": true first`)
        )
      const exactVersion = yield* registryVersion(name, version)
      const latestVersion = exactVersion === version ? null : yield* registryVersion(name)
      if (!(yield* hostSync(() => shouldPublishVersion(version, exactVersion, latestVersion)))) {
        console.log(`[publish] ${name}@${version} already published; skipping.`)
        return 'skipped'
      }
      // Stage an isolated copy with workspace: ranges resolved to their locked
      // versions so the published tarball has no workspace: protocol leftovers.
      const stage = yield* stagedPackage(source)
      const stagedManifestPath = join(stage, 'package', 'package.json')
      const staged = yield* readManifest(stagedManifestPath)
      const sections = ['dependencies', 'devDependencies', 'peerDependencies'] as const
      for (const section of sections) {
        const declared = staged[section]
        if (declared === undefined) continue
        for (const [dep, range] of Object.entries(declared)) {
          if (typeof range === 'string' && range.startsWith('workspace:')) {
            const depVersion = versions.get(dep)
            if (!depVersion)
              return yield* Effect.fail(
                new Error(`[publish] cannot resolve ${range} for ${dep} in ${name}`)
              )
            declared[dep] = `^${depVersion}`
          }
        }
      }
      yield* hostNative(() => writeFile(stagedManifestPath, `${JSON.stringify(staged, null, 2)}\n`))
      // Ship the repository license inside the tarball so registry consumers and
      // license scanners see it without visiting the repository.
      yield* hostNative(() => cp(join(repoRoot, 'LICENSE'), join(stage, 'package', 'LICENSE')))
      console.log(`[publish] publishing ${name}@${version}...`)
      // Keep the CI runner's npm credentials out of the trusted publishing command.
      const result = yield* sh(
        [
          'npm',
          'publish',
          '--access',
          'public',
          '--registry=https://registry.npmjs.org',
          '--userconfig=/dev/null',
          `--globalconfig=${join(stage, 'global-npmrc')}`,
        ],
        join(stage, 'package'),
        15 * 60_000
      )
      if (result.status === 0) {
        console.log(`[publish] published ${name}@${version}.`)
        return 'published'
      }
      // Tolerate publish races: concurrent lanes may both pass the version
      // check, then exactly one wins the PUT. A 403 overwrite for the version
      // we wanted is convergence, not failure. Registry reads lag writes by
      // seconds, so retry the version check before concluding anything.
      const output = `${result.stdout}\n${result.stderr}`
      // npm words it as a 403 "cannot publish over the previously published versions" or, newer,
      // an E409 "Cannot publish over previously staged version".
      if (/cannot publish over (the )?previously (published|staged) version/i.test(output)) {
        let converged = false
        for (let attempt = 1; attempt <= 6 && !converged; attempt++) {
          yield* Effect.sleep(10_000)
          converged = (yield* registryVersion(name, version)) === version
        }
        if (converged) {
          console.log(`[publish] ${name}@${version} won by a concurrent lane; continuing.`)
          return 'converged'
        }
      }
      if (isFirstPublishRefusal(latestVersion, output)) {
        console.warn(
          `[publish] ${name} is not on npm yet, and trusted publishing cannot create it. ` +
            `Publish ${name}@${version} once by hand and add the GitLab trusted publisher; ` +
            `later releases publish from CI. Skipping.`
        )
        return 'skipped'
      }
      console.error('%s', output.trim())
      return yield* Effect.fail(new Error(`[publish] failed for ${name}@${version}`))
    })
  )
}

export function publishPackagesEffect(
  plan: string | undefined = process.env.NPM_PUBLICATION_PLAN
): Effect.Effect<void, HostOperationFailure | Error> {
  return Effect.gen(function* () {
    const versions = yield* workspaceVersions()
    const selectedPackages: readonly string[] = plan
      ? yield* hostSync(() =>
          readBuildPlan(repoRoot, plan).map((pkg: { path: string }) => pkg.path)
        )
      : PUBLISH_PACKAGES
    for (const relative of selectedPackages) yield* publishPackage(relative, versions)
  })
}

if (import.meta.main) await runHostMain(publishPackagesEffect())
