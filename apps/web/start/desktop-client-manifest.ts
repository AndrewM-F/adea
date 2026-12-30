import { createHash } from 'node:crypto'
import {
  CLIENT_ASSET_ASSET_PATTERN,
  CLIENT_ASSET_CHUNK_PATTERN,
  clientAssetAssetEvidenceKey,
  clientAssetChunkEvidenceKey,
  createClientAssetManifest,
  parseClientAssetManifest,
  type ClientAssetManifest,
} from '@adea-ai/app-framework/client-asset-manifest'

type ClientAssetBundle = Parameters<typeof createClientAssetManifest>[0]
type ClientAssetOutput = Parameters<typeof createClientAssetManifest>[1]
type ClientAssetEvidence = ReadonlyMap<string, number>

export const DESKTOP_CLIENT_ASSET_OUTPUT: ClientAssetOutput = {
  assetFileNames: CLIENT_ASSET_ASSET_PATTERN,
  chunkFileNames: CLIENT_ASSET_CHUNK_PATTERN,
  entryFileNames: CLIENT_ASSET_CHUNK_PATTERN,
}

const JS_OR_CSS = /\.(?:js|css)$/i
const NAMELESS_HASHED_ASSET = /^assets\/([^/\\]+)-([A-Za-z0-9_-]{8})\.(js|css)$/

/**
 * Content identity of a named asset as the naming callback saw it. The callback
 * source carries Vite's internal trailing `$vite$` marker comment, which the
 * emitted asset has stripped; drop it from both sides so this proves the
 * callback named that exact output when several assets share a name.
 */
export function desktopClientAssetSourceEvidenceKey(asset: {
  name?: string | null
  source: string | Uint8Array
}): string | undefined {
  if (typeof asset.name !== 'string' || asset.name.length === 0) return undefined
  const source =
    typeof asset.source === 'string'
      ? asset.source.replace(/\/\*\$vite\$:[^*]*\*\/$/, '')
      : asset.source
  const digest = createHash('sha256').update(source).digest('hex')
  return JSON.stringify([asset.name, digest])
}

/**
 * Rolldown runs the filename callbacks for chunks with a facade module
 * (dynamic route and workspace entries) with `isEntry: true`, while the
 * emitted bundle marks those chunks `isEntry: false`. The framework's evidence
 * key includes that flag, so carry the callback's single match over to the
 * emitted chunk when the identity is otherwise identical.
 */
export function completeChunkNamingEvidence(
  bundle: ClientAssetBundle,
  namingEvidence: ClientAssetEvidence
): Map<string, number> {
  const evidence = new Map(namingEvidence)
  for (const item of Object.values(bundle)) {
    if (item.type !== 'chunk') continue
    const key = clientAssetChunkEvidenceKey(item)
    if (evidence.has(key)) continue
    const callbackKey = clientAssetChunkEvidenceKey({ ...item, isEntry: !item.isEntry })
    if (namingEvidence.get(callbackKey) === 1) evidence.set(key, 1)
  }
  return evidence
}

function validatedManifestAsset(
  item: Extract<ClientAssetBundle[string], { type: 'asset' }>,
  name: string,
  evidenceKey: string
): ClientAssetManifest['assets'][number] | undefined {
  const candidate = createClientAssetManifest(
    { [item.fileName]: { ...item, name } },
    DESKTOP_CLIENT_ASSET_OUTPUT,
    new Map([[evidenceKey, 1]])
  )
  return candidate.assets.find(({ path }) => path === `/${item.fileName}`)
}

/**
 * The framework manifest covers every output it can prove came from the naming
 * callbacks. Two build outputs need the same proof carried through here:
 * - duplicate asset names (Vite emits two CSS assets named after one chunk),
 *   admitted only when the callback named that exact name and source digest once;
 * - nameless hashed assets (Vite's worker bundles), admitted only through the
 *   framework's own hashed-name validation with their filename's name/hash.
 * Everything else keeps the framework's evidence and ambiguity rules.
 */
export function createDesktopClientAssetManifest(
  bundle: ClientAssetBundle,
  namingEvidence: ClientAssetEvidence,
  sourceEvidence: ClientAssetEvidence
): ClientAssetManifest {
  const candidate = createClientAssetManifest(
    bundle,
    DESKTOP_CLIENT_ASSET_OUTPUT,
    completeChunkNamingEvidence(bundle, namingEvidence)
  )
  const listed = new Set(candidate.assets.map(({ path }) => path))
  const bundledIdentities = new Map<string, number>()
  for (const item of Object.values(bundle)) {
    if (item.type !== 'asset' || !item.fileName.startsWith('assets/')) continue
    if (!JS_OR_CSS.test(item.fileName)) continue
    const identity = desktopClientAssetSourceEvidenceKey(item)
    if (identity) bundledIdentities.set(identity, (bundledIdentities.get(identity) ?? 0) + 1)
  }

  const extra: ClientAssetManifest['assets'][number][] = []
  for (const item of Object.values(bundle)) {
    if (item.type !== 'asset' || !item.fileName.startsWith('assets/')) continue
    if (!JS_OR_CSS.test(item.fileName)) continue
    const path = `/${item.fileName}`
    if (listed.has(path)) continue

    let resolved: ClientAssetManifest['assets'][number] | undefined
    if (typeof item.name === 'string' && item.name.length > 0) {
      const evidenceKey = clientAssetAssetEvidenceKey(item)
      const identity = desktopClientAssetSourceEvidenceKey(item)
      if (
        identity &&
        sourceEvidence.get(identity) === 1 &&
        bundledIdentities.get(identity) === 1 &&
        (namingEvidence.get(evidenceKey) ?? 0) >= 1
      )
        resolved = validatedManifestAsset(item, item.name, evidenceKey)
    } else {
      const match = NAMELESS_HASHED_ASSET.exec(item.fileName)
      if (match) {
        const name = `${match[1]}.${match[3]}`
        resolved = validatedManifestAsset(item, name, clientAssetAssetEvidenceKey({ name }))
      }
    }
    if (!resolved) continue
    if (listed.has(resolved.path)) throw new Error('Duplicate client asset manifest path')
    listed.add(resolved.path)
    extra.push(resolved)
  }
  if (extra.length === 0) return candidate

  const assets = [...candidate.assets, ...extra]
  // Sort a fresh local copy; the consumer targets ES2022.
  // oxlint-disable-next-line unicorn/no-array-sort
  assets.sort((left, right) => left.path.localeCompare(right.path))
  return { format: candidate.format, assets }
}

/** Fail the desktop build check when emitted hashed assets or startup chunks are unlisted. */
export function assertDesktopClientAssetManifestCovers(
  manifest: unknown,
  emittedPaths: readonly string[],
  startupPaths: readonly string[]
): void {
  const listed = parseClientAssetManifest(manifest)
  if (listed.size === 0 && (emittedPaths.length > 0 || startupPaths.length > 0))
    throw new Error('Desktop client asset manifest is missing or invalid')
  const missing = emittedPaths.filter((path) => !listed.has(path))
  if (missing.length > 0)
    throw new Error(
      `Desktop client asset manifest is missing ${missing.length} emitted hashed asset(s): ${missing.slice(0, 5).join(', ')}`
    )
  const missingStartup = startupPaths.filter((path) => !listed.has(path))
  if (missingStartup.length > 0)
    throw new Error(
      `Desktop client asset manifest is missing ${missingStartup.length} startup chunk(s): ${missingStartup.slice(0, 5).join(', ')}`
    )
}
