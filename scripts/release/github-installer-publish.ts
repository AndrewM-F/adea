import { createHash } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { buildBom, stripJsonc } from './generate-sbom.ts'
import {
  feed,
  installerReceipt,
  releaseIdentity,
  repository,
  type DailyGate,
  type ReleaseAsset,
  type ReleaseLedger,
  type ReleaseManifest,
} from './github-installer-plan.ts'
import type { ReadableStream as NodeReadableStream } from 'node:stream/web'

/** A GitHub release as the REST API returns it, before it is checked. */
export interface GithubRelease {
  id?: number
  tag_name?: string
  body?: string
  draft?: boolean
  prerelease?: boolean
  assets?: unknown
}

/** One stored asset of a GitHub release, before it is checked. */
export interface GithubAsset {
  name?: string
  state?: string
  size?: number
  digest?: string
}

/** A file this job wrote itself, with the asset it is published as. */
export interface PublishedFile {
  file: string
  asset: ReleaseAsset
}

/** Calls the GitHub REST API; with optional set, a 404 answers null. */
export type GithubCall = (
  method: string,
  path: string,
  body?: unknown,
  optional?: boolean
) => Promise<unknown>

export interface MirrorOptions {
  tag: string
  source: string
  assets: readonly ReleaseAsset[]
  receipt?: PublishedFile
  sbom?: PublishedFile
  gh: GithubCall
  readPublic: (path: string) => Promise<unknown>
  upload: (id: number, asset: ReleaseAsset, file: string) => Promise<void>
  prepare: (asset: ReleaseAsset) => Promise<string>
}

const repoApi = `https://api.github.com/repos/${repository}`
const timeout = () => AbortSignal.timeout(300_000)
function assert(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new Error(reason)
}
const request = (url: string, args?: RequestInit): Promise<Response> =>
  fetch(url, { redirect: 'error', signal: timeout(), ...args })
async function json(url: string, args?: RequestInit): Promise<unknown> {
  const r = await request(url, args)
  assert(r.ok, `Release service returned HTTP ${r.status}`)
  return r.json()
}

async function download(url: string, file: string, asset: ReleaseAsset): Promise<void> {
  const r = await request(url)
  assert(r.ok && r.body, `Installer download failed (HTTP ${r.status})`)
  let size = 0
  const digest = createHash('sha256')
  const measure = new Transform({
    transform(chunk: Buffer, _, done) {
      size += chunk.length
      if (size > asset.size) return done(new Error('Installer exceeds its declared size'))
      digest.update(chunk)
      done(null, chunk)
    },
  })
  await pipeline(
    Readable.fromWeb(r.body as unknown as NodeReadableStream<Uint8Array>),
    measure,
    createWriteStream(file, { flags: 'wx', mode: 0o600 })
  )
  assert(
    size === asset.size && digest.digest('hex') === asset.sha256,
    'Installer checksum mismatch'
  )
}

