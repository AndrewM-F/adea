import { Effect } from 'effect'
import { readdir, readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'

import { hostNative, hostSync, runHostEffect, runHostMain } from '../tooling/host-effect.ts'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
// The desktop client is the build that carries the workspace: the octy.ink build (apps/web/dist)
// has no Dev View at all (src/start/workspace-mount-lazy.ts). A directory argument overrides it.
const assets = path.join(root, 'apps/web/dist-desktop/client/assets')

// The entry's pane landmark (aria-label in dev-workspace-entry.tsx). The empty
// state copy lives in DevEmptyView, so it is not a marker for the entry itself.
const DEV_ENTRY_MARKERS = ['Developer workspace panes']
// The layout renderer's own landmark label: minified output drops comments,
// so the marker must be a runtime string (the same one the client budget gate
// keys on).
const DEV_LAYOUT_MARKER = 'Developer center panes'
// The entry/layout pair remains a small, separately lazy shell. The route-aware
// client gate measures transitive view dependencies and the heavier panes.
const DEV_CHUNK_BUDGET_BYTES = 112 * 1024
// Grown 2026-12-16 to the measured 36,641 gzip bytes (+1,825, plain desktop vite build) with session
// sleep (adea#394), review notes (adea#395) and project actions and task folders (adea#396,
// adea#401) merged onto main 145b594: opening a sleeping session wakes its agent from the entry,
// whose notice loads lazily, and the entry now also keeps the review's session list, the Project
// actions shortcut and main's paired sandbox restart, file save and Git index wiring.
// Grown 2026-12-18 to the measured 37,198 (`bun apps/desktop/scripts/client.ts`): main c13c34f
// already measures 37,180 (28,119 entry + 9,061 layout); the Dev device-check fixes add 18 (the
// session-groups memo order and the sleep busy state in the sidebar the entry loads).
// Grown 2026-12-18 to the measured 37,308 (`bun run test:bundle:dev-view`): main 725ee892 already
// measures 37,281 (28,218 entry + 9,063 layout) after the switch, fork and compare handoff fixes;
// the wake and idle-sleep fixes add 27 (the entry reloads its sessions when idle sleep slept some).
const DEV_CHUNK_GZIP_BUDGET_BYTES = 34 * 1024 + 2492

/** One emitted client chunk: its name, its text, and both of its measured sizes. */
export interface DevViewChunk {
  file: string
  source: string
  bytes: number
  gzipBytes: number
}

function dynamicImports(source: string): string[] {
  const imports: string[] = []
  const pattern = /\bimport\s*\(\s*(?:'([^']+)'|"([^"]+)"|`([^`]+)`)\s*\)/g
  // The pattern matches exactly one of the three quoted alternatives, so the specifier is present.
  for (const match of source.matchAll(pattern)) imports.push((match[1] ?? match[2] ?? match[3])!)
  return imports
}

function staticImports(source: string): string[] {
  const imports = new Set<string>()
  for (const match of source.matchAll(/\bfrom\s*["']([^"']+)["']/g)) imports.add(match[1])
  for (const match of source.matchAll(/\bimport\s*["']([^"']+)["']/g)) imports.add(match[1])
  return [...imports]
}

function resolveRelativeChunk(importer: string, specifier: string): string | undefined {
  if (!specifier.startsWith('.')) return undefined
  const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(importer), specifier))
  return resolved === '..' || resolved.startsWith('../') ? undefined : resolved
}

function findUniqueChunk(
  chunks: readonly DevViewChunk[],
  predicate: (chunk: DevViewChunk) => boolean,
  label: string
): DevViewChunk {
  const matches = chunks.filter(predicate)
  if (matches.length !== 1) throw new Error(`Expected one ${label} chunk, found ${matches.length}`)
  return matches[0]
}

function assertCombinedBudget(entry: DevViewChunk, layout: DevViewChunk): void {
  for (const [chunk, label] of [
    [entry, 'Dev View entry'],
    [layout, 'Dev View layout renderer'],
  ] as const) {
    if (!Number.isSafeInteger(chunk.bytes) || chunk.bytes < 0) {
      throw new Error(`Invalid size for ${label} chunk ${chunk.file}: ${chunk.bytes}`)
    }
    if (!Number.isSafeInteger(chunk.gzipBytes) || chunk.gzipBytes < 0) {
      throw new Error(`Invalid gzip size for ${label} chunk ${chunk.file}: ${chunk.gzipBytes}`)
    }
  }
  const totalBytes = entry.bytes + layout.bytes
  if (!Number.isSafeInteger(totalBytes)) throw new Error('Invalid combined Dev View chunk size')
  if (totalBytes > DEV_CHUNK_BUDGET_BYTES) {
    throw new Error(
      `Dev View entry ${entry.file} (${entry.bytes} bytes) plus layout renderer ${layout.file} (${layout.bytes} bytes) totals ${totalBytes} bytes; budget is ${DEV_CHUNK_BUDGET_BYTES} bytes`
    )
  }
  const totalGzipBytes = entry.gzipBytes + layout.gzipBytes
  if (!Number.isSafeInteger(totalGzipBytes))
    throw new Error('Invalid combined Dev View gzip chunk size')
  if (totalGzipBytes > DEV_CHUNK_GZIP_BUDGET_BYTES) {
    throw new Error(
      `Dev View entry ${entry.file} (${entry.gzipBytes} gzip bytes) plus layout renderer ${layout.file} (${layout.gzipBytes} gzip bytes) totals ${totalGzipBytes} gzip bytes; budget is ${DEV_CHUNK_GZIP_BUDGET_BYTES} bytes`
    )
  }
}

