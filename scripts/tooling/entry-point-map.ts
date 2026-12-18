// Entry-point map of the Adea workspace (adea#287 C1, A5).
//
// Every workspace package (apps/* and packages/*) and each of its `exports` keys gets one class:
// client, server, native or tooling. The classes come from .adea/backend-checks.json (targets,
// protected packages and server packages) and from the export key: a protected package's server
// entries (`./server`, `./start`, ...) are server, not client. `buildEntryPointMap` derives the map;
// `.adea/entry-points.json` is the committed copy, and scripts/tooling/entry-point-map.test.ts fails when the
// two disagree or a workspace package has no disposition.
import { Effect } from 'effect'
import { readFileSync, readdirSync, existsSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { hostSync, runHostMain, runHostSync } from './host-effect.ts'

export const CLASSES: readonly string[] = ['client', 'server', 'native', 'tooling']

/** The four classes an entry point can have. */
export type EntryClass = 'client' | 'server' | 'native' | 'tooling'

/** What an export key is filed as: one of the four classes, or `unmapped` for a package with no disposition. */
export type EntryClassification = EntryClass | 'unmapped'

/** One row of a backend-checks list: a workspace root and the id it is filed under. */
export interface DispositionEntry {
  readonly root: string
  readonly id: string
}

/** The three .adea/backend-checks.json lists this map reads a disposition from. */
export interface BackendChecks {
  readonly targets?: readonly DispositionEntry[]
  readonly protected?: readonly DispositionEntry[]
  readonly server?: readonly DispositionEntry[]
}

/** Which backend-checks list named a root. */
export type DispositionSource = 'targets' | 'protected' | 'server'

/** The list a workspace root appears in, and its id there. */
export interface Disposition {
  readonly source: DispositionSource
  readonly id: string
}

/** One workspace package in the map: its manifest name, disposition and classified exports. */
export interface PackageEntry {
  readonly name: string | undefined
  readonly disposition: string
  readonly entries: Record<string, EntryClassification>
}

/** The whole map as `.adea/entry-points.json` holds it. */
export interface EntryPointMap {
  readonly version: number
  readonly packages: Record<string, PackageEntry>
}

/** The parts of a workspace `package.json` the map reads. */
interface WorkspaceManifest {
  readonly name?: string
  readonly exports?: string | Record<string, unknown> | null
}

const SERVER_EXPORT =
  /^\.\/(?:server|start|desktop-server|desktop-http-server|config|security|better-auth-server)$/
const NATIVE_ROOTS = new Set(['apps/desktop', 'apps/mobile'])
const TOOLING_ROOTS = new Set(['packages/config'])

export const workspaceRootsEffect = (root: string) =>
  Effect.gen(function* () {
    const roots: string[] = []
    for (const group of ['apps', 'packages']) {
      const base = join(root, group)
      if (!(yield* hostSync(() => existsSync(base)))) continue
      const names = yield* hostSync(() => readdirSync(base))
      // oxlint-disable-next-line unicorn/no-array-sort -- ES2022 library target; `names` is a fresh copy
      for (const name of names.sort()) {
        if (yield* hostSync(() => existsSync(join(base, name, 'package.json'))))
          roots.push(`${group}/${name}`)
      }
    }
    return roots
  })

export function workspaceRoots(root: string): string[] {
  return runHostSync(workspaceRootsEffect(root))
}

/** Each root's disposition from backend-checks: the target, protected or server list it appears in. */
export function dispositionsOf(root: string, checks: BackendChecks): Disposition | null {
  const find = (list?: readonly DispositionEntry[]): DispositionEntry | undefined =>
    (list ?? []).find((entry) => entry.root === root)
  const target = find(checks.targets)
  if (target) return { source: 'targets', id: target.id }
  const protectedEntry = find(checks.protected)
  if (protectedEntry) return { source: 'protected', id: protectedEntry.id }
  const server = find(checks.server)
  if (server) return { source: 'server', id: server.id }
  return null
}

function classify(root: string, source: DispositionSource, exportKey: string): EntryClass {
  if (source === 'targets') return 'server'
  if (source === 'server') return 'server'
  if (NATIVE_ROOTS.has(root)) return 'native'
  if (TOOLING_ROOTS.has(root)) return 'tooling'
  return SERVER_EXPORT.test(exportKey) ? 'server' : 'client'
}

/** The entry-point map for `root` (the repository root): packages, their dispositions and entries. */
export const buildEntryPointMapEffect = (root: string) =>
  Effect.gen(function* () {
    // Both files are this map's entire input, so they are read as the shapes declared above.
    const checks = yield* hostSync(
      () =>
        JSON.parse(readFileSync(join(root, '.adea/backend-checks.json'), 'utf8')) as BackendChecks
    )
    const packages: Record<string, PackageEntry> = {}
    for (const dir of yield* workspaceRootsEffect(root)) {
      const manifest = yield* hostSync(
        () => JSON.parse(readFileSync(join(root, dir, 'package.json'), 'utf8')) as WorkspaceManifest
      )
      const disposition = dispositionsOf(dir, checks)
      const exportKeys = manifest.exports
        ? typeof manifest.exports === 'string'
          ? ['.']
          : Object.keys(manifest.exports)
        : []
      const entries: Record<string, EntryClassification> = {}
      for (const key of exportKeys) {
        entries[key] = disposition ? classify(dir, disposition.source, key) : 'unmapped'
      }
      packages[dir] = {
        name: manifest.name,
        disposition: disposition ? `${disposition.source}:${disposition.id}` : 'unmapped',
        entries,
      }
    }
    return { version: 1, packages } satisfies EntryPointMap
  })

/** The entry-point map for `root` (the repository root): packages, their dispositions and entries. */
export function buildEntryPointMap(root: string): EntryPointMap {
  return runHostSync(buildEntryPointMapEffect(root))
}

/** Writes the committed copy, `.adea/entry-points.json`, from the repository at `root`. */
export const writeEntryPointMapEffect = (root: string) =>
  Effect.gen(function* () {
    const map = yield* buildEntryPointMapEffect(root)
    const target = join(root, '.adea/entry-points.json')
    yield* hostSync(() => writeFileSync(target, JSON.stringify(map, null, 2) + '\n'))
    console.log(`wrote ${relative(root, target)}`)
  })

if (import.meta.main)
  await runHostMain(
    writeEntryPointMapEffect(join(dirname(fileURLToPath(import.meta.url)), '../..'))
  )
