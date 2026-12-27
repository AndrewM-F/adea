// Moves the adea.dev Daily channel to a release the protected job has just published on GitHub.
// The binaries stay on GitHub. R2 gets only metadata, in this order:
//   1. <app>/<tag>/release.json: every published GitHub asset with its size and SHA-256. It is
//      immutable, and an existing one with other bytes stops the run.
//   2. <app>/index.json: the release ledger.
//   3. An anonymous readback through https://adea.dev/releases/ of release.json, every signed
//      Daily descriptor (bytes must hash to the listed SHA-256) and a one-byte range of every
//      updater and CLI archive. The site serves listed GitHub assets for a tag whose R2 folder
//      holds only release.json (adea-ai/misc/site worker/github-receipt-origin.ts).
//   4. <app>/install/install.sh and install.ps1, when the caller passes them: the scripts that
//      https://adea.dev/install.sh and install.ps1 serve, from the released commit.
//   5. <app>/channels/daily.json last, with the same bytes as release.json. A newer Daily is never
//      replaced by an older tag.
// Any failure leaves the previous pointer in place. A rerun is idempotent.
import { createHash } from 'node:crypto'
import pin from '../../apps/desktop/shell/src/pi-device/pi-host-pin.json' with { type: 'json' }
import { parsePiRuntime } from '../../apps/desktop/shell/src/pi-device/pi-runtime.ts'

export const FEED = 'https://adea.dev/releases/'
export const BUCKET = 'adea-releases'
const TAG = /^v(0|[1-9]\d{0,9})\.(0|[1-9]\d{0,9})\.(0|[1-9]\d{0,9})$/
const SHA = /^[0-9a-f]{40}$/
const DIGEST = /^[0-9a-f]{64}$/
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,179}$/
const APPS = { adea: 'Adea', cortana: 'Cortana' } as const
type App = keyof typeof APPS

/** A release asset as the caller lists it, before it is checked. */
export interface AssetInput {
  name?: string
  size?: number
  sha256?: string
}

/** One checked row of release.json. */
export interface AssetRow {
  name: string
  size: number
  sha256: string
}

/** The install scripts adea.dev serves from the bucket. */
export type InstallerName = 'install.sh' | 'install.ps1'

/** One row of the release ledger. */
export interface LedgerRow {
  tag?: string
  kind?: string
  version?: string
  sourceSha?: string
  publishedAt?: string
}

/** The metadata store for the release bucket. */
export interface ReleaseStore {
  read(key: string): Promise<string | null>
  /** Stored as JSON unless `type` says otherwise. */
  write(key: string, text: string, type?: string): Promise<void>
}

/** One anonymous read of the public feed. */
export interface PublicRead {
  status: number
  headers: Headers
  bytes: Uint8Array
}

export type ReadPublic = (path: string, headers?: Record<string, string>) => Promise<PublicRead>

/** The S3 client constructor this script needs: Bun's, or a test double. */
export type S3ClientConstructor = new (options: {
  accessKeyId?: string
  secretAccessKey?: string
  endpoint: string
  bucket: string
  region: string
}) => {
  file(key: string): { exists(): Promise<boolean>; text(): Promise<string> }
  write(key: string, text: string, options: { type: string }): Promise<unknown>
}

function require(test: unknown, message: string): asserts test {
  if (!test) throw new Error(message)
}
const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex')
const version = (tag: string): number[] | null => TAG.exec(tag)?.slice(1).map(Number) ?? null
export const PI_PIN = 'pi-host-pin.json'

/** The shell's reviewed pin, in the same canonical format written by update-pin.ts. */
export function reviewedPiPin(): Buffer {
  const bytes = Buffer.from(JSON.stringify(pin, null, 2) + '\n')
  require(bytes.length <= 4096 &&
    parsePiRuntime(pin.piRuntime) &&
    /^workspace-v\d+\.\d+\.\d+$/.test(pin.release) &&
    DIGEST.test(pin.sha256) &&
    pin.storeOwnershipProtocol === 1 &&
    pin.octyMachines === 1, 'Invalid reviewed Pi host pin')
  return bytes
}

// Only called with tags that already matched TAG.
const newer = (a: string, b: string): number => {
  const [x, y] = [version(a) ?? [], version(b) ?? []]
  return x[0] - y[0] || x[1] - y[1] || x[2] - y[2]
}

