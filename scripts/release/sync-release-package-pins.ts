#!/usr/bin/env bun
// Regenerates scripts/release/release-package-pins.json, the independent receipt for the published App
// Framework and Release Tools packages, after a dependency upgrade moved their declared version:
//
//   bun scripts/release/sync-release-package-pins.ts           write the receipt
//   bun scripts/release/sync-release-package-pins.ts --check   change nothing; exit 1 when it is stale
//
// The receipt is never copied from bun.lock. For each package it takes the one exact version the
// workspace manifests declare, downloads that version's canonical tarball from registry.npmjs.org,
// hashes the downloaded bytes, requires them to match the registry's published sha512, and reads
// the package.json inside the archive to confirm its name and version. Only then is the row
// written. scripts/release/package-pin-matrix.test.ts then checks the lock against this receipt, so a lock
// that names other bytes still fails. Developers, agents and dependency bots run the same command.
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

export const REGISTRY = 'https://registry.npmjs.org'
const root = fileURLToPath(new URL('../..', import.meta.url))
export const RECEIPT_PATH = `${root}scripts/release/release-package-pins.json`
const MANIFESTS = [
  '.',
  'apps/web',
  'apps/desktop',
  'packages/api-client',
  'packages/ui',
  'packages/workspace-ui',
] as const
const DEPENDENCY_FIELDS = [
  'dependencies',
  'devDependencies',
  'peerDependencies',
  'optionalDependencies',
] as const
const EXACT_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/
const SHA512_INTEGRITY = /^sha512-[A-Za-z0-9+/]{86}==$/
const MAX_TARBALL_BYTES = 64 * 1024 * 1024

export type Pin = { version: string; integrity: string }
export type Receipt = Record<string, Pin>
export type Fetch = (url: string) => Promise<Response>

/** The single exact version the workspace manifests declare for a package. */
export function declaredVersion(name: string, manifests: Record<string, unknown>): string {
  const specs = new Set<string>()
  for (const manifest of Object.values(manifests)) {
    if (manifest === null || typeof manifest !== 'object') continue
    for (const field of DEPENDENCY_FIELDS) {
      const deps = (manifest as Record<string, unknown>)[field]
      if (deps === null || typeof deps !== 'object') continue
      const spec = (deps as Record<string, unknown>)[name]
      if (spec !== undefined) specs.add(String(spec))
    }
  }
  if (specs.size === 0) throw new Error(`No workspace manifest declares ${name}`)
  if (specs.size > 1)
    throw new Error(`Workspace manifests disagree on ${name}: ${[...specs].join(', ')}`)
  const [spec] = specs
  if (!EXACT_VERSION.test(spec!))
    throw new Error(`${name} is not pinned to an exact version: ${spec}`)
  return spec!
}

export function readWorkspaceManifests(): Record<string, unknown> {
  return Object.fromEntries(
    MANIFESTS.map((directory) => [
      directory,
      JSON.parse(readFileSync(`${root}${directory}/package.json`, 'utf8')) as unknown,
    ])
  )
}

/** The canonical registry tarball URL for an exact version of a (scoped) package. */
export function tarballUrl(name: string, version: string): string {
  const base = name.startsWith('@') ? name.slice(name.indexOf('/') + 1) : name
  return `${REGISTRY}/${name}/-/${base}-${version}.tgz`
}

/** The text of one file in a (decompressed) tar archive, or undefined. */
export function readTarEntry(tar: Uint8Array, wanted: string): string | undefined {
  const decoder = new TextDecoder()
  const field = (block: Uint8Array, start: number, length: number) =>
    decoder.decode(block.subarray(start, start + length)).replace(/\0.*$/s, '')
  let offset = 0
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512)
    if (header.every((byte) => byte === 0)) return undefined
    const name = field(header, 0, 100)
    const prefix = field(header, 345, 155)
    const size = Number.parseInt(field(header, 124, 12).trim() || '0', 8)
    const type = field(header, 156, 1)
    if (!Number.isFinite(size) || size < 0) throw new Error('Corrupt tar header')
    const path = prefix ? `${prefix}/${name}` : name
    const body = offset + 512
    if (body + size > tar.length) throw new Error('Truncated tar archive')
    if ((type === '' || type === '0') && path === wanted)
      return decoder.decode(tar.subarray(body, body + size))
    offset = body + Math.ceil(size / 512) * 512
  }
  return undefined
}

