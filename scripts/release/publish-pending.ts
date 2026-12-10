// Whether a release still has something to publish to npm, for .circleci/config.yml's publish
// job. scripts/release/publish-packages.ts publishes each package in PUBLISH_PACKAGES and skips an exact
// version npm already has, so a run where one package published and the next failed leaves the
// release half out. Judging by one package would then halt every retry; this checks them all.
//
//   node scripts/release/publish-pending.ts <version>
//
// Exits 0 when some package lacks <version> and <version> moves its npm `latest` forward (or it
// has none yet), printing each such package; exits 1 when there is nothing to publish. A registry
// lookup that fails for another reason than "not found" counts as pending, so the publish step
// runs and fails loudly instead of this check halting the job quietly. Package names are read
// from the manifests in the working directory.
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { compareStableVersions, PUBLISH_PACKAGES } from './publish-version.ts'

/** The registry's answer: a version, null when npm has none, or an error. */
interface RegistryAnswer {
  readonly value?: string | null
  readonly error?: string
}

function view(spec: string, field: string): RegistryAnswer {
  const result = spawnSync('npm', ['view', spec, field], { encoding: 'utf8' })
  if (result.error) return { error: result.error.message }
  if (result.status === 0) return { value: result.stdout.trim() || null }
  const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`
  if (/\bE404\b/.test(output)) return { value: null }
  return { error: output.trim() }
}

/** A package the release still has to publish, and why. */
interface PendingPackage {
  readonly name: string
  readonly reason: string
}

function pendingPackages(version: string, root: string = process.cwd()): PendingPackage[] {
  const pending: PendingPackage[] = []
  for (const relative of PUBLISH_PACKAGES) {
    const { name } = JSON.parse(readFileSync(join(root, relative, 'package.json'), 'utf8')) as {
      name: string
    }
    const exact = view(`${name}@${version}`, 'version')
    if (exact.error) {
      pending.push({ name, reason: `could not read ${name}@${version}: ${exact.error}` })
      continue
    }
    if (exact.value === version) continue
    const latest = view(name, 'dist-tags.latest')
    if (latest.error) {
      pending.push({ name, reason: `could not read ${name}'s latest: ${latest.error}` })
      continue
    }
    if (latest.value && compareStableVersions(version, latest.value) <= 0) {
      console.log(
        `${name}: ${version} is not newer than npm latest ${latest.value}; not publishing`
      )
      continue
    }
    pending.push({ name, reason: `${name}@${version} is not on npm yet` })
  }
  return pending
}

const version = process.argv[2]
if (!version) {
  console.error('usage: node scripts/release/publish-pending.ts <version>')
  process.exit(2)
}
const pending = pendingPackages(version)
for (const { reason } of pending) console.log(reason)
process.exit(pending.length > 0 ? 0 : 1)
