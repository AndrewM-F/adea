// The Community source: Adea's built-in catalog of apps ported from open-source plugins. Its
// catalog is signed (so the archives are the ones Adea published) and may carry icons pinned by
// hash, so the App Library can show them before an install.
import { generateKeyPairSync, sign } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, test } from 'bun:test'

import {
  catalogSigningPayload,
  verifyCatalog,
  type CatalogBody,
} from '../shell/src/app-packages/catalog'
import { allowOpaqueFrame, framePath, frameResponse } from '../shell/src/app-packages/frame'
import { createAppPackagesHost } from '../shell/src/app-packages/host'
import { packTarGz } from '../shell/src/app-packages/pack'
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

describe("a framed app's document", () => {
  const id = 'dev.example.notes'
  const manifest = {
    schema: 'adea.app/v1',
    id,
    version: '1.0.0',
    name: 'Notes',
    publisher: 'Example',
    description: 'Quick notes.',
    kind: 'module',
    sdk: 1,
    module: { entry: 'main.js' },
    permissions: [],
    minAdea: '0.1.0',
  }

  test('is served only at the address the window is given', async () => {
    const root = mkdtempSync(join(tmpdir(), 'adea-frame-'))
    try {
      const archive = packTarGz([
        { path: 'adea-app.json', data: Buffer.from(JSON.stringify(manifest)) },
        { path: 'main.js', data: Buffer.from('export default {}') },
      ])
      const host = createAppPackagesHost({
        root,
        releaseBase: 'https://releases.test/',
        vault: { get: () => undefined, set: () => {}, delete: () => {} } as never,
        adeaVersion: '1.0.0',
        builtInSources: [],
        policyPath: null,
        sidecarSandbox: null,
        fetch: (async () => new Response(new Uint8Array(archive))) as never,
      })
      const link = await host.addLink(
        'https://github.com/author/notes/releases/download/v1.0.0/notes.tar.gz'
      )
      if (link.kind !== 'package') throw new Error('not a package')
      await host.installStaged(link.preview.token, [])
      const origin = 'http://127.0.0.1:41234'
      const [app] = await host.loadable()
      expect(host.serve(app!.frame!, origin).status).toBe(200)
      const base = `/__apps/${id}/1.0.0/`
      for (const path of ['__frame', '__frame/', '__frame/key', framePath('dev.example.other')])
        expect(host.serve(base + path, origin).status).toBe(404)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe("Adea's files in an app's frame", () => {
  const module = () =>
    new Response('export {}', { headers: { 'content-type': 'text/javascript', vary: 'accept' } })
  const from = (origin?: string, method = 'GET') =>
    new Request('http://127.0.0.1:41234/assets/runtime.js', {
      method,
      headers: origin ? { origin } : {},
    })

  test('the frame may read them, and no other origin may', () => {
    const allowed = (origin?: string) =>
      allowOpaqueFrame(from(origin), module()).headers.get('access-control-allow-origin')
    expect(allowed('null')).toBe('*')
    expect(allowed()).toBeNull()
    expect(allowed('https://example.dev')).toBeNull()
  })

  test("a copy cached for Adea's own page is never reused for the frame", () => {
    for (const origin of [undefined, 'null'])
      expect(allowOpaqueFrame(from(origin), module()).headers.get('vary')).toBe('accept, origin')
  })

  test('pages and writes are left as they are', () => {
    const page = new Response('<p>', { headers: { 'content-type': 'text/html; charset=utf-8' } })
    expect(allowOpaqueFrame(from('null'), page)).toBe(page)
    const answer = module()
    expect(allowOpaqueFrame(from('null', 'POST'), answer)).toBe(answer)
  })
})
