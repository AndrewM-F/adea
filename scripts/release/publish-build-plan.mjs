import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { PUBLISH_PACKAGES, shouldPublishVersion } from './publish-version.mjs'

function manifests(root) {
  return PUBLISH_PACKAGES.map((path) => ({
    path,
    ...JSON.parse(readFileSync(resolve(root, path, 'package.json'), 'utf8')),
  }))
}
function sourceSha(root) {
  const result = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' })
  if (result.status !== 0 || !/^[a-f0-9]{40}$/.test(result.stdout.trim()))
    throw new Error('Cannot identify release source')
  return result.stdout.trim()
}
function registry(spec, field) {
  const result = spawnSync('npm', ['view', spec, field], { encoding: 'utf8' })
  if (result.error) throw result.error
  if (result.status === 0 && result.stdout.trim()) return result.stdout.trim()
  if (result.status !== 0 && /\bE404\b/.test(`${result.stdout}\n${result.stderr}`)) return null
  throw new Error(`Registry lookup failed for ${spec}`)
}
export function pendingBuildPackages(packages, view = registry) {
  const pending = []
  for (const pkg of packages) {
    if (pkg.private) throw new Error(`Private publication: ${pkg.name}`)
    const exact = view(`${pkg.name}@${pkg.version}`, 'version')
    const latest = exact === pkg.version ? null : view(pkg.name, 'dist-tags.latest')
    if (shouldPublishVersion(pkg.version, exact, latest))
      pending.push({ path: pkg.path, name: pkg.name, version: pkg.version })
  }
  return pending
}
export function buildOrder(packages, selected) {
  const order = [],
    visiting = new Set(),
    done = new Set()
  function visit(pkg) {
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
export function readBuildPlan(root, file) {
  const plan = JSON.parse(readFileSync(file, 'utf8'))
  if (plan.source !== sourceSha(root) || !Array.isArray(plan.packages))
    throw new Error('Publication source changed')
  const all = manifests(root)
  buildOrder(all, plan.packages)
  if (new Set(plan.packages.map((pkg) => pkg.path)).size !== plan.packages.length)
    throw new Error('Duplicate publication')
  return plan.packages
}
export function main(args = process.argv.slice(2), root = process.cwd()) {
  const [mode, file] = args
  if (!file || !['plan', 'build'].includes(mode))
    throw new Error('Usage: publish-build-plan.mjs plan|build <file>')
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
