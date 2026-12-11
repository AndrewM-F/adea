import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  MAX_CATALOG_BYTES,
  type CatalogBody,
  type CatalogEntry,
  verifyCatalog,
} from '../../apps/desktop/shell/src/app-packages/catalog'
import { downloadToFile, fetchBytes } from '../../apps/desktop/shell/src/app-packages/fetch'
import {
  APP_MANIFEST_FILE,
  isManifestRefusal,
  parseAppManifest,
} from '../../apps/desktop/shell/src/app-packages/manifest'
import { unpackTarGz } from '../../apps/desktop/shell/src/app-packages/tar'

import {
  type AppRelease,
  latestAppRelease,
  publicForgeFetch,
  publicRepository,
  topicRepositories,
} from './third-party-repositories'

const SOURCE = 'third-party'
const MAX_ARCHIVE_BYTES = 256 * 1024 * 1024
const MAX_UNPACKED_BYTES = 1024 * 1024 * 1024
const MAX_PACKAGE_FILES = 20_000
const DOWNLOAD_TIMEOUT_MS = 2 * 60_000
const MAX_MANIFEST_BYTES = 64 * 1024

type CrawlOptions = Readonly<{
  submissions: readonly string[]
  scratch?: string
  now?: Date
  fetch?: typeof fetch
  githubToken?: string
  onRefusal?: (repo: string, reason: string) => void
}>

async function inspectRelease(
  release: AppRelease,
  scratch: string,
  fetcher: typeof fetch
): Promise<CatalogEntry> {
  const manifest = parseAppManifest(JSON.parse(release.manifest.toString('utf8')))
  if (isManifestRefusal(manifest)) throw new Error(`invalid manifest field: ${manifest.field}`)
  const name = `${manifest.id}-${manifest.version}.tar.gz`
  const matchingArchives = release.assets.filter((asset) => asset.name === name)
  const matchingChecksums = release.assets.filter((asset) => asset.name === `${name}.sha256`)
  const [archive] = matchingArchives
  const [checksum] = matchingChecksums
  if (!archive || !checksum || matchingArchives.length !== 1 || matchingChecksums.length !== 1)
    throw new Error('expected one archive and one checksum with matching release asset names')
  if (archive.bytes !== undefined && archive.bytes > MAX_ARCHIVE_BYTES)
    throw new Error('archive exceeds the download limit')
  const expected = (
    await fetchBytes(checksum.url, {
      fetch: fetcher,
      timeoutMs: DOWNLOAD_TIMEOUT_MS,
      maxBytes: 4096,
    })
  )
    .toString('utf8')
    .trim()
  const digestPattern = /^([a-fA-F0-9]{64})(?:[ \t]+\*?([^\r\n]+))?$/
  const match = digestPattern.exec(expected)
  if (!match?.[1] || (match[2] !== undefined && match[2] !== name))
    throw new Error('invalid SHA-256 file')

  const work = await mkdtemp(join(scratch, 'adea-app-index-'))
  try {
    const file = join(work, 'archive.tar.gz')
    const archiveInfo = await downloadToFile(archive.url, file, {
      fetch: fetcher,
      timeoutMs: DOWNLOAD_TIMEOUT_MS,
      maxBytes: archive.bytes ?? MAX_ARCHIVE_BYTES,
    })
    if (
      archiveInfo.sha256 !== match[1].toLowerCase() ||
      (archive.bytes !== undefined && archiveInfo.bytes !== archive.bytes)
    )
      throw new Error('archive SHA-256 or size does not match the release')

    const unpacked = join(work, 'unpacked')
    const files = await unpackTarGz(file, unpacked, {
      maxBytes: MAX_UNPACKED_BYTES,
      maxFiles: MAX_PACKAGE_FILES,
    })
    const packedManifest = files.find((entry) => entry.path === APP_MANIFEST_FILE)
    if (
      !packedManifest ||
      packedManifest.bytes > MAX_MANIFEST_BYTES ||
      !release.manifest.equals(await readFile(join(unpacked, APP_MANIFEST_FILE)))
    )
      throw new Error('archive manifest differs from the manifest at the release tag')
    const requiredFiles = [
      manifest.module?.entry,
      manifest.module?.css,
      manifest.sidecar?.command[0],
      manifest.icon,
    ]
    if (requiredFiles.some((path) => path && !files.some((entry) => entry.path === path)))
      throw new Error('archive is missing files declared in the manifest')

    return {
      id: manifest.id,
      version: manifest.version,
      name: manifest.name,
      publisher: manifest.publisher,
      description: manifest.description,
      kind: manifest.kind,
      permissions: manifest.permissions,
      minAdea: manifest.minAdea,
      url: archive.url,
      sha256: archiveInfo.sha256,
      bytes: archiveInfo.bytes,
      unpackedBytes: files.reduce((sum, entry) => sum + entry.bytes, 0),
      manifestSha256: createHash('sha256').update(release.manifest).digest('hex'),
    }
  } finally {
    await rm(work, { recursive: true, force: true })
  }
}

