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
import { Effect } from 'effect'
import {
  HostOperationFailure,
  hostNative,
  hostSync,
  runHostEffect,
  runHostMain,
  runHostSync,
} from '../tooling/host-effect.ts'
import { scopedHostResponse } from '../tooling/host-http.ts'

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

function readWorkspaceManifestsEffect(): Effect.Effect<
  Record<string, unknown>,
  HostOperationFailure
> {
  return Effect.gen(function* () {
    const entries: [string, unknown][] = []
    for (const directory of MANIFESTS) {
      const parsed = yield* hostSync(
        () => JSON.parse(readFileSync(`${root}${directory}/package.json`, 'utf8')) as unknown
      )
      entries.push([directory, parsed])
    }
    return Object.fromEntries(entries)
  })
}

export function readWorkspaceManifests(): Record<string, unknown> {
  return runHostSync(readWorkspaceManifestsEffect())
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

type SignalFetch = (url: string, signal?: AbortSignal) => Promise<Response>

function verifyPublishedEffect(
  name: string,
  version: string,
  fetchImpl: SignalFetch
): Effect.Effect<Pin, HostOperationFailure | Error> {
  return Effect.gen(function* () {
    const encoded = name.replace('/', '%2f')
    const packument = yield* Effect.scoped(
      Effect.gen(function* () {
        const { response } = yield* scopedHostResponse((signal) =>
          fetchImpl(`${REGISTRY}/${encoded}`, signal)
        )
        if (!response.ok)
          return yield* Effect.fail(
            new Error(`${name}: registry metadata returned HTTP ${response.status}`)
          )
        return (yield* hostNative(() => response.json())) as {
          name?: unknown
          versions?: Record<string, { dist?: { tarball?: unknown; integrity?: unknown } }>
        }
      })
    )
    if (packument.name !== name)
      return yield* Effect.fail(new Error(`The registry does not list ${name}`))
    const dist = packument.versions?.[version]?.dist
    if (!dist)
      return yield* Effect.fail(new Error(`${name}@${version} is not published on ${REGISTRY}`))
    const expectedUrl = tarballUrl(name, version)
    if (dist.tarball !== expectedUrl)
      return yield* Effect.fail(new Error(`${name}@${version} is not served from ${expectedUrl}`))
    const integrity = dist.integrity
    if (typeof integrity !== 'string' || !SHA512_INTEGRITY.test(integrity))
      return yield* Effect.fail(new Error(`${name}@${version} has no sha512 integrity`))

    const bytes = yield* Effect.scoped(
      Effect.gen(function* () {
        const { response } = yield* scopedHostResponse((signal) => fetchImpl(expectedUrl, signal))
        if (!response.ok)
          return yield* Effect.fail(new Error(`${expectedUrl}: HTTP ${response.status}`))
        return new Uint8Array(yield* hostNative(() => response.arrayBuffer()))
      })
    )
    if (bytes.length === 0 || bytes.length > MAX_TARBALL_BYTES)
      return yield* Effect.fail(
        new Error(`${name}@${version}: unexpected tarball size ${bytes.length}`)
      )
    const actual = `sha512-${createHash('sha512').update(bytes).digest('base64')}`
    if (actual !== integrity)
      return yield* Effect.fail(
        new Error(
          `${name}@${version}: downloaded bytes ${actual} do not match the registry ${integrity}`
        )
      )

    const inner = yield* hostSync(() => {
      const text = readTarEntry(Bun.gunzipSync(bytes), 'package/package.json')
      return text === undefined ? undefined : (JSON.parse(text) as unknown)
    }).pipe(
      Effect.mapError((failure) => {
        const error = failure instanceof HostOperationFailure ? failure.original : failure
        return new Error(`${name}@${version}: unreadable tarball (${(error as Error).message})`, {
          cause: error,
        })
      })
    )
    const identity = inner as { name?: unknown; version?: unknown } | undefined
    if (identity?.name !== name || identity.version !== version)
      return yield* Effect.fail(
        new Error(`${name}@${version}: the archive's package.json names another package or version`)
      )
    return { version, integrity }
  })
}

/** Downloads and verifies one exact published version; returns its receipt row. */
export function verifyPublished(name: string, version: string, fetchImpl: Fetch): Promise<Pin> {
  return runHostEffect(verifyPublishedEffect(name, version, (url) => fetchImpl(url)))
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

function syncReceiptEffect(
  current: Receipt,
  manifests: Record<string, unknown>,
  fetchImpl: SignalFetch
): Effect.Effect<Receipt, HostOperationFailure | Error> {
  return Effect.gen(function* () {
    const next: Receipt = {}
    for (const name of Object.keys(current)) {
      const version = yield* hostSync(() => declaredVersion(name, manifests))
      const prior = current[name]
      if (prior?.version === version && typeof prior.integrity === 'string') {
        // Re-verify even an unchanged row, so a hand-edited digest cannot survive a sync.
        const verified = yield* verifyPublishedEffect(name, version, fetchImpl)
        if (verified.integrity !== prior.integrity)
          return yield* Effect.fail(
            new Error(`${name}@${version}: the receipt's integrity does not match the registry`)
          )
        next[name] = verified
        continue
      }
      next[name] = yield* verifyPublishedEffect(name, version, fetchImpl)
    }
    return next
  })
}

/** The receipt for the declared versions, verified against the registry; rows keep their order. */
export function syncReceipt(
  current: Receipt,
  manifests: Record<string, unknown>,
  fetchImpl: Fetch
): Promise<Receipt> {
  return runHostEffect(syncReceiptEffect(current, manifests, (url) => fetchImpl(url)))
}

/** Where the command keeps its receipt and how it reaches the registry; a test hands it its own. */
export interface PinSyncPorts {
  readonly receiptPath: string
  readonly fetch: SignalFetch
}

const defaultPorts: PinSyncPorts = {
  receiptPath: RECEIPT_PATH,
  fetch: (url, signal) => fetch(url, { signal }),
}

function mainEffect(
  argv: readonly string[],
  ports: PinSyncPorts = defaultPorts
): Effect.Effect<number, HostOperationFailure | Error> {
  return Effect.gen(function* () {
    const check = argv.includes('--check')
    const unknown = argv.filter((arg) => arg !== '--check')
    if (unknown.length > 0) {
      console.error('usage: bun scripts/release/sync-release-package-pins.ts [--check]')
      return 2
    }
    const before = yield* hostSync(() => readFileSync(ports.receiptPath, 'utf8'))
    const parsed = yield* hostSync(() => parseReceipt(before))
    const manifests = yield* readWorkspaceManifestsEffect()
    const synced = yield* syncReceiptEffect(parsed, manifests, ports.fetch)
    const next = formatReceipt(synced)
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
    yield* hostSync(() => writeFileSync(ports.receiptPath, next))
    console.log('Updated release-package-pins.json from verified registry bytes.')
    return 0
  })
}

/** Runs one command line; its value is the process exit code. */
export function main(argv: readonly string[], ports?: PinSyncPorts): Promise<number> {
  return runHostEffect(mainEffect(argv, ports))
}

if (import.meta.main) {
  let code = 1
  try {
    await runHostMain(
      mainEffect(process.argv.slice(2)).pipe(
        Effect.map((exit) => {
          code = exit
        })
      )
    )
    process.exitCode ??= code
  } catch (error) {
    console.error((error as Error).message)
    process.exitCode = 1
  }
}
