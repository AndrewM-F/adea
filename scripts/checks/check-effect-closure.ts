// Declaration closure check: no workspace package outside apps/web may expose Effect in its public
// type surface. Effect is the server runtime (adea#284); a package whose emitted or source
// declarations name `effect` or `@effect/*` would push that runtime into every consumer's types.
import { existsSync, statSync } from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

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

async function listDirectories(directory: string): Promise<string[]> {
  if (!existsSync(directory)) return []
  const entries = await readdir(directory, { withFileTypes: true })
  return entries.filter((entry) => entry.isDirectory()).map((entry) => join(directory, entry.name))
}

/** Every package directory the boundary covers, relative to the root. */
async function workspacePackageDirectories(root: string): Promise<string[]> {
  const found: string[] = []
  for (const parent of PACKAGE_PARENTS) {
    for (const directory of await listDirectories(join(root, parent))) {
      if (existsSync(join(directory, 'package.json'))) found.push(directory)
    }
  }
  for (const directory of PACKAGE_DIRECTORIES) {
    const path = join(root, directory)
    if (existsSync(join(path, 'package.json'))) found.push(path)
  }
  return found.toSorted()
}

async function declarationFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true })
  const files = await Promise.all(
    entries.map(async (entry) => {
      const path = join(directory, entry.name)
      if (entry.isDirectory()) {
        return SKIP_DIRECTORIES.has(entry.name) ? [] : declarationFiles(path)
      }
      return entry.name.endsWith('.d.ts') ? [path] : []
    })
  )
  return files.flat()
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

/** Resolves a relative specifier to a source file, mapping `./x.js` onto `./x.ts` as TypeScript does. */
function resolveRelative(from: string, specifier: string): string | undefined {
  const base = resolve(dirname(from), specifier.replace(/\.[cm]?jsx?$/, ''))
  return TYPE_EXTENSIONS.map((suffix) => base + suffix).find(
    (candidate) => existsSync(candidate) && statSync(candidate).isFile()
  )
}

/** Scans one file for Effect module specifiers and reports each with its line. */
async function effectReferences(file: string, root: string): Promise<EffectReference[]> {
  const text = await readFile(file, 'utf8')
  const references: EffectReference[] = []
  for (const match of text.matchAll(MODULE_SPECIFIER)) {
    const specifier = match[2]!
    if (!EFFECT_SPECIFIER.test(specifier)) continue
    const line = text.slice(0, match.index).split('\n').length
    references.push({ file: relative(root, file), line, specifier })
  }
  return references
}

/**
 * The files a package's declarations are built from: every declaration file in the package, plus the
 * source reached from its public entries through relative imports. Bare imports of other packages are
 * not followed; each package is scanned on its own, so an Effect reference there is found in its own closure.
 */
async function packageSurfaceFiles(packageDirectory: string): Promise<string[]> {
  const manifest = JSON.parse(
    await readFile(join(packageDirectory, 'package.json'), 'utf8')
  ) as Record<string, unknown>
  const seen = new Set<string>()
  const queue = [
    ...entryPaths(manifest).map((path) => resolve(packageDirectory, path)),
    ...(await declarationFiles(packageDirectory)),
  ].filter((path) => existsSync(path))
  while (queue.length > 0) {
    const file = queue.pop()!
    if (seen.has(file) || !SOURCE_EXTENSIONS.test(file)) continue
    seen.add(file)
    const text = await readFile(file, 'utf8')
    for (const match of text.matchAll(RELATIVE_SPECIFIER)) {
      const target = resolveRelative(file, match[2]!)
      if (target && !target.includes('/node_modules/')) queue.push(target)
    }
  }
  return [...seen].toSorted()
}

/** Every Effect reference in the declaration surface of the workspace packages under `root`. */
export async function findEffectClosureViolations(root: string): Promise<EffectReference[]> {
  const violations: EffectReference[] = []
  for (const directory of await workspacePackageDirectories(root)) {
    for (const file of await packageSurfaceFiles(directory)) {
      violations.push(...(await effectReferences(file, root)))
    }
  }
  return violations
}

if (import.meta.main) {
  const violations = await findEffectClosureViolations(repoRoot)
  for (const violation of violations) {
    console.error(`${violation.file}:${violation.line}: declaration reaches ${violation.specifier}`)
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
}
