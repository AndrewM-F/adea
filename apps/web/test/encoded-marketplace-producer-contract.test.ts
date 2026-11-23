// Adea #286 R4: the marketplace catalog the plugins producer publishes is the one Adea's consumer
// reads. The fixtures are a copy of plugins `fixtures/expected/` at plugins main f2e4db7 (MR !85,
// tree identical to 12fbf0c0, the offline parity set `packages/cli/src/fixture-parity.test.ts`
// checks). Each artifact is a string; its digest in `integrity.json` is `sha256` of its JSON-quoted
// text (plugins `digest(content)` of a string). The checks below prove that digest rule, the
// catalog id, and that every plugin id, release id and digest the catalog carries is accepted by
// Adea's install-route patterns (`apps/web/src/start/routes/api/marketplace/install.ts`).
import { createHash } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, test } from 'bun:test'

import type { MarketplaceCatalogArtifacts } from '@adea-ai/api-client'

const dir = join(import.meta.dir, 'fixtures/marketplace-producer')
const text = (name: string): string => readFileSync(join(dir, name), 'utf8')
const sha = (value: string): string => `sha256:${createHash('sha256').update(value).digest('hex')}`

type Integrity = { catalogId: string; files: Record<string, string> }
type Catalog = {
  catalogId: string
  plugins: Array<{
    pluginId: string
    currentReleaseId: string
    availableReleases: Array<{
      releaseId: string
      canonicalContentDigest: string
      resolvedCommitSha: string
      contentResolution: string
    }>
  }>
}

const integrity = JSON.parse(text('integrity.json')) as Integrity
const catalog = JSON.parse(text('catalog.v1.json')) as Catalog

describe('marketplace producer catalog (plugins fixtures) on the Adea consumer', () => {
  test('every artifact integrity.json declares is present and digests to its declared value', () => {
    const names = Object.keys(integrity.files)
    expect(names.length).toBeGreaterThan(0)
    const mismatched = names.filter(
      (name) => sha(JSON.stringify(text(name))) !== integrity.files[name]
    )
    expect(mismatched).toEqual([])
  })

  test('the fixture directory holds exactly the artifacts integrity.json declares, plus integrity', () => {
    const onDisk = readdirSync(dir)
      .filter((name) => name !== 'integrity.json')
      .toSorted()
    expect(onDisk).toEqual(Object.keys(integrity.files).toSorted())
  })

  test('the catalog id is the one integrity.json names', () => {
    expect(catalog.catalogId).toBe(integrity.catalogId)
  })

  test('the consumer artifact set has the shape Adea reads', () => {
    const artifacts = {
      'catalog.v1.json': text('catalog.v1.json'),
      'catalog-summary.v1.json': text('catalog-summary.v1.json'),
      'categories.v1.json': text('categories.v1.json'),
      'compatibility.v1.json': text('compatibility.v1.json'),
      'integrity.json': text('integrity.json'),
      'sources.lock.json': text('sources.lock.json'),
      'catalog-index.v1.json': text('catalog-index.v1.json'),
    } satisfies MarketplaceCatalogArtifacts
    expect(Object.keys(artifacts).length).toBe(7)
  })

  test('every release is source-pinned and fully resolved, and its current release is one it lists', () => {
    // Source and digest: each release names the exact commit it was built from and a complete
    // content resolution, and every plugin's current release is one of its available releases.
    const releases = catalog.plugins.flatMap((plugin) => plugin.availableReleases)
    const sourced = releases.filter((release) => !/^[0-9a-f]{40}$/u.test(release.resolvedCommitSha))
    expect(sourced).toEqual([])
    const unresolved = releases.filter((release) => release.contentResolution !== 'complete')
    expect(unresolved).toEqual([])
    const orphaned = catalog.plugins.filter(
      (plugin) =>
        !plugin.availableReleases.some((release) => release.releaseId === plugin.currentReleaseId)
    )
    expect(orphaned).toEqual([])
  })

  test('every plugin id, release id and digest the catalog carries passes the install route patterns', () => {
    const pluginId = /^plugin:[a-z0-9-]+:[a-z0-9][a-z0-9-]{1,127}$/u
    const releaseId = /^release:[a-f0-9]{64}$/u
    const digest = /^sha256:[a-f0-9]{64}$/u
    const releases = catalog.plugins.flatMap((plugin) =>
      plugin.availableReleases.map((release) => ({ plugin, release }))
    )
    expect(releases.length).toBeGreaterThan(0)
    expect(catalog.plugins.filter((plugin) => !pluginId.test(plugin.pluginId))).toEqual([])
    expect(releases.filter(({ release }) => !releaseId.test(release.releaseId))).toEqual([])
    expect(releases.filter(({ release }) => !digest.test(release.canonicalContentDigest))).toEqual(
      []
    )
  })
})