/** The release.json bytes for a published tag: rows sorted by name, one per asset. */
export function releaseDocument({
  tag,
  publishedAt,
  assets,
}: {
  tag?: string
  publishedAt?: string
  assets?: readonly AssetInput[]
}): string {
  require(TAG.test(tag ?? ''), 'Invalid release tag')
  require(Number.isFinite(Date.parse(publishedAt ?? '')), 'Invalid publication time')
  require(Array.isArray(assets) && assets.length > 0, 'A release needs assets')
  const rows = assets
    .map(({ name, size, sha256: digest }) => ({ name, size, sha256: digest }))
    // Rows without a name sort as the JavaScript comparison leaves them; the check below refuses them.
    // oxlint-disable-next-line unicorn/no-array-sort -- ES2022 library target
    .sort((a, b) => {
      const [x, y] = [a.name as string, b.name as string]
      return x < y ? -1 : x > y ? 1 : 0
    })
  for (const [index, row] of rows.entries()) {
    require(NAME.test(row.name ?? '') &&
      row.name !== 'release.json' &&
      Number.isSafeInteger(row.size) &&
      (row.size ?? 0) > 0 &&
      DIGEST.test(row.sha256 ?? ''), `Invalid release asset row ${row.name}`)
    require(index === 0 || rows[index - 1].name !== row.name, `Duplicate release asset ${row.name}`)
  }
  return `${JSON.stringify({ tag, channel: 'daily', publishedAt, assets: rows }, null, 2)}\n`
}

/** The ledger with this release added once, newest first. */
export function ledgerDocument(
  current: string | null,
  {
    app,
    tag,
    sourceSha,
    publishedAt,
  }: { app: string; tag: string; sourceSha: string; publishedAt?: string }
): string | null {
  const ledger: { schema?: unknown; app?: unknown; releases?: unknown } | null =
    current === null ? { schema: 1, app, releases: [] } : JSON.parse(current)
  require(ledger?.schema === 1 &&
    ledger.app === app &&
    Array.isArray(ledger.releases), 'The release ledger has an unexpected shape')
  const known = ledger.releases as (LedgerRow | null)[]
  const listed = known.filter((row) => row?.tag === tag)
  require(listed.length <= 1, `The ledger lists ${tag} more than once`)
  if (listed.length === 1) {
    require(listed[0]?.sourceSha === sourceSha, `The ledger names another commit for ${tag}`)
    return null
  }
  const releases = [
    ...known,
    { tag, kind: 'daily', version: tag.slice(1), sourceSha, publishedAt },
    // oxlint-disable-next-line unicorn/no-array-sort -- ES2022 library target
  ].sort((a, b) => newer(b?.tag ?? '', a?.tag ?? ''))
  return JSON.stringify({ ...ledger, releases })
}

/** An R2 (S3 API) store for the release bucket, from the protected job's environment. */
export function r2Store(
  env: NodeJS.ProcessEnv,
  Client: unknown = (globalThis as { Bun?: { S3Client?: unknown } }).Bun?.S3Client
): ReleaseStore {
  const account = env.CLOUDFLARE_ACCOUNT_ID
  require(/^[0-9a-f]{32}$/.test(account ?? '') &&
    env.R2_ACCESS_KEY_ID &&
    env.R2_SECRET_ACCESS_KEY, 'Missing protected R2 release feed credentials (CLOUDFLARE_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY)')
  require(typeof Client === 'function', 'This runtime has no S3 client')
  const client = new (Client as S3ClientConstructor)({
    accessKeyId: env.R2_ACCESS_KEY_ID,
    secretAccessKey: env.R2_SECRET_ACCESS_KEY,
    endpoint: `https://${account}.r2.cloudflarestorage.com`,
    bucket: BUCKET,
    region: 'auto',
  })
  return {
    async read(key) {
      const file = client.file(key)
      if (!(await file.exists())) return null
      return file.text()
    },
    async write(key, text, type = 'application/json') {
      await client.write(key, text, { type })
    },
  }
}

/** Anonymous reads of the public feed, as clients see it. */
export function publicFeed(
  fetchImpl: (url: string, init: RequestInit) => Promise<Response> = fetch,
  feed = FEED
): ReadPublic {
  return async (path, headers = {}) => {
    const response = await fetchImpl(feed + path, {
      headers: { 'cache-control': 'no-cache', ...headers },
      redirect: 'error',
      signal: AbortSignal.timeout(60_000),
    })
    const bytes = new Uint8Array(await response.arrayBuffer())
    return { status: response.status, headers: response.headers, bytes }
  }
}

function sameAssets(served: unknown, expected: readonly AssetRow[]): boolean {
  if (!Array.isArray(served) || served.length !== expected.length) return false
  const byName = new Map((served as (AssetInput | null)[]).map((row) => [row?.name, row] as const))
  return expected.every(
    (row) => byName.get(row.name)?.size === row.size && byName.get(row.name)?.sha256 === row.sha256
  )
}