/** Reads author repos and returns an unsigned catalog. Downloaded packages are used once for validation. */
export async function crawlAppCatalog(options: CrawlOptions): Promise<CatalogBody> {
  const fetcher = publicForgeFetch(options.fetch ?? fetch)
  const discovered = await topicRepositories(fetcher, options.githubToken)
  const submitted = options.submissions.map((url) => {
    const repo = publicRepository(url)
    if (!repo) throw new Error('submissions must be public GitHub or GitLab repository URLs')
    return repo
  })
  const repos = new Map(
    [...discovered, ...submitted].map((repo) => [`${repo.forge}/${repo.path}`.toLowerCase(), repo])
  )
  const apps = new Map<string, CatalogEntry>()
  const collisions = new Set<string>()
  for (const [key, repo] of repos) {
    try {
      const release = await latestAppRelease(repo, fetcher)
      if (!release) continue
      const entry = await inspectRelease(release, options.scratch ?? tmpdir(), fetcher)
      if (apps.has(entry.id)) {
        collisions.add(entry.id)
        continue
      }
      apps.set(entry.id, entry)
    } catch (error) {
      options.onRefusal?.(key, error instanceof Error ? error.message : 'unknown refusal')
    }
  }
  for (const id of collisions) {
    apps.delete(id)
    options.onRefusal?.(id, 'more than one repository publishes this app id')
  }

  const now = options.now ?? new Date()
  const catalog = {
    schema: 'adea.app-catalog/v1',
    source: SOURCE,
    sequence: now.valueOf(),
    issuedAt: now.toISOString(),
    apps: [...apps.values()].toSorted((left, right) => left.id.localeCompare(right.id)),
    revoked: [],
  }
  const checked = verifyCatalog(catalog, { source: SOURCE, keys: [] })
  if (!checked.ok) throw new Error(`cannot publish third-party app catalog: ${checked.code}`)
  if (Buffer.byteLength(`${JSON.stringify(checked.value.catalog)}\n`) > MAX_CATALOG_BYTES)
    throw new Error('third-party app catalog exceeds the download limit')
  return checked.value.catalog
}

if (import.meta.main) {
  const [output] = process.argv.slice(2)
  if (!output || process.argv.length !== 3) {
    console.error('Usage: bun scripts/apps/crawl-app-catalog.ts <output.json>')
    process.exitCode = 2
  } else {
    const submissions: unknown = await Bun.file(
      new URL('./third-party-submissions.json', import.meta.url)
    ).json()
    if (!Array.isArray(submissions) || !submissions.every((item) => typeof item === 'string'))
      throw new Error('third-party-submissions.json must be an array of repository URLs')
    const catalog = await crawlAppCatalog({
      submissions,
      githubToken: process.env.ADEA_APP_INDEX_GITHUB_TOKEN,
      onRefusal: (repo, reason) => console.error('%s: %s', repo, JSON.stringify(reason)),
    })
    await writeFile(output, `${JSON.stringify(catalog)}\n`)
    console.log('Indexed %d third-party apps in %s', catalog.apps.length, output)
  }
}
