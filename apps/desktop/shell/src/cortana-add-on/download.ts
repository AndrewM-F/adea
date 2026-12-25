// Fetches one Cortana add-on release from the Cortana release feed (https://adea.dev/releases/
// cortana/) before the host installs it. Cortana's release lane (scripts/sign-addon-manifest.mjs)
// publishes `cortana-addon-<tag>-<platform>` (`.exe` on Windows) and its signed manifest
// `<artifact>.addon.json` beside it. The feed's release.json, or a channel pointer that copies
// it, lists each asset's size and SHA-256; every byte downloaded is held to that inventory before
// anything is handed to the host, which then checks the signature and the signed digest itself.
// Downloads land in a fresh owner-only temp directory that is removed whatever happens.
import { createHash } from 'node:crypto'
import { closeSync, mkdtempSync, openSync, rmSync, writeSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { updatePlatform } from '@adea-ai/app-framework/desktop-updater'
import { releaseChannelForUpdate } from '@adea-ai/app-framework/update-channel-store'
import type { InstallerPlatform } from '@adea-ai/app-framework/installer-layout'
import { type FeedRelease, parseFeedRelease } from '@adea-ai/app-framework/release-feed'
import { isReleaseTag, type UpdateChannel } from '@adea-ai/app-framework/release-version'

import releaseConfig from '../../../release-config.json' with { type: 'json' }

/** Cortana's feed beside Adea's own, under the same release base. */
const CORTANA_FEED = `${releaseConfig.releaseFeed.base}cortana/`
const MAX_RELEASE_JSON_BYTES = 256 * 1024
const MAX_MANIFEST_BYTES = 64 * 1024
const MAX_ARTIFACT_BYTES = 1024 * 1024 * 1024
const METADATA_TIMEOUT_MS = 15_000
const ARTIFACT_TIMEOUT_MS = 600_000
/** How long a body may go without a byte, so a dead connection does not wait out the limit above. */
const STALL_TIMEOUT_MS = 60_000

/** Cortana's feed channel for the channel this app updates on. */
export type CortanaReleaseFailure =
  | 'platform_unsupported'
  | 'release_unavailable'
  | 'asset_missing'
  | 'asset_mismatch'

class ReleaseRefusal extends Error {
  constructor(readonly code: CortanaReleaseFailure) {
    super(code)
  }
}

type FeedAsset = FeedRelease['assets'][number]

/** The add-on's asset names for one tag and platform, exactly as Cortana's release lane names them. */
export function cortanaAddOnAssetNames(tag: string, platform: InstallerPlatform) {
  const artifact = `cortana-addon-${tag}-${platform}${platform === 'windows-x64' ? '.exe' : ''}`
  return { artifact, manifest: `${artifact}.addon.json` }
}

export type CortanaReleaseFeed = Readonly<{
  fetch?: typeof fetch
  /** Where the private temp directory is made; the OS temp directory unless given. */
  tempDir?: string
  /** This host's release platform; detected unless given. */
  platform?: InstallerPlatform | null
  /** How long a download may go without a byte. */
  stallMs?: number
}>

/** Which release: an exact tag, or the newest on the channel this app updates on. */
export type CortanaReleaseSelector =
  | Readonly<{ tag: string }>
  | Readonly<{ channel: UpdateChannel }>

async function get(feed: CortanaReleaseFeed, path: string, timeoutMs: number): Promise<Response> {
  let response: Response
  try {
    response = await (feed.fetch ?? fetch)(`${CORTANA_FEED}${path}`, {
      redirect: 'error',
      credentials: 'omit',
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch {
    throw new ReleaseRefusal('release_unavailable')
  }
  if (response.status !== 200 || !response.body) {
    await response.body?.cancel()
    throw new ReleaseRefusal(response.status === 404 ? 'asset_missing' : 'release_unavailable')
  }
  return response
}

/** Streams a response, refusing as soon as it passes `limit` bytes, and calls `chunk` per piece. */
async function stream(
  response: Response,
  limit: number,
  chunk: (bytes: Uint8Array) => void,
  stallMs = STALL_TIMEOUT_MS
): Promise<number> {
  const length = response.headers.get('content-length')
  if (length !== null && Number(length) > limit) {
    await response.body?.cancel()
    throw new ReleaseRefusal('asset_mismatch')
  }
  let size = 0
  const reader = response.body!.getReader()
  try {
    while (true) {
      let timer: ReturnType<typeof setTimeout> | undefined
      const stalled = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('stalled')), stallMs)
      })
      const { done, value } = await Promise.race([reader.read(), stalled])
        .catch(() => {
          throw new ReleaseRefusal('release_unavailable')
        })
        .finally(() => clearTimeout(timer))
      if (done) break
      size += value.length
      if (size > limit) throw new ReleaseRefusal('asset_mismatch')
      chunk(value)
    }
    return size
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

async function readBytes(response: Response, limit: number): Promise<Buffer> {
  const pieces: Uint8Array[] = []
  await stream(response, limit, (bytes) => pieces.push(bytes))
  return Buffer.concat(pieces)
}

/**
 * release.json, or a channel pointer that copies it: the release tag and its asset inventory,
 * validated by the framework's feed parser (a tag of its channel and a unique, well-formed list).
 */
async function readInventory(
  feed: CortanaReleaseFeed,
  selector: CortanaReleaseSelector
): Promise<FeedRelease> {
  const path =
    'tag' in selector
      ? `${selector.tag}/release.json`
      : `channels/${releaseChannelForUpdate(selector.channel)}.json`
  let release: FeedRelease
  try {
    const bytes = await readBytes(
      await get(feed, path, METADATA_TIMEOUT_MS),
      MAX_RELEASE_JSON_BYTES
    )
    release = parseFeedRelease(JSON.parse(bytes.toString('utf8')))
  } catch {
    throw new ReleaseRefusal('release_unavailable')
  }
  if ('tag' in selector && release.tag !== selector.tag)
    throw new ReleaseRefusal('release_unavailable')
  return release
}

/** The inventory's entry for `name`; the parser already holds names unique and entries well-formed. */
function listed(assets: readonly FeedAsset[], name: string): FeedAsset {
  const asset = assets.find((entry) => entry.name === name)
  if (!asset) throw new ReleaseRefusal('asset_missing')
  return asset
}

function checkDigest(size: number, digest: string, asset: FeedAsset) {
  if (size !== asset.size || digest !== asset.sha256) throw new ReleaseRefusal('asset_mismatch')
}

async function downloadManifest(feed: CortanaReleaseFeed, tag: string, asset: FeedAsset) {
  if (asset.size > MAX_MANIFEST_BYTES) throw new ReleaseRefusal('asset_mismatch')
  const bytes = await readBytes(
    await get(feed, `${tag}/${asset.name}`, METADATA_TIMEOUT_MS),
    asset.size
  )
  checkDigest(bytes.length, createHash('sha256').update(bytes).digest('hex'), asset)
  try {
    return JSON.parse(bytes.toString('utf8')) as unknown
  } catch {
    // The bytes are the ones the feed lists; the host refuses a manifest it cannot decode.
    return null
  }
}

async function downloadArtifact(
  feed: CortanaReleaseFeed,
  tag: string,
  asset: FeedAsset,
  path: string
) {
  if (asset.size > MAX_ARTIFACT_BYTES) throw new ReleaseRefusal('asset_mismatch')
  const response = await get(feed, `${tag}/${asset.name}`, ARTIFACT_TIMEOUT_MS)
  const hash = createHash('sha256')
  const file = openSync(path, 'wx', 0o600)
  try {
    const size = await stream(
      response,
      asset.size,
      (bytes) => {
        hash.update(bytes)
        let offset = 0
        while (offset < bytes.length) offset += writeSync(file, bytes, offset)
      },
      feed.stallMs
    )
    checkDigest(size, hash.digest('hex'), asset)
  } finally {
    closeSync(file)
  }
}

export type CortanaDownloadedRelease = Readonly<{
  tag: string
  signedManifest: unknown
  /** Only when the artifact was asked for. */
  artifactPath?: string
}>

/**
 * Downloads the release's signed manifest, and with `artifact` the add-on executable as well,
 * holding each to the feed's listed size and SHA-256, then hands them to `use`. The temp
 * directory is removed when `use` settles or any step fails.
 */
export async function withCortanaRelease<T>(
  request: Readonly<{ release: CortanaReleaseSelector; artifact: boolean }>,
  feed: CortanaReleaseFeed,
  use: (downloaded: CortanaDownloadedRelease) => T | Promise<T>
): Promise<{ ok: true; value: T } | { ok: false; code: CortanaReleaseFailure }> {
  const platform = feed.platform === undefined ? updatePlatform() : feed.platform
  if (!platform) return { ok: false, code: 'platform_unsupported' }
  if ('tag' in request.release && !isReleaseTag(request.release.tag))
    return { ok: false, code: 'release_unavailable' }
  const directory = mkdtempSync(join(feed.tempDir ?? tmpdir(), 'adea-cortana-'))
  try {
    const inventory = await readInventory(feed, request.release)
    const names = cortanaAddOnAssetNames(inventory.tag, platform)
    const manifestAsset = listed(inventory.assets, names.manifest)
    const artifactAsset = request.artifact ? listed(inventory.assets, names.artifact) : undefined
    const signedManifest = await downloadManifest(feed, inventory.tag, manifestAsset)
    let artifactPath: string | undefined
    if (artifactAsset) {
      artifactPath = join(directory, names.artifact)
      await downloadArtifact(feed, inventory.tag, artifactAsset, artifactPath)
    }
    return { ok: true, value: await use({ tag: inventory.tag, signedManifest, artifactPath }) }
  } catch (error) {
    if (error instanceof ReleaseRefusal) return { ok: false, code: error.code }
    throw error
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}
