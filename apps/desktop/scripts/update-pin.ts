#!/usr/bin/env node
// Rewrites a bundled pin's checksums after its version moved, so a bump MR carries the version and
// the checksums together. Renovate runs it as a post-upgrade task right after it edits the
// version (renovate.json, customManagers); a person can run it by hand too:
//
//   node apps/desktop/scripts/update-pin.ts <herdr-core|pi-host> [--check]
//
// Every checksum is computed from the downloaded artifact and cross-checked against the upstream's
// own published checksum where one exists (the release feed's sha256 for Herdr Core). ccusage is
// not here: it is a normal npm package.json + bun.lock that Renovate bumps natively. Nothing is trusted that both sides do not agree on. `--check` changes
// nothing and exits non-zero when the pin's checksums do not match its version (the CI gate).
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { piHostBundleLeadProfile, piHostBundleRuntime } from '../shell/src/pi-device/pi-runtime.ts'
import type { HerdrCorePin } from './herdr-core.ts'

const shellRoot = join(dirname(dirname(fileURLToPath(import.meta.url))), 'shell')
const PINS: Readonly<Record<string, string>> = {
  'herdr-core': join(shellRoot, 'src', 'herdr-core', 'pin.json'),
  'pi-host': join(shellRoot, 'src', 'pi-device', 'pi-host-pin.json'),
}
const PI_HOST_RELEASES = 'https://adea.dev/releases/control-plane'

/** The device Pi host pin: the release asset to fetch and its sha256. */
export type PiHostPin = {
  release?: string | null | undefined
  sha256?: string | null | undefined
  [key: string]: unknown
}

/** The release feed's own record of a version, when it lists one. */
type ReleaseFeed = {
  version?: string
  generation?: number
  targets?: Record<string, { sha256?: string } | undefined>
}

const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex')

async function download(url: string, fetchImpl: typeof fetch): Promise<Buffer> {
  const response = await fetchImpl(url)
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`)
  return Buffer.from(await response.arrayBuffer())
}

async function json(url: string, fetchImpl: typeof fetch): Promise<unknown> {
  const response = await fetchImpl(url)
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`)
  return response.json()
}

/** Herdr Core: each archive's sha256, checked against the release feed's when it lists the version. */
export async function herdrCoreChecksums(
  pin: HerdrCorePin,
  fetchImpl: typeof fetch = fetch
): Promise<HerdrCorePin> {
  let feed: ReleaseFeed | undefined
  try {
    feed = (await json(`${pin.releases}/latest.json`, fetchImpl)) as ReleaseFeed
  } catch {
    feed = undefined
  }
  const listed = feed?.version === pin.version ? feed : undefined
  const targets: Record<string, string> = {}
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

/**
 * The device Pi host: the release asset's sha256 (Control Plane publishes no checksum file), the
 * Pi durable runtime the asset embeds, without which an installed ADEA of before Pi Roam refuses to
 * update to this one, and the lead profile version it serves (local-agent/served-profile.ts).
 */
export async function piHostChecksum(
  pin: PiHostPin,
  fetchImpl: typeof fetch = fetch
): Promise<PiHostPin & { sha256: string; piRuntime: string; leadProfile: string }> {
  if (!/^workspace-v\d+\.\d+\.\d+$/.test(pin.release ?? ''))
    throw new Error('The pi-host pin names no workspace-v* release')
  const bytes = await download(`${PI_HOST_RELEASES}/${pin.release}/pi-host.js`, fetchImpl)
  const source = bytes.toString('utf8')
  const piRuntime = piHostBundleRuntime(source)
  if (!piRuntime) throw new Error(`The pi-host bundle from ${pin.release} names no Pi runtime`)
  const leadProfile = piHostBundleLeadProfile(source)
  if (!leadProfile) throw new Error(`The pi-host bundle from ${pin.release} names no lead profile`)
  return { ...pin, sha256: sha256(bytes), piRuntime, leadProfile }
}

/** A parsed pin file; which half is populated depends on the pin's name. */
type PinRecord = Partial<HerdrCorePin> & Partial<PiHostPin>

/** Rewrites one pin's checksums; each entry casts the parsed file to its own pin's shape. */
type Updater = (pin: PinRecord, fetchImpl: typeof fetch) => Promise<unknown>

const UPDATERS: Readonly<Record<string, Updater>> = {
  'herdr-core': (pin, fetchImpl) => herdrCoreChecksums(pin as HerdrCorePin, fetchImpl),
  'pi-host': (pin, fetchImpl) => piHostChecksum(pin as PiHostPin, fetchImpl),
}

export async function updatePin(
  name: string,
  { check = false, fetchImpl = fetch }: { check?: boolean; fetchImpl?: typeof fetch } = {}
): Promise<{ path: string; same: boolean }> {
  const path = PINS[name]
  if (!path) throw new Error(`Unknown pin ${name}; expected one of ${Object.keys(PINS).join(', ')}`)
  const current = JSON.parse(readFileSync(path, 'utf8')) as PinRecord
  const next = await UPDATERS[name](current, fetchImpl)
  const same = JSON.stringify(next) === JSON.stringify(current)
  if (check) return { path, same }
  if (!same) writeFileSync(path, `${JSON.stringify(next, null, 2)}\n`)
  return { path, same }
}

export async function runPinCli(args: readonly string[]): Promise<number> {
  const [name, flag] = args
  const check = flag === '--check'
  try {
    const { path, same } = await updatePin(name, { check })
    if (check && !same) {
      console.error(
        `${path}: the checksums do not match the pinned version; run update-pin.ts ${name}`
      )
      return 1
    }
    console.log(same ? `${path}: up to date` : `${path}: checksums rewritten`)
    return 0
  } catch (error: unknown) {
    console.error(error instanceof Error ? error.message : error)
    return 1
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  process.exitCode = await runPinCli(process.argv.slice(2))
}