export async function mirrorPublish({
  tag,
  source,
  assets,
  receipt,
  sbom,
  gh,
  readPublic,
  upload,
  prepare,
}: MirrorOptions): Promise<void> {
  const marker = `<!-- adea-gitlab-installer-mirror:${source} -->`
  const commit = (await gh('GET', `/commits/${tag}`)) as { sha?: unknown } | null
  assert(commit?.sha === source, 'GitHub has not mirrored the exact protected GitLab tag')
  const tagRef = (await gh('GET', `/git/ref/tags/${tag}`)) as { ref?: unknown } | null
  assert(tagRef?.ref === `refs/tags/${tag}`, 'GitHub tag is missing')
  let known = (await gh('GET', `/releases/tags/${tag}`, null, true)) as GithubRelease | null
  // The by-tag API is for published releases. Find our exact earlier draft on retry.
  if (!known) {
    for (let page = 1; page <= 10; page++) {
      const rows: unknown = await gh('GET', `/releases?per_page=100&page=${page}`)
      assert(Array.isArray(rows) && rows.length <= 100, 'Invalid GitHub release page')
      const matching = (rows as GithubRelease[]).filter((x) => x.tag_name === tag)
      assert(
        matching.length <= 1 && !(known && matching.length),
        'GitHub tag has ambiguous releases'
      )
      known ??= matching[0] ?? null
      if (rows.length < 100) break
      assert(page < 10, 'GitHub draft lookup exceeded its bound')
    }
  }
  const body = `Verified Adea installers built by GitLab for ${tag}.\n\n[Source release](https://gitlab.com/adea-ai/ade/adea/-/releases/${tag})\n\n${marker}`
  const row =
    known ??
    ((await gh('POST', '/releases', {
      tag_name: tag,
      name: `Adea ${tag} Daily`,
      body,
      draft: true,
      prerelease: true,
      make_latest: 'false',
    })) as GithubRelease | null)
  assert(
    row?.tag_name === tag &&
      row.id !== undefined &&
      Number.isSafeInteger(row.id) &&
      row.id > 0 &&
      typeof row.body === 'string' &&
      row.body.split('\n').includes(marker),
    'Refusing to modify a GitHub release not owned by this mirror job'
  )
  const releaseId = row.id
  const expected = new Map<string, ReleaseAsset>(assets.map((a) => [a.name, a]))
  if (receipt) {
    assert(
      receipt.asset.name === `Adea-${tag}-installer-receipt.json` &&
        !expected.has(receipt.asset.name),
      'Invalid installer receipt asset'
    )
    expected.set(receipt.asset.name, receipt.asset)
  }
  // The SBOM describes the same build, so it is published and verified with it.
  if (sbom) {
    assert(
      sbom.asset.name === `Adea-${tag}-sbom.cdx.json` && !expected.has(sbom.asset.name),
      'Invalid SBOM asset'
    )
    expected.set(sbom.asset.name, sbom.asset)
  }
  const verifiedAssets = (rows: unknown): Set<string> => {
    assert(Array.isArray(rows) && rows.length < 100, 'Unbounded GitHub asset list')
    const present = new Set<string>()
    for (const r of rows as GithubAsset[]) {
      const a = expected.get(r.name ?? '')
      assert(
        a &&
          r.name !== undefined &&
          !present.has(r.name) &&
          r.state === 'uploaded' &&
          r.size === a.size &&
          r.digest === `sha256:${a.sha256}`,
        'Existing GitHub asset is unexpected or has the wrong checksum'
      )
      present.add(r.name)
    }
    return present
  }
  const checkRemote = async () =>
    verifiedAssets(await gh('GET', `/releases/${releaseId}/assets?per_page=100`))
  const verifyPublic = async (prerelease: boolean | undefined): Promise<void> => {
    const publicRelease = (await readPublic(`/releases/tags/${tag}`)) as GithubRelease | null
    assert(
      publicRelease?.id === releaseId &&
        publicRelease.tag_name === tag &&
        publicRelease.draft === false &&
        publicRelease.prerelease === prerelease,
      'Verified release is not visible to unauthenticated GitHub clients'
    )
    assert(
      verifiedAssets(publicRelease.assets).size === expected.size,
      'Public GitHub release is missing verified assets'
    )
  }
  const existing = await checkRemote()
  if (row.draft === false) {
    assert(existing.size === expected.size, 'Published GitHub release is incomplete')
    await verifyPublic(row.prerelease)
    return
  }
  assert(row.draft === true && row.prerelease === true, 'Unexpected release publication state')
  // Verify every missing installer before sending any bytes to GitHub.
  const prepared: [ReleaseAsset, string][] = []
  for (const a of assets) {
    if (!existing.has(a.name)) prepared.push([a, await prepare(a)])
  }
  if (receipt && !existing.has(receipt.asset.name)) prepared.push([receipt.asset, receipt.file])
  if (sbom && !existing.has(sbom.asset.name)) prepared.push([sbom.asset, sbom.file])
  for (const [a, file] of prepared) await upload(releaseId, a, file)
  assert(
    (await checkRemote()).size === expected.size,
    'GitHub has not verified the full installer set'
  )
  const recheck = (await gh('GET', `/commits/${tag}`)) as { sha?: unknown } | null
  assert(recheck?.sha === source, 'GitHub tag changed during upload')
  const result = (await gh('PATCH', `/releases/${releaseId}`, {
    draft: false,
    prerelease: true,
    make_latest: 'false',
  })) as GithubRelease | null
  assert(
    result?.tag_name === tag && result.draft === false && result.prerelease === true,
    'GitHub prerelease did not publish'
  )
  await verifyPublic(true)
}