function assertNotEagerlyImported(
  chunks: readonly DevViewChunk[],
  entry: DevViewChunk,
  layout: DevViewChunk
): void {
  const chunksByFile = new Map(chunks.map((chunk) => [chunk.file, chunk]))
  const initial = chunks.filter(({ file }) =>
    /(?:workspace-mount|workspace-navigation-entry|client)-/.test(file)
  )
  const forbidden = new Map([
    [entry.file, 'Dev View entry'],
    [layout.file, 'Dev View layout renderer'],
  ])
  const pending = initial.map((chunk) => chunk.file)
  const visited = new Set<string>()

  while (pending.length > 0) {
    const file = pending.pop()!
    if (visited.has(file)) continue
    visited.add(file)

    const eagerKind = forbidden.get(file)
    if (eagerKind) throw new Error(`${file} eagerly imports ${eagerKind}`)

    const chunk = chunksByFile.get(file)
    if (!chunk) continue
    for (const specifier of staticImports(chunk.source)) {
      const resolved = resolveRelativeChunk(file, specifier)
      if (resolved && chunksByFile.has(resolved)) pending.push(resolved)
    }

    for (const marker of DEV_ENTRY_MARKERS) {
      if (chunk.source.includes(marker)) {
        throw new Error(`${file} eagerly contains Dev View implementation (${marker})`)
      }
    }
    if (chunk.source.includes(DEV_LAYOUT_MARKER)) {
      throw new Error(`${file} eagerly contains Dev View layout renderer`)
    }
    // The browser pane by its toolbar's landmark label: the bare type name `BrowserLane` is also
    // a Dev Runtime reply decoder's name, which the workspace mount loads on purpose.
    for (const forbiddenModule of ['@xterm/xterm', '@codemirror/', 'Browser navigation']) {
      if (chunk.source.includes(forbiddenModule))
        throw new Error(`${file} eagerly contains ${forbiddenModule}`)
    }
  }
}

/** The measured entry and layout renderer pair. */
export interface DevViewMeasurement {
  entry: DevViewChunk
  layout: DevViewChunk
}

/**
 * Inspect emitted Dev chunks by semantic markers rather than hashed filenames.
 * Both markers must remain unique, the Dev entry must own the renderer's
 * dynamic import, and their combined output must meet the raw and gzip limits.
 */
export function inspectDevViewChunks(chunks: readonly DevViewChunk[]): DevViewMeasurement {
  const entry = findUniqueChunk(
    chunks,
    ({ source }) => DEV_ENTRY_MARKERS.every((marker) => source.includes(marker)),
    'Dev View entry'
  )
  const layout = findUniqueChunk(
    chunks,
    ({ source }) => source.includes(DEV_LAYOUT_MARKER),
    'Dev View layout renderer'
  )

  if (entry.file === layout.file) {
    throw new Error('Dev View entry and layout renderer must remain separate lazy chunks')
  }
  const importsLayout = dynamicImports(entry.source).some(
    (specifier) => resolveRelativeChunk(entry.file, specifier) === layout.file
  )
  if (!importsLayout) {
    throw new Error(
      `Dev View entry chunk ${entry.file} does not dynamically import layout renderer ${layout.file}`
    )
  }

  assertCombinedBudget(entry, layout)
  assertNotEagerlyImported(chunks, entry, layout)
  return { entry, layout }
}

export const inspectDevViewAssetsEffect = (directory = assets) =>
  Effect.gen(function* () {
    const files = yield* hostNative(() => readdir(directory))
    const scripts = files.filter((file) => file.endsWith('.js'))
    const contents = yield* Effect.all(
      scripts.map((file) =>
        Effect.gen(function* () {
          const source = yield* hostNative(() => readFile(path.join(directory, file), 'utf8'))
          return {
            file,
            source,
            bytes: (yield* hostNative(() => stat(path.join(directory, file)))).size,
            gzipBytes: gzipSync(source).byteLength,
          }
        })
      ),
      { concurrency: 'unbounded' }
    )
    const { entry, layout } = yield* hostSync(() => inspectDevViewChunks(contents))
    const totalBytes = entry.bytes + layout.bytes
    console.log(
      `Dev View entry: ${entry.file} (${entry.bytes} bytes, ${entry.gzipBytes} gzip); layout renderer: ${layout.file} (${layout.bytes} bytes, ${layout.gzipBytes} gzip); combined: ${totalBytes} bytes, ${entry.gzipBytes + layout.gzipBytes} gzip`
    )
    return { entry, layout }
  })

export function inspectDevViewAssets(directory = assets): Promise<DevViewMeasurement> {
  return runHostEffect(inspectDevViewAssetsEffect(directory))
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await runHostMain(
    inspectDevViewAssetsEffect(process.argv[2] ? path.resolve(process.argv[2]) : undefined).pipe(
      Effect.asVoid
    )
  )
}
