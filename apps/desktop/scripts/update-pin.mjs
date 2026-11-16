#!/usr/bin/env node
// Rewrites a bundled pin's checksums after its version moved, so a bump MR carries the version and
// the checksums together. Renovate runs it as a post-upgrade task right after it edits the
// version (renovate.json, customManagers); a person can run it by hand too:
//
//   node apps/desktop/scripts/update-pin.mjs <herdr-core|pi-host|managed-pi> [--check]
//
// Every checksum is computed from the downloaded artifact and cross-checked against the upstream's
// own published checksum where one exists (the release feed's sha256 for Herdr Core). ccusage is
// not here: it is a normal npm package.json + bun.lock that Renovate bumps natively. Nothing is trusted that both sides do not agree on. `--check` changes
// nothing and exits non-zero when the pin's checksums do not match its version (the CI gate).
//
// Managed Pi verifies all standalone archives against the official SHA256SUMS before updating any pin.
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const shellRoot = join(dirname(dirname(fileURLToPath(import.meta.url))), 'shell')
const PINS = {
  'managed-pi': join(shellRoot, 'src', 'dev-runtime', 'harness', 'managed-pi-pin.json'),
  'herdr-core': join(shellRoot, 'src', 'herdr-core', 'pin.json'),
  'pi-host': join(shellRoot, 'src', 'pi-device', 'pi-host-pin.json'),
}
const PI_HOST_RELEASES = 'https://adea.dev/releases/control-plane'

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')

async function download(url, fetchImpl) {
  const response = await fetchImpl(url)
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`)
  return Buffer.from(await response.arrayBuffer())
}

async function json(url, fetchImpl) {
  const response = await fetchImpl(url)
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`)
  return response.json()
}

/** Herdr Core: each archive's sha256, checked against the release feed's when it lists the version. */
export async function herdrCoreChecksums(pin, fetchImpl = fetch) {
  let feed
  try {
    feed = await json(`${pin.releases}/latest.json`, fetchImpl)
  } catch {
    feed = undefined
  }
  const listed = feed?.version === pin.version ? feed : undefined
  const targets = {}
  for (const target of Object.keys(pin.targets)) {
    const extension = target.startsWith('windows') ? 'zip' : 'tar.gz'
    const bytes = await download(
      `${pin.releases}/${pin.version}/herdr-core-${target}.${extension}`,
      fetchImpl
    )
    const digest = sha256(bytes)
    const published = listed?.targets?.[target]?.sha256
    if (published !== undefined && published !== digest)
      throw new Error(`Herdr Core ${pin.version} (${target}) does not match the release feed`)
    targets[target] = digest
  }
  return {
    ...pin,
    // The feed's generation travels with its version; keep ours when the feed has moved on.
    ...(listed && Number.isInteger(listed.generation) ? { generation: listed.generation } : {}),
    targets,
  }
}

/** The device Pi host: the release asset's sha256 (Control Plane publishes no checksum file). */
export async function piHostChecksum(pin, fetchImpl = fetch) {
  if (!/^workspace-v\d+\.\d+\.\d+$/.test(pin.release ?? ''))
    throw new Error('The pi-host pin names no workspace-v* release')
  const bytes = await download(`${PI_HOST_RELEASES}/${pin.release}/pi-host.js`, fetchImpl)
  return { ...pin, sha256: sha256(bytes) }
}

const UPDATERS = {
  'managed-pi': async (pin, fetchImpl) => {
    const { managedPiChecksums } = await import('./update-managed-pi.mjs')
    return managedPiChecksums(pin, fetchImpl)
  },
  'herdr-core': herdrCoreChecksums,
  'pi-host': piHostChecksum,
}

export async function updatePin(name, { check = false, fetchImpl = fetch } = {}) {
  const path = PINS[name]
  if (!path) throw new Error(`Unknown pin ${name}; expected one of ${Object.keys(PINS).join(', ')}`)
  const current = JSON.parse(readFileSync(path, 'utf8'))
  const next = await UPDATERS[name](current, fetchImpl)
  const releasePath = join(dirname(shellRoot), 'release-config.json')
  let release
  let nextRelease
  if (name === 'managed-pi') {
    release = JSON.parse(readFileSync(releasePath, 'utf8'))
    const { managedPiOfflineReads } = await import('./update-managed-pi.mjs')
    nextRelease = managedPiOfflineReads(release, next)
  }
  const pinSame = JSON.stringify(next) === JSON.stringify(current)
  const releaseSame =
    release === undefined || JSON.stringify(release) === JSON.stringify(nextRelease)
  const same = pinSame && releaseSame
  if (check) return { path, same }
  if (!pinSame) writeFileSync(path, `${JSON.stringify(next, null, 2)}\n`)
  if (!releaseSame) writeFileSync(releasePath, `${JSON.stringify(nextRelease, null, 2)}\n`)
  return { path, same }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [name, flag] = process.argv.slice(2)
  const check = flag === '--check'
  updatePin(name, { check })
    .then(({ path, same }) => {
      if (check && !same) {
        console.error(
          `${path}: the checksums do not match the pinned version; run update-pin.mjs ${name}`
        )
        process.exit(1)
      }
      console.log(same ? `${path}: up to date` : `${path}: checksums rewritten`)
    })
    .catch((error) => {
      console.error(error instanceof Error ? error.message : error)
      process.exit(1)
    })
}