async function verifyPublic({
  app,
  tag,
  document,
  rows,
  readPublic,
  attempts,
  wait,
}: {
  app: App
  tag: string
  document: string
  rows: readonly AssetRow[]
  readPublic: ReadPublic
  attempts: number
  wait: (attempt: number) => Promise<unknown>
}): Promise<void> {
  const title = APPS[app]
  const checks = [
    async () => {
      // The same assets, by name, size and digest. A pinned cohort may be served from the site's
      // own reviewed copy with other formatting.
      const { status, bytes } = await readPublic(`${app}/${tag}/release.json`)
      const served: { tag?: unknown; assets?: unknown } | null =
        status === 200 ? JSON.parse(new TextDecoder().decode(bytes)) : null
      return served?.tag === tag && sameAssets(served.assets, JSON.parse(document).assets)
    },
    ...rows
      .filter(({ name }) => /^(?:cli-)?daily-[a-z0-9-]+\.json$/.test(name))
      .map((row) => async () => {
        const { status, bytes } = await readPublic(`${app}/${tag}/${row.name}`)
        return status === 200 && bytes.length === row.size && sha256(bytes) === row.sha256
      }),
    ...rows
      .filter(
        ({ name }) =>
          (name.startsWith(`${title}-${tag}-`) && name.endsWith('.tar.zst')) ||
          (name.startsWith(`${app}-cli-${tag}-`) && name.endsWith('.tar.gz'))
      )
      .map((row) => async () => {
        const { status, headers } = await readPublic(`${app}/${tag}/${row.name}`, {
          range: 'bytes=0-0',
        })
        return status === 206 && headers.get('content-range') === `bytes 0-0/${row.size}`
      }),
  ]
  require(checks.length > 1, `${tag} has no Daily updater descriptors to verify`)
  if (app === 'adea') {
    checks.push(async () => {
      const { status, bytes } = await readPublic(`${app}/${tag}/${PI_PIN}`)
      return status === 200 && reviewedPiPin().equals(bytes)
    })
  }
  for (const check of checks) {
    let passed = false
    for (let attempt = 0; attempt < attempts && !passed; attempt++) {
      if (attempt) await wait(attempt)
      passed = await check().catch(() => false)
    }
    require(passed, `adea.dev does not serve the published ${tag} assets yet; Daily not moved`)
  }
}

/** Publishes the metadata, verifies it publicly, then moves Daily. Returns what it did. */
export async function advanceGithubDaily({
  app,
  tag,
  sourceSha,
  publishedAt,
  assets,
  installers = {},
  store,
  readPublic,
  log = console.log,
  attempts = 5,
  wait = (attempt) => new Promise((done) => setTimeout(done, 5000 * attempt)),
}: {
  app: string
  tag: string
  sourceSha: string
  publishedAt?: string
  assets: readonly AssetInput[]
  /** The install scripts to serve beside this Daily. */
  installers?: Partial<Record<InstallerName, string>>
  store: ReleaseStore
  readPublic: ReadPublic
  log?: (message: string) => void
  attempts?: number
  wait?: (attempt: number) => Promise<unknown>
}): Promise<{ advanced: boolean; daily: string }> {
  require(Object.hasOwn(APPS, app), 'Unknown desktop app')
  const desktop = app as App
  require(SHA.test(sourceSha ?? ''), 'Invalid source commit')
  const document = releaseDocument({ tag, publishedAt, assets })
  const rows: AssetRow[] = JSON.parse(document).assets
  if (desktop === 'adea') {
    // releaseDocument already rejects duplicate names. Refuse substitutions before any write.
    const row = rows.find(({ name }) => name === PI_PIN)
    const expected = reviewedPiPin()
    require(row?.size === expected.length &&
      row.sha256 === sha256(expected), 'Missing or mismatched Pi host pin')
  }
  const releaseKey = `${app}/${tag}/release.json`
  const existing = await store.read(releaseKey)
  if (existing === null) await store.write(releaseKey, document)
  else {
    const prior: { publishedAt?: string } = JSON.parse(existing)
    // A rerun keeps the first publication time; any other difference is refused.
    require(releaseDocument({ tag, publishedAt: prior.publishedAt, assets }) ===
      existing, `${releaseKey} already exists with other assets`)
  }
  const published = await store.read(releaseKey)
  require(published !== null &&
    (desktop !== 'adea' || published === (existing ?? document)), `${releaseKey} did not read back`)
  const ledgerKey = `${app}/index.json`
  const ledger = ledgerDocument(await store.read(ledgerKey), {
    app,
    tag,
    sourceSha,
    publishedAt: JSON.parse(published).publishedAt,
  })
  if (ledger !== null) await store.write(ledgerKey, ledger)
  await verifyPublic({ app: desktop, tag, document: published, rows, readPublic, attempts, wait })
  const channelKey = `${app}/channels/daily.json`
  const current = await store.read(channelKey)
  const currentTag: unknown = current === null ? null : JSON.parse(current)?.tag
  if (
    typeof currentTag === 'string' &&
    currentTag &&
    TAG.test(currentTag) &&
    newer(currentTag, tag) > 0
  ) {
    log(`Daily stays on ${currentTag}: it is newer than ${tag}`)
    return { advanced: false, daily: currentTag }
  }
  for (const [name, text] of Object.entries(installers)) {
    require(text.trim() !== '', `${name} is empty`)
    const key = `${app}/install/${name}`
    if ((await store.read(key)) !== text) await store.write(key, text, 'text/plain')
    require((await store.read(key)) === text, `${key} did not read back`)
  }
  if (current !== published) await store.write(channelKey, published)
  require((await store.read(channelKey)) === published, `${channelKey} did not read back`)
  log(`Daily now points to ${app} ${tag}`)
  return { advanced: true, daily: tag }
}
