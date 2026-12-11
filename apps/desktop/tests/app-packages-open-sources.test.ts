// Open installs: a catalog without keys is read unsigned (its apps unverified); a source with keys
// still needs a good signature, and a bad or missing one is refused, never read as unsigned.
import { describe, expect, test } from 'bun:test'
import { generateKeyPairSync, sign } from 'node:crypto'

import {
  catalogSigningPayload,
  verifyCatalog,
  type CatalogBody,
} from '../shell/src/app-packages/catalog'
import { parseAppSource, sourceFromCatalogLink } from '../shell/src/app-packages/sources'

const NOW = Date.parse('2026-12-11T12:00:00Z')

const BODY: CatalogBody = {
  schema: 'adea.app-catalog/v1',
  source: 'community',
  sequence: 3,
  issuedAt: '2026-12-11T00:00:00Z',
  expiresAt: '2027-01-01T00:00:00Z',
  apps: [
    {
      id: 'community.quick-notes',
      version: '0.1.0',
      name: 'Quick Notes',
      publisher: 'Example',
      description: 'Notes',
      kind: 'module',
      permissions: [],
      minAdea: '0.1.0',
      url: 'packages/quick-notes-0.1.0.tar.gz',
      sha256: 'a'.repeat(64),
      bytes: 100,
      unpackedBytes: 200,
      manifestSha256: 'b'.repeat(64),
    },
  ],
  revoked: [],
}

function keyPair() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const jwk = publicKey.export({ format: 'jwk' })
  return {
    privateKey,
    key: { keyId: 'community-1', publicKey: Buffer.from(jwk.x!, 'base64url').toString('base64') },
  }
}

function signed(body: CatalogBody, privateKey: ReturnType<typeof keyPair>['privateKey']) {
  return {
    catalog: body,
    keyId: 'community-1',
    signature: sign(null, catalogSigningPayload(body), privateKey).toString('base64'),
  }
}

describe('a source without keys', () => {
  test('reads a bare catalog body as unverified', () => {
    const result = verifyCatalog(BODY, { source: 'community', keys: [], now: NOW })
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.value.verified).toBe(false)
      expect(result.value.catalog.apps[0]!.id).toBe('community.quick-notes')
    }
  })

  test('reads `{ catalog }` and a signed catalog it cannot check as unverified', () => {
    const { privateKey } = keyPair()
    for (const raw of [{ catalog: BODY }, signed(BODY, privateKey)]) {
      const result = verifyCatalog(raw, { source: 'community', keys: [], now: NOW })
      expect(result.ok && result.value.verified).toBe(false)
      expect(result.ok).toBe(true)
    }
  })

  test('still checks the schema and the source', () => {
    expect(
      verifyCatalog({ ...BODY, apps: [{ id: 'x' }] }, { source: 'community', keys: [] })
    ).toEqual({ ok: false, code: 'catalog_invalid' })
    expect(verifyCatalog({ ...BODY, extra: 1 }, { source: 'community', keys: [] })).toEqual({
      ok: false,
      code: 'catalog_invalid',
    })
    expect(verifyCatalog(BODY, { source: 'other', keys: [] })).toEqual({
      ok: false,
      code: 'wrong_source',
    })
    expect(
      verifyCatalog({ catalog: BODY, keyId: 'community-1' }, { source: 'community', keys: [] })
    ).toEqual({ ok: false, code: 'catalog_invalid' })
  })
})

describe('a source with keys', () => {
  test('a good signature is verified', () => {
    const { privateKey, key } = keyPair()
    const result = verifyCatalog(signed(BODY, privateKey), {
      source: 'community',
      keys: [key],
      now: NOW,
    })
    expect(result.ok && result.value.verified).toBe(true)
  })

  test('an unsigned or wrongly signed catalog is refused, not downgraded', () => {
    const { key } = keyPair()
    const other = keyPair()
    for (const raw of [BODY, { catalog: BODY }, signed(BODY, other.privateKey)])
      expect(verifyCatalog(raw, { source: 'community', keys: [key], now: NOW })).toEqual({
        ok: false,
        code: 'signature_invalid',
      })
  })
})

describe('sources anyone adds', () => {
  test('keys are optional; adea, community, link and local are reserved', () => {
    const base = {
      name: 'Team apps',
      kind: 'private',
      catalogUrl: 'https://apps.example.dev/c.json',
    }
    expect(parseAppSource({ id: 'team', ...base })?.keys).toEqual([])
    for (const id of ['adea', 'community', 'link', 'local'])
      expect(parseAppSource({ id, ...base })).toBeNull()
    expect(
      parseAppSource({ id: 'x', ...base, catalogUrl: 'http://apps.example.dev/c.json' })
    ).toBeNull()
  })

  test('a pasted catalog link becomes an unsigned source with a stable id', () => {
    const source = sourceFromCatalogLink('https://Apps.Example.dev/catalog.json')
    expect(source).toMatchObject({ kind: 'private', name: 'apps.example.dev', keys: [] })
    expect(source!.id).toMatch(/^apps-example-dev-[a-f0-9]{8}$/)
    expect(sourceFromCatalogLink('https://apps.example.dev/catalog.json')!.id).toBe(source!.id)
    expect(sourceFromCatalogLink('http://apps.example.dev/catalog.json')).toBeNull()
  })
})
