// The Community source: Adea's built-in catalog of apps ported from open-source plugins. Its
// catalog is signed (so the archives are the ones Adea published) and may carry icons pinned by
// hash, so the App Library can show them before an install.
import { generateKeyPairSync, sign } from 'node:crypto'

import { describe, expect, test } from 'bun:test'

import {
  catalogSigningPayload,
  verifyCatalog,
  type CatalogBody,
} from '../shell/src/app-packages/catalog'
import { frameResponse } from '../shell/src/app-packages/frame'
import {
  builtInAppSources,
  COMMUNITY_SOURCE_ID,
  parseAppSource,
} from '../shell/src/app-packages/sources'

const ENTRY = {
  id: 'community.base64',
  version: '0.1.0',
  name: 'Base64',
  publisher: 'DanielSinclair, ported by Adea community',
  description: 'Encode or decode Base64 text',
  kind: 'module' as const,
  permissions: ['clipboard-write' as const],
  minAdea: '0.155.0',
  url: 'packages/community.base64-0.1.0.tar.gz',
  sha256: 'a'.repeat(64),
  bytes: 100,
  unpackedBytes: 200,
  manifestSha256: 'b'.repeat(64),
}

const body = (apps: readonly unknown[]): CatalogBody =>
  ({
    schema: 'adea.app-catalog/v1',
    source: 'community',
    sequence: 1,
    issuedAt: '2026-12-11T00:00:00Z',
    expiresAt: '2027-01-01T00:00:00Z',
    apps,
    revoked: [],
  }) as unknown as CatalogBody

const read = (apps: readonly unknown[]) =>
  verifyCatalog(body(apps), { source: 'community', keys: [] })

describe('the built-in Community source', () => {
  test('sits beside Adea, signed, under the release feed', () => {
    const community = builtInAppSources('https://adea.dev/releases/').find(
      (source) => source.id === COMMUNITY_SOURCE_ID
    )!
    expect(community.kind).toBe('community')
    expect(community.catalogUrl).toBe('https://adea.dev/releases/apps/community/catalog.v1.json')
    expect(community.keys.length).toBe(1)
    expect(Buffer.from(community.keys[0]!.publicKey, 'base64').length).toBe(32)
  })

  test('no added source can take its id', () => {
    expect(
      parseAppSource({
        id: 'community',
        name: 'Mine',
        kind: 'private',
        catalogUrl: 'https://example.dev/catalog.json',
      })
    ).toBeNull()
  })
})

describe('catalog icons', () => {
  test('an entry may name a PNG or SVG icon pinned by its hash', () => {
    for (const icon of ['icons/community.base64-0.1.0.png', 'https://cdn.example.dev/x.svg']) {
      const result = read([{ ...ENTRY, icon, iconSha256: 'c'.repeat(64) }])
      expect(result.ok).toBe(true)
      if (result.ok) expect(result.value.catalog.apps[0]!.icon).toBe(icon)
    }
    expect(read([ENTRY]).ok).toBe(true)
  })

  test('an icon without its hash, of another type, or outside the catalog is refused', () => {
    for (const extra of [
      { icon: 'icons/x.png' },
      { iconSha256: 'c'.repeat(64) },
      { icon: 'icons/x.html', iconSha256: 'c'.repeat(64) },
      { icon: '../x.png', iconSha256: 'c'.repeat(64) },
      { icon: 'http://example.dev/x.png', iconSha256: 'c'.repeat(64) },
      { icon: 'icons/x.png', iconSha256: 'nope' },
    ])
      expect(read([{ ...ENTRY, ...extra }])).toEqual({ ok: false, code: 'catalog_invalid' })
  })
})

describe('catalog expiry is optional', () => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const jwk = publicKey.export({ format: 'jwk' }) as { x: string }
  const key = { keyId: 'test', publicKey: Buffer.from(jwk.x, 'base64url').toString('base64') }
  const signed = (catalog: CatalogBody) => ({
    catalog,
    keyId: 'test',
    signature: sign(null, catalogSigningPayload(catalog), privateKey).toString('base64'),
  })
  const { expiresAt: _, ...lasting } = body([ENTRY])
  const years = Date.parse('2031-01-01T00:00:00Z')

  test('a signed catalog without expiresAt stays valid, and rollback is still refused', () => {
    const catalog = signed(lasting as CatalogBody)
    const result = verifyCatalog(catalog, { source: 'community', keys: [key], now: years })
    expect(result.ok).toBe(true)
    if (result.ok) expect('expiresAt' in result.value.catalog).toBe(false)
    expect(
      verifyCatalog(catalog, { source: 'community', keys: [key], now: years, lastSequence: 2 })
    ).toEqual({ ok: false, code: 'rolled_back' })
  })

  test('a catalog that sets expiresAt is refused after it', () => {
    const catalog = signed(body([ENTRY]))
    expect(verifyCatalog(catalog, { source: 'community', keys: [key], now: years })).toEqual({
      ok: false,
      code: 'expired',
    })
  })
})

describe('framed app CSP', () => {
  test('allows loopback frames only when the app runs a sidecar', () => {
    const base = {
      origin: 'http://127.0.0.1:41234',
      base: '/__apps/community.open-pencil/0.1.0/',
      grants: ['project-files'] as const,
    }
    expect(frameResponse(base).headers.get('content-security-policy')).toContain("frame-src 'none'")
    expect(
      frameResponse({ ...base, allowLoopbackFrame: true }).headers.get('content-security-policy')
    ).toContain('frame-src http://127.0.0.1:*')
  })
})
