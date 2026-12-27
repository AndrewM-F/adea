// Declaration closure check: no workspace package outside apps/web may expose Effect in its public
// type surface. Effect is the server runtime (adea#284); a package whose emitted or source
// declarations name `effect` or `@effect/*` would push that runtime into every consumer's types.
import { Effect } from 'effect'
import { existsSync, statSync } from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  type HostOperationFailure,
  hostNative,
  hostSync,
  runHostEffect,
  runHostMain,
} from '../tooling/host-effect.ts'

interface EffectReference {
  readonly file: string
  readonly line: number
  readonly specifier: string
}

const repoRoot = fileURLToPath(new URL('../..', import.meta.url))

/** Workspace packages outside apps/web: the shared packages plus the native app shells. */
const PACKAGE_PARENTS = ['packages']
const PACKAGE_DIRECTORIES = ['apps/desktop', 'apps/mobile']

const SKIP_DIRECTORIES = new Set(['node_modules', '.git', '.turbo', 'coverage'])
const EFFECT_SPECIFIER = /^(?:effect(?:\/.*)?|@effect\/.+)$/
/** Module specifiers: `from`, side-effect `import`, dynamic `import()`, `require()` and `declare module`. */
const MODULE_SPECIFIER =
  /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*|\bdeclare\s+module\s+)(['"])([^'"\n]+)\1/g

const RELATIVE_SPECIFIER =
  /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*)(['"])(\.{1,2}\/[^'"\n]+)\1/g
const SOURCE_EXTENSIONS = /\.(?:d\.ts|[cm]?[jt]sx?)$/
const TYPE_EXTENSIONS = ['', '.ts', '.tsx', '.d.ts', '.mts', '/index.ts', '/index.d.ts']

function listDirectories(directory: string): Effect.Effect<string[], HostOperationFailure> {
  return Effect.gen(function* () {
    if (!(yield* hostSync(() => existsSync(directory)))) return []
    const entries = yield* hostNative(() => readdir(directory, { withFileTypes: true }))
    return entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => join(directory, entry.name))
  })
}

/** Every package directory the boundary covers, relative to the root. */
function workspacePackageDirectories(root: string): Effect.Effect<string[], HostOperationFailure> {
  return Effect.gen(function* () {
    const found: string[] = []
    for (const parent of PACKAGE_PARENTS) {
      for (const directory of yield* listDirectories(join(root, parent))) {
        if (yield* hostSync(() => existsSync(join(directory, 'package.json'))))
          found.push(directory)
      }
    }
    for (const directory of PACKAGE_DIRECTORIES) {
      const path = join(root, directory)
      if (yield* hostSync(() => existsSync(join(path, 'package.json')))) found.push(path)
    }
    // oxlint-disable-next-line unicorn/no-array-sort -- ES2022 library target
    return found.sort()
  })
}

function declarationFiles(directory: string): Effect.Effect<string[], HostOperationFailure> {
  return Effect.gen(function* () {
    const entries = yield* hostNative(() => readdir(directory, { withFileTypes: true }))
    const relevant = entries.filter((entry) =>
      entry.isDirectory() ? !SKIP_DIRECTORIES.has(entry.name) : entry.name.endsWith('.d.ts')
    )
    const files = yield* Effect.all(
      relevant.map((entry) => {
        const path = join(directory, entry.name)
        return entry.isDirectory() ? declarationFiles(path) : Effect.succeed([path])
      }),
      { concurrency: 'unbounded' }
    )
    return files.flat()
  })
}

/** Source files that the package's public entry points name, in any export condition. */
function entryPaths(manifest: Record<string, unknown>): string[] {
  const paths: string[] = []
  const visit = (value: unknown): void => {
    if (typeof value === 'string') {
      if (SOURCE_EXTENSIONS.test(value)) paths.push(value)
    } else if (Array.isArray(value)) {
      value.forEach(visit)
    } else if (value && typeof value === 'object') {
      Object.values(value).forEach(visit)
    }
  }
  visit(manifest.exports)
  for (const key of ['types', 'typings', 'main', 'module']) visit(manifest[key])
  return paths
}

/** Probe the normalized path in the same extension order as the declaration walk. */
function resolveRelative(base: string): string | undefined {
  for (const suffix of TYPE_EXTENSIONS) {
    const candidate = base + suffix
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate
  }
  return undefined
}

/** Retain just the diagnostics until the package can be reported in path order. */
function effectReferences(text: string, file: string, root: string): EffectReference[] {
  const references: EffectReference[] = []
  let line = 1
  let offset = 0
  for (const match of text.matchAll(MODULE_SPECIFIER)) {
    const specifier = match[2]!
    if (!EFFECT_SPECIFIER.test(specifier)) continue
    while (offset < match.index) {
      if (text[offset] === '\n') line++
      offset++
    }
    references.push({ file: relative(root, file), line, specifier })
  }
  return references
}

/**
 * Check all declarations plus the sources reachable from public entries via relative imports.
 * Each package has its own traversal, so bare imports do not expand this package's surface.
 */
function packageReferences(
  packageDirectory: string,
  root: string
): Effect.Effect<EffectReference[], HostOperationFailure> {
  return Effect.gen(function* () {
    const manifest = JSON.parse(
      yield* hostNative(() => readFile(join(packageDirectory, 'package.json'), 'utf8'))
    ) as Record<string, unknown>
    const seen = new Set<string>()
    const violations = new Map<string, EffectReference[]>()
    const resolvedBases = new Set<string>()
    const candidates = new Set([
      ...entryPaths(manifest).map((path) => resolve(packageDirectory, path)),
      ...(yield* declarationFiles(packageDirectory)),
    ])
    const queue = yield* hostSync(() => [...candidates].filter((path) => existsSync(path)))
    while (queue.length > 0) {
      const file = queue.pop()!
      if (seen.has(file) || !SOURCE_EXTENSIONS.test(file)) continue
      seen.add(file)
      const text = yield* hostNative(() => readFile(file, 'utf8'))
      const references = effectReferences(text, file, root)
      if (references.length) violations.set(file, references)
      const directory = dirname(file)
      for (const match of text.matchAll(RELATIVE_SPECIFIER)) {
        // Map ./x.js and ./x to the same base and probe it once per package, including misses.
        const base = resolve(directory, match[2]!.replace(/\.[cm]?jsx?$/, ''))
        if (resolvedBases.has(base)) continue
        resolvedBases.add(base)
        const target = yield* hostSync(() => resolveRelative(base))
        if (target && !target.includes('/node_modules/')) queue.push(target)
      }
    }
    // oxlint-disable-next-line unicorn/no-array-sort -- ES2022 library target
    return [...violations.keys()].sort().flatMap((file) => violations.get(file)!)
  })
}

/** Every Effect reference in the declaration surface of the workspace packages under `root`. */
export const findEffectClosureViolationsEffect = (root: string) =>
  Effect.gen(function* () {
    const violations: EffectReference[] = []
    for (const directory of yield* workspacePackageDirectories(root)) {
      for (const reference of yield* packageReferences(directory, root)) violations.push(reference)
    }
    return violations
  })

/** Every Effect reference in the declaration surface of the workspace packages under `root`. */
export function findEffectClosureViolations(root: string): Promise<EffectReference[]> {
  return runHostEffect(findEffectClosureViolationsEffect(root))
}

/** The command: prints every violation and fails, or reports the clean boundary. */
export const mainEffect = (root: string = repoRoot) =>
  Effect.gen(function* () {
    const violations = yield* findEffectClosureViolationsEffect(root)
    yield* Effect.sync(() => {
      for (const violation of violations) {
        console.error(
          `${violation.file}:${violation.line}: declaration reaches ${violation.specifier}`
        )
      }
      if (violations.length > 0) {
        console.error(
          `check:effect-closure: ${violations.length} Effect reference(s) in workspace declarations outside apps/web`
        )
        process.exit(1)
      }
      console.log(
        'check:effect-closure: no Effect reference in workspace declarations outside apps/web'
      )
    })
  })

if (import.meta.main) await runHostMain(mainEffect())
