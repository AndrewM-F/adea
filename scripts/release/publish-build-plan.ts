import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { PUBLISH_PACKAGES, shouldPublishVersion } from './publish-version.ts'

/** One published package manifest, with the repository-relative directory it lives in. */
export interface PublicationManifest {
  path: string
  name: string
  version: string
  private?: boolean
  dependencies?: Readonly<Record<string, string>>
  devDependencies?: Readonly<Record<string, string>>
  peerDependencies?: Readonly<Record<string, string>>
  optionalDependencies?: Readonly<Record<string, string>>
}

/** A package version the plan must build. */
export interface PlannedPackage {
  path: string
  name: string
  version: string
}

/** Looks one package field up in the registry. `null` is `E404`. */
export type RegistryView = (spec: string, field: string) => string | null

function manifest(file: string): Omit<PublicationManifest, 'path'> {
  const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'))
  if (typeof parsed !== 'object' || parsed === null) throw new Error(`Not a manifest: ${file}`)
  // The manifest is the repository's own package.json; the fields this plan reads are checked
  // where they are used, so the boundary cast only states the shape it already has.
  const read = parsed as Omit<PublicationManifest, 'path'>
  return read
}
function manifests(root: string): PublicationManifest[] {
  return PUBLISH_PACKAGES.map((path) => ({
    ...manifest(resolve(root, path, 'package.json')),
    path,
  }))
}
function sourceSha(root: string): string {
  const result = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' })
  if (result.status !== 0 || !/^[a-f0-9]{40}$/.test(result.stdout.trim()))
    throw new Error('Cannot identify release source')
  return result.stdout.trim()
}
function registry(spec: string, field: string): string | null {
  const result = spawnSync('npm', ['view', spec, field], { encoding: 'utf8' })
  if (result.error) throw result.error
  if (result.status === 0 && result.stdout.trim()) return result.stdout.trim()
  if (result.status !== 0 && /\bE404\b/.test(`${result.stdout}\n${result.stderr}`)) return null
  throw new Error(`Registry lookup failed for ${spec}`)
}
export function pendingBuildPackages(
  packages: readonly PublicationManifest[],
  view: RegistryView = registry
): PlannedPackage[] {
  const pending: PlannedPackage[] = []
  for (const pkg of packages) {
    if (pkg.private) throw new Error(`Private publication: ${pkg.name}`)
    const exact = view(`${pkg.name}@${pkg.version}`, 'version')
    const latest = exact === pkg.version ? null : view(pkg.name, 'dist-tags.latest')
    if (shouldPublishVersion(pkg.version, exact, latest))
      pending.push({ path: pkg.path, name: pkg.name, version: pkg.version })
  }
  return pending
}
export function buildOrder(
  packages: readonly PublicationManifest[],
  selected: readonly PlannedPackage[]
): string[] {
  const order: string[] = [],
    visiting = new Set<string>(),
    done = new Set<string>()
  function visit(pkg: PublicationManifest): void {
    if (done.has(pkg.path)) return
    if (visiting.has(pkg.path)) throw new Error('Publication build dependency cycle')
    visiting.add(pkg.path)
    for (const [name, version] of Object.entries({
      ...pkg.dependencies,
      ...pkg.devDependencies,
      ...pkg.peerDependencies,
      ...pkg.optionalDependencies,
    })) {
      if (!String(version).startsWith('workspace:')) continue
      const dependency = packages.find((candidate) => candidate.name === name)
      if (!dependency) throw new Error(`Unmapped publication build dependency ${name}`)
      visit(dependency)
    }
    visiting.delete(pkg.path)
    done.add(pkg.path)
    order.push(pkg.path)
  }
  for (const entry of selected) {
    const pkg = packages.find(
      (candidate) =>
        candidate.path === entry.path &&
        candidate.name === entry.name &&
        candidate.version === entry.version
    )
    if (!pkg) throw new Error('Publication plan changed')
    visit(pkg)
  }
  return order
}
/** The plan file as it was written, before its bindings are checked. */
function parsePlanFile(file: string): { source: unknown; packages: unknown } {
  const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'))
  if (typeof parsed !== 'object' || parsed === null) throw new Error('Publication source changed')
  return parsed as { source: unknown; packages: unknown }
}
export function readBuildPlan(root: string, file: string): PlannedPackage[] {
  const plan = parsePlanFile(file)
  if (plan.source !== sourceSha(root) || !Array.isArray(plan.packages))
    throw new Error('Publication source changed')
  const packages: PlannedPackage[] = plan.packages
  const all = manifests(root)
  buildOrder(all, packages)
  if (new Set(packages.map((pkg) => pkg.path)).size !== packages.length)
    throw new Error('Duplicate publication')
  return packages
}
export function main(args: readonly string[] = process.argv.slice(2), root = process.cwd()): void {
  const [mode, file] = args
  if (!file || !['plan', 'build'].includes(mode))
    throw new Error('Usage: publish-build-plan.ts plan|build <file>')
  if (mode === 'plan') {
    const packages = pendingBuildPackages(manifests(root))
    writeFileSync(file, JSON.stringify({ source: sourceSha(root), packages }) + '\n', {
      flag: 'wx',
    })
    console.log(`${packages.length} package versions need building`)
    return
  }
  const packages = readBuildPlan(root, file)
  for (const path of buildOrder(manifests(root), packages)) {
    const result = spawnSync('bun', ['run', '--cwd', path, 'build'], {
      cwd: root,
      stdio: 'inherit',
    })
    if (result.error) throw result.error
    if (result.status !== 0) throw new Error(`Build failed for ${path}`)
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main()
