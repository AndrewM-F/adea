import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Effect } from 'effect'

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
import {
  HostOperationFailure,
  hostNative,
  runHostEffect,
  runHostMain,
} from '../tooling/host-effect.ts'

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

const refuse = (message: string) => Effect.fail(new HostOperationFailure(new Error(message)))

function inspectReleaseEffect(
  release: AppRelease,
  scratch: string,
  fetcher: typeof fetch
): Effect.Effect<CatalogEntry, HostOperationFailure> {
  return Effect.gen(function* () {
    const manifest = parseAppManifest(JSON.parse(release.manifest.toString('utf8')))
    if (isManifestRefusal(manifest))
      return yield* refuse(`invalid manifest field: ${manifest.field}`)
    const name = `${manifest.id}-${manifest.version}.tar.gz`
    const matchingArchives = release.assets.filter((asset) => asset.name === name)
    const matchingChecksums = release.assets.filter((asset) => asset.name === `${name}.sha256`)
    const [archive] = matchingArchives
    const [checksum] = matchingChecksums
    if (!archive || !checksum || matchingArchives.length !== 1 || matchingChecksums.length !== 1)
      return yield* refuse(
        'expected one archive and one checksum with matching release asset names'
      )
    if (archive.bytes !== undefined && archive.bytes > MAX_ARCHIVE_BYTES)
      return yield* refuse('archive exceeds the download limit')
    const expected = (yield* hostNative(() =>
      fetchBytes(checksum.url, {
        fetch: fetcher,
        timeoutMs: DOWNLOAD_TIMEOUT_MS,
        maxBytes: 4096,
      })
    ))
      .toString('utf8')
      .trim()
    const digestPattern = /^([a-fA-F0-9]{64})(?:[ \t]+\*?([^\r\n]+))?$/
    const match = digestPattern.exec(expected)
    if (!match?.[1] || (match[2] !== undefined && match[2] !== name))
      return yield* refuse('invalid SHA-256 file')
    const digest = match[1]

    // The work directory holds the downloaded package only while it is checked.
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const work = yield* Effect.acquireRelease(
          hostNative(() => mkdtemp(join(scratch, 'adea-app-index-'))),
          (directory) =>
            hostNative(() => rm(directory, { recursive: true, force: true })).pipe(Effect.orDie)
        )
        const file = join(work, 'archive.tar.gz')
        const archiveInfo = yield* hostNative(() =>
          downloadToFile(archive.url, file, {
            fetch: fetcher,
            timeoutMs: DOWNLOAD_TIMEOUT_MS,
            maxBytes: archive.bytes ?? MAX_ARCHIVE_BYTES,
          })
        )
        if (
          archiveInfo.sha256 !== digest.toLowerCase() ||
          (archive.bytes !== undefined && archiveInfo.bytes !== archive.bytes)
        )
          return yield* refuse('archive SHA-256 or size does not match the release')

        const unpacked = join(work, 'unpacked')
        const files = yield* hostNative(() =>
          unpackTarGz(file, unpacked, {
            maxBytes: MAX_UNPACKED_BYTES,
            maxFiles: MAX_PACKAGE_FILES,
          })
        )
        const packedManifest = files.find((entry) => entry.path === APP_MANIFEST_FILE)
        if (
          !packedManifest ||
          packedManifest.bytes > MAX_MANIFEST_BYTES ||
          !release.manifest.equals(
            yield* hostNative(() => readFile(join(unpacked, APP_MANIFEST_FILE)))
          )
        )
          return yield* refuse('archive manifest differs from the manifest at the release tag')
        const requiredFiles = [
          manifest.module?.entry,
          manifest.module?.css,
          manifest.sidecar?.command[0],
          manifest.icon,
        ]
        if (requiredFiles.some((path) => path && !files.some((entry) => entry.path === path)))
          return yield* refuse('archive is missing files declared in the manifest')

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
        } satisfies CatalogEntry
      })
    )
  })
}