/** Downloads and verifies one exact published version; returns its receipt row. */
export async function verifyPublished(
  name: string,
  version: string,
  fetchImpl: Fetch
): Promise<Pin> {
  const encoded = name.replace('/', '%2f')
  const packumentResponse = await fetchImpl(`${REGISTRY}/${encoded}`)
  if (!packumentResponse.ok)
    throw new Error(`${name}: registry metadata returned HTTP ${packumentResponse.status}`)
  const packument = (await packumentResponse.json()) as {
    name?: unknown
    versions?: Record<string, { dist?: { tarball?: unknown; integrity?: unknown } }>
  }
  if (packument.name !== name) throw new Error(`The registry does not list ${name}`)
  const dist = packument.versions?.[version]?.dist
  if (!dist) throw new Error(`${name}@${version} is not published on ${REGISTRY}`)
  const expectedUrl = tarballUrl(name, version)
  if (dist.tarball !== expectedUrl)
    throw new Error(`${name}@${version} is not served from ${expectedUrl}`)
  const integrity = dist.integrity
  if (typeof integrity !== 'string' || !SHA512_INTEGRITY.test(integrity))
    throw new Error(`${name}@${version} has no sha512 integrity`)

  const tarballResponse = await fetchImpl(expectedUrl)
  if (!tarballResponse.ok) throw new Error(`${expectedUrl}: HTTP ${tarballResponse.status}`)
  const bytes = new Uint8Array(await tarballResponse.arrayBuffer())
  if (bytes.length === 0 || bytes.length > MAX_TARBALL_BYTES)
    throw new Error(`${name}@${version}: unexpected tarball size ${bytes.length}`)
  const actual = `sha512-${createHash('sha512').update(bytes).digest('base64')}`
  if (actual !== integrity)
    throw new Error(
      `${name}@${version}: downloaded bytes ${actual} do not match the registry ${integrity}`
    )

  let inner: unknown
  try {
    const text = readTarEntry(Bun.gunzipSync(bytes), 'package/package.json')
    inner = text === undefined ? undefined : JSON.parse(text)
  } catch (error) {
    throw new Error(`${name}@${version}: unreadable tarball (${(error as Error).message})`, {
      cause: error,
    })
  }
  const identity = inner as { name?: unknown; version?: unknown } | undefined
  if (identity?.name !== name || identity.version !== version)
    throw new Error(
      `${name}@${version}: the archive's package.json names another package or version`
    )
  return { version, integrity }
}

export function parseReceipt(text: string): Receipt {
  const value: unknown = JSON.parse(text)
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Release package receipt must be an object')
  return value as Receipt
}

export function formatReceipt(receipt: Receipt): string {
  return `${JSON.stringify(receipt, null, 2)}\n`
}

/** The receipt for the declared versions, verified against the registry; rows keep their order. */
export async function syncReceipt(
  current: Receipt,
  manifests: Record<string, unknown>,
  fetchImpl: Fetch
): Promise<Receipt> {
  const next: Receipt = {}
  for (const name of Object.keys(current)) {
    const version = declaredVersion(name, manifests)
    const prior = current[name]
    if (prior?.version === version && typeof prior.integrity === 'string') {
      // Re-verify even an unchanged row, so a hand-edited digest cannot survive a sync.
      const verified = await verifyPublished(name, version, fetchImpl)
      if (verified.integrity !== prior.integrity)
        throw new Error(`${name}@${version}: the receipt's integrity does not match the registry`)
      next[name] = verified
      continue
    }
    next[name] = await verifyPublished(name, version, fetchImpl)
  }
  return next
}

async function main(argv: string[]): Promise<number> {
  const check = argv.includes('--check')
  const unknown = argv.filter((arg) => arg !== '--check')
  if (unknown.length > 0) {
    console.error('usage: bun scripts/release/sync-release-package-pins.ts [--check]')
    return 2
  }
  const before = readFileSync(RECEIPT_PATH, 'utf8')
  const next = formatReceipt(
    await syncReceipt(parseReceipt(before), readWorkspaceManifests(), (url) => fetch(url))
  )
  if (next === before) {
    console.log('release-package-pins.json matches the declared, published versions.')
    return 0
  }
  if (check) {
    console.error(
      'release-package-pins.json is stale. Run: bun scripts/release/sync-release-package-pins.ts'
    )
    console.error(next)
    return 1
  }
  writeFileSync(RECEIPT_PATH, next)
  console.log('Updated release-package-pins.json from verified registry bytes.')
  return 0
}

if (import.meta.main) {
  try {
    process.exitCode = await main(process.argv.slice(2))
  } catch (error) {
    console.error((error as Error).message)
    process.exitCode = 1
  }
}