async function main(): Promise<void> {
  const { tag, source } = releaseIdentity(process.env)
  const token = process.env.ADEA_GITHUB_RELEASE_TOKEN
  assert(token, 'Missing protected GitHub release credential')
  const gate: DailyGate = JSON.parse(await readFile('desktop-lane/evidence/gate.json', 'utf8'))
  const lock = JSON.parse(stripJsonc(await readFile('bun.lock', 'utf8')))
  const pkg = JSON.parse(await readFile('package.json', 'utf8'))
  const [ledger, daily, release] = (await Promise.all(
    ['index.json', 'channels/daily.json', `${tag}/release.json`].map((path) =>
      json(feed + path, { cache: 'no-store' })
    )
  )) as [ReleaseLedger, ReleaseManifest, ReleaseManifest]
  const metadata = installerReceipt({
    tag,
    source,
    gate,
    ledger,
    daily,
    release,
    pipelineId: process.env.CI_PIPELINE_ID,
  })
  const headers = {
    authorization: `Bearer ${token}`,
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
  }
  const scratch = await mkdtemp(join(tmpdir(), 'adea-github-publish.'))
  try {
    const name = `Adea-${tag}-installer-receipt.json`
    const receiptPath = join(scratch, name)
    const bytes = Buffer.from(`${JSON.stringify(metadata)}\n`)
    await writeFile(receiptPath, bytes, { flag: 'wx', mode: 0o600 })
    const receipt: PublishedFile = {
      file: receiptPath,
      asset: { name, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') },
    }
    const sbomName = `Adea-${tag}-sbom.cdx.json`
    const sbomPath = join(scratch, sbomName)
    const sbomBytes = Buffer.from(`${JSON.stringify(buildBom({ lock, manifest: pkg }), null, 2)}\n`)
    await writeFile(sbomPath, sbomBytes, { flag: 'wx', mode: 0o600 })
    const sbom: PublishedFile = {
      file: sbomPath,
      asset: {
        name: sbomName,
        size: sbomBytes.length,
        sha256: createHash('sha256').update(sbomBytes).digest('hex'),
      },
    }
    await mirrorPublish({
      tag,
      source,
      assets: metadata.assets,
      receipt,
      sbom,
      readPublic: async (path) => {
        // Public success must not depend on the publishing credential.
        for (let attempt = 0; attempt < 3; attempt++) {
          const response = await request(repoApi + path, { cache: 'no-store' })
          if (response.ok) return response.json()
          await response.body?.cancel()
          if (response.status !== 404 || attempt === 2) return null
          await new Promise((resolve) => setTimeout(resolve, 2_000))
        }
        return null
      },
      gh: async (method, path, body, optional = false) => {
        const r = await request(repoApi + path, {
          method,
          headers: { ...headers, 'content-type': 'application/json' },
          body: body == null ? undefined : JSON.stringify(body),
        })
        if (optional && r.status === 404) return null
        assert(r.ok, `GitHub release operation returned HTTP ${r.status}`)
        return r.json()
      },
      prepare: async (a) => {
        const file = join(scratch, a.name)
        await download(`${feed}${tag}/${a.name}`, file, a)
        return file
      },
      upload: async (id, a, file) => {
        const url = `https://uploads.github.com/repos/${repository}/releases/${id}/assets?name=${encodeURIComponent(a.name)}`
        const r = await request(url, {
          method: 'POST',
          headers: {
            ...headers,
            'content-type':
              a.name === receipt.asset.name || a.name === sbom.asset.name
                ? 'application/json'
                : 'application/octet-stream',
            'content-length': String(a.size),
          },
          body: Bun.file(file),
        })
        assert(r.status === 201, `GitHub installer upload returned HTTP ${r.status}`)
        await r.body?.cancel()
      },
    })
    console.log(`Verified GitHub Daily installers for Adea ${tag}`)
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}

if (import.meta.main) {
  try {
    await main()
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'GitHub installer publication failed')
    process.exitCode = 1
  }
}