/** Reads author repos and returns an unsigned catalog. Downloaded packages are used once for validation. */
export const crawlAppCatalogEffect = (options: CrawlOptions) =>
  Effect.gen(function* () {
    const fetcher = publicForgeFetch(options.fetch ?? fetch)
    const discovered = yield* hostNative(() => topicRepositories(fetcher, options.githubToken))
    const submitted = []
    for (const url of options.submissions) {
      const repo = publicRepository(url)
      if (!repo) return yield* refuse('submissions must be public GitHub or GitLab repository URLs')
      submitted.push(repo)
    }
    const repos = new Map(
      [...discovered, ...submitted].map((repo) => [
        `${repo.forge}/${repo.path}`.toLowerCase(),
        repo,
      ])
    )
    const apps = new Map<string, CatalogEntry>()
    const collisions = new Set<string>()
    for (const [key, repo] of repos) {
      const inspected = yield* Effect.gen(function* () {
        const release = yield* hostNative(() => latestAppRelease(repo, fetcher))
        if (!release) return undefined
        // A release whose manifest is not JSON is a refusal like any other.
        return yield* Effect.suspend(() =>
          inspectReleaseEffect(release, options.scratch ?? tmpdir(), fetcher)
        ).pipe(Effect.catchDefect((defect) => Effect.fail(new HostOperationFailure(defect))))
      }).pipe(
        Effect.catch(({ original }) =>
          Effect.sync(() => {
            options.onRefusal?.(
              key,
              original instanceof Error ? original.message : 'unknown refusal'
            )
            return undefined
          })
        )
      )
      if (!inspected) continue
      if (apps.has(inspected.id)) {
        collisions.add(inspected.id)
        continue
      }
      apps.set(inspected.id, inspected)
    }
    for (const id of collisions) {
      apps.delete(id)
      options.onRefusal?.(id, 'more than one repository publishes this app id')
    }

    const now = options.now ?? new Date()
    const sorted = [...apps.values()]
    // oxlint-disable-next-line unicorn/no-array-sort -- ES2022 library target
    sorted.sort((left, right) => left.id.localeCompare(right.id))
    const catalog = {
      schema: 'adea.app-catalog/v1',
      source: SOURCE,
      sequence: now.valueOf(),
      issuedAt: now.toISOString(),
      apps: sorted,
      revoked: [],
    }
    const checked = verifyCatalog(catalog, { source: SOURCE, keys: [] })
    if (!checked.ok) return yield* refuse(`cannot publish third-party app catalog: ${checked.code}`)
    if (Buffer.byteLength(`${JSON.stringify(checked.value.catalog)}\n`) > MAX_CATALOG_BYTES)
      return yield* refuse('third-party app catalog exceeds the download limit')
    return checked.value.catalog
  })

/** Reads author repos and returns an unsigned catalog. Downloaded packages are used once for validation. */
export function crawlAppCatalog(options: CrawlOptions): Promise<CatalogBody> {
  return runHostEffect(crawlAppCatalogEffect(options))
}

/** The command line: writes the crawled catalog to `output`. */
export const mainEffect = (argv: readonly string[]) =>
  Effect.gen(function* () {
    const [output] = argv
    if (!output || argv.length !== 1) {
      console.error('Usage: bun scripts/apps/crawl-app-catalog.ts <output.json>')
      process.exitCode = 2
      return
    }
    const submissions: unknown = yield* hostNative(() =>
      Bun.file(new URL('./third-party-submissions.json', import.meta.url)).json()
    )
    if (!Array.isArray(submissions) || !submissions.every((item) => typeof item === 'string'))
      return yield* refuse('third-party-submissions.json must be an array of repository URLs')
    const catalog = yield* crawlAppCatalogEffect({
      submissions,
      githubToken: process.env.ADEA_APP_INDEX_GITHUB_TOKEN,
      onRefusal: (repo, reason) => console.error('%s: %s', repo, JSON.stringify(reason)),
    })
    yield* hostNative(() => writeFile(output, `${JSON.stringify(catalog)}\n`))
    console.log('Indexed %d third-party apps in %s', catalog.apps.length, output)
  })

if (import.meta.main) await runHostMain(mainEffect(process.argv.slice(2)))
