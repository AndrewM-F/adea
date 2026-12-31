import { describe, expect, spyOn, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  declaredVersion,
  formatReceipt,
  main,
  parseReceipt,
  RECEIPT_PATH,
  readTarEntry,
  readWorkspaceManifests,
  REGISTRY,
  syncReceipt,
  tarballUrl,
  verifyPublished,
  type Fetch,
} from './sync-release-package-pins'

const TOOLS = '@adea-ai/app-framework-release-tools'
const unavailableRegistry: Fetch = async () => new Response('unavailable', { status: 503 })

function tar(files: Record<string, string>): Uint8Array<ArrayBuffer> {
  const blocks: Uint8Array<ArrayBuffer>[] = []
  const encoder = new TextEncoder()
  for (const [path, text] of Object.entries(files)) {
    const body = encoder.encode(text)
    const header = new Uint8Array(512)
    header.set(encoder.encode(path), 0)
    header.set(encoder.encode('0000644\0'), 100)
    header.set(encoder.encode(`${body.length.toString(8).padStart(11, '0')}\0`), 124)
    header.set(encoder.encode('0'), 156)
    header.set(encoder.encode('ustar\0'), 257)
    blocks.push(header)
    const padded = new Uint8Array(Math.ceil(body.length / 512) * 512)
    padded.set(body)
    blocks.push(padded)
  }
  blocks.push(new Uint8Array(1024))
  const out = new Uint8Array(blocks.reduce((sum, block) => sum + block.length, 0))
  let offset = 0
  for (const block of blocks) {
    out.set(block, offset)
    offset += block.length
  }
  return out
}

function tarball(name: string, version: string): Uint8Array<ArrayBuffer> {
  return Bun.gzipSync(
    tar({ 'package/package.json': JSON.stringify({ name, version }), 'package/index.js': '' })
  )
}

const sri = (bytes: Uint8Array<ArrayBuffer>) =>
  `sha512-${createHash('sha512').update(bytes).digest('base64')}`

function registry(
  entries: {
    name: string
    version: string
    bytes: Uint8Array<ArrayBuffer>
    integrity?: string
    url?: string
  }[]
): { fetch: Fetch; urls: string[] } {
  const urls: string[] = []
  const fetchImpl: Fetch = async (url) => {
    urls.push(url)
    for (const entry of entries) {
      if (url === `${REGISTRY}/${entry.name.replace('/', '%2f')}`) {
        const versions = Object.fromEntries(
          entries
            .filter((other) => other.name === entry.name)
            .map((other) => [
              other.version,
              {
                dist: {
                  tarball: other.url ?? tarballUrl(other.name, other.version),
                  integrity: other.integrity ?? sri(other.bytes),
                },
              },
            ])
        )
        return Response.json({ name: entry.name, versions })
      }
      if (url === (entry.url ?? tarballUrl(entry.name, entry.version)))
        return new Response(entry.bytes)
    }
    return new Response('not found', { status: 404 })
  }
  return { fetch: fetchImpl, urls }
}

const manifests = (version: string) => ({
  'apps/desktop': { devDependencies: { [TOOLS]: version } },
})

describe('sync-release-package-pins', () => {
  test('writes the receipt from verified registry bytes for the declared version', async () => {
    const bytes = tarball(TOOLS, '0.11.4')
    const { fetch, urls } = registry([{ name: TOOLS, version: '0.11.4', bytes }])
    const next = await syncReceipt(
      { [TOOLS]: { version: '0.11.3', integrity: `sha512-${'A'.repeat(86)}==` } },
      manifests('0.11.4'),
      fetch
    )
    expect(next).toEqual({ [TOOLS]: { version: '0.11.4', integrity: sri(bytes) } })
    expect(urls).toContain(tarballUrl(TOOLS, '0.11.4'))
    expect(urls.some((url) => url.includes('bun.lock'))).toBe(false)
  })

  test('is idempotent and refuses a hand-edited digest for an unchanged version', async () => {
    const bytes = tarball(TOOLS, '0.11.4')
    const { fetch } = registry([{ name: TOOLS, version: '0.11.4', bytes }])
    const good = { [TOOLS]: { version: '0.11.4', integrity: sri(bytes) } }
    expect(await syncReceipt(good, manifests('0.11.4'), fetch)).toEqual(good)
    const forged = { [TOOLS]: { version: '0.11.4', integrity: `sha512-${'B'.repeat(86)}==` } }
    await expect(syncReceipt(forged, manifests('0.11.4'), fetch)).rejects.toThrow(
      'does not match the registry'
    )
  })

  test('refuses bytes that do not match the registry integrity', async () => {
    const bytes = tarball(TOOLS, '0.11.4')
    const other = tarball(TOOLS, '0.11.5')
    const { fetch } = registry([{ name: TOOLS, version: '0.11.4', bytes, integrity: sri(other) }])
    await expect(verifyPublished(TOOLS, '0.11.4', fetch)).rejects.toThrow(
      'do not match the registry'
    )
  })

  test('refuses an archive whose package.json names another version', async () => {
    const bytes = tarball(TOOLS, '0.11.5')
    const { fetch } = registry([{ name: TOOLS, version: '0.11.4', bytes }])
    await expect(verifyPublished(TOOLS, '0.11.4', fetch)).rejects.toThrow(
      'names another package or version'
    )
  })

  test('refuses a tarball served from a non-canonical URL', async () => {
    const bytes = tarball(TOOLS, '0.11.4')
    const { fetch } = registry([
      { name: TOOLS, version: '0.11.4', bytes, url: 'https://example.invalid/x.tgz' },
    ])
    await expect(verifyPublished(TOOLS, '0.11.4', fetch)).rejects.toThrow('is not served from')
  })

  test('refuses a version the registry does not publish', async () => {
    const bytes = tarball(TOOLS, '0.11.4')
    const { fetch } = registry([{ name: TOOLS, version: '0.11.4', bytes }])
    await expect(verifyPublished(TOOLS, '9.9.9', fetch)).rejects.toThrow('is not published')
  })

  test('requires one exact declared version across manifests', () => {
    expect(() => declaredVersion(TOOLS, {})).toThrow('No workspace manifest declares')
    expect(() => declaredVersion(TOOLS, manifests('^0.11.4'))).toThrow(
      'not pinned to an exact version'
    )
    expect(() =>
      declaredVersion(TOOLS, {
        a: { dependencies: { [TOOLS]: '0.11.4' } },
        b: { devDependencies: { [TOOLS]: '0.11.5' } },
      })
    ).toThrow('disagree')
    expect(declaredVersion(TOOLS, manifests('0.11.4'))).toBe('0.11.4')
  })

  test('reads a file from a tar archive and stops at the end marker', () => {
    const archive = tar({ 'package/a.txt': 'a', 'package/package.json': '{"x":1}' })
    expect(readTarEntry(archive, 'package/package.json')).toBe('{"x":1}')
    expect(readTarEntry(archive, 'package/missing')).toBeUndefined()
  })

  test('reports registry and archive errors without accepting an unverifiable receipt', async () => {
    const version = '0.11.4'
    await expect(verifyPublished(TOOLS, version, unavailableRegistry)).rejects.toThrow(
      'metadata returned HTTP 503'
    )
    const bytes = tarball(TOOLS, version)
    const { fetch } = registry([{ name: TOOLS, version, bytes }])
    const fetchWithoutArchive: Fetch = (url) =>
      url.endsWith('.tgz') ? unavailableRegistry(url) : fetch(url)
    await expect(verifyPublished(TOOLS, version, fetchWithoutArchive)).rejects.toThrow('HTTP 503')
    for (const [archive, message] of [
      [new Uint8Array(), 'unexpected tarball size'],
      [Bun.gzipSync(tar({ 'package/package.json': 'not JSON' })), 'unreadable tarball'],
    ] as const) {
      const bad = registry([{ name: TOOLS, version, bytes: archive }])
      await expect(verifyPublished(TOOLS, version, bad.fetch)).rejects.toThrow(message)
    }
    const missingIntegrity = registry([{ name: TOOLS, version, bytes, integrity: '' }])
    await expect(verifyPublished(TOOLS, version, missingIntegrity.fetch)).rejects.toThrow(
      'no sha512 integrity'
    )
  })

  test('rejects a non-object receipt and accepts declarations from the root dependencies', () => {
    for (const text of ['null', '[]', '42']) {
      expect(() => parseReceipt(text)).toThrow('receipt must be an object')
    }
    expect(
      declaredVersion(TOOLS, { bad: null, root: { dependencies: { [TOOLS]: '0.11.4' } } })
    ).toBe('0.11.4')
    expect(tarballUrl('unscoped', '0.1.0')).toBe(`${REGISTRY}/unscoped/-/unscoped-0.1.0.tgz`)
  })

  test('the committed receipt round-trips and declares the workspace version', () => {
    const text = readFileSync(RECEIPT_PATH, 'utf8')
    const receipt = parseReceipt(text)
    expect(formatReceipt(receipt)).toBe(text)
    expect(declaredVersion(TOOLS, readWorkspaceManifests())).toBe(receipt[TOOLS]?.version)
  })

  test('the command checks without writing, writes only verified pins, and leaves a bad one alone', async () => {
    const declared = declaredVersion(TOOLS, readWorkspaceManifests())
    const bytes = tarball(TOOLS, declared)
    const published = registry([{ name: TOOLS, version: declared, bytes }])
    const directory = mkdtempSync(join(tmpdir(), 'adea-release-pins-'))
    const receiptPath = join(directory, 'pins.json')
    const stale = formatReceipt({
      [TOOLS]: { version: '0.0.1', integrity: `sha512-${'A'.repeat(86)}==` },
    })
    const current = formatReceipt({ [TOOLS]: { version: declared, integrity: sri(bytes) } })
    const ports = { receiptPath, fetch: published.fetch }
    const output = [
      spyOn(console, 'log').mockImplementation(() => {}),
      spyOn(console, 'error').mockImplementation(() => {}),
    ]
    try {
      writeFileSync(receiptPath, stale)
      expect(await main(['--check'], ports)).toBe(1)
      expect(readFileSync(receiptPath, 'utf8')).toBe(stale)

      await expect(main([], { receiptPath, fetch: unavailableRegistry })).rejects.toThrow('503')
      expect(readFileSync(receiptPath, 'utf8')).toBe(stale)

      expect(await main([], ports)).toBe(0)
      expect(readFileSync(receiptPath, 'utf8')).toBe(current)
      expect(await main(['--check'], ports)).toBe(0)

      // A mistyped flag must not fall through to the command that writes.
      writeFileSync(receiptPath, stale)
      expect(await main(['--chek'], ports)).toBe(2)
      expect(readFileSync(receiptPath, 'utf8')).toBe(stale)
    } finally {
      for (const spy of output) spy.mockRestore()
      rmSync(directory, { recursive: true, force: true })
    }
  })
})
