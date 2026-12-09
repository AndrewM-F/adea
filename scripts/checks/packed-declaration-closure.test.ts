import { expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

// Published declarations must not pull Effect into a consumer's compiler, even when the runtime
// bundle is clean (adea#287 D1, D2). A type-only re-export of an Effect-backed schema still makes
// the compiler load `effect`, so this scans every `.d.ts` reachable from a packed producer artifact
// and walks the bare imports those declarations name. The artifacts are the versions the web app
// pins and installs (apps/web/package.json), not workspace aliases.
const root = fileURLToPath(new URL('../..', import.meta.url))
const webModules = join(root, 'apps/web/node_modules')
const PRODUCERS = ['@adea-ai/contracts', '@adea-ai/sdk'] as const
const EFFECT_SPECIFIER = /^(?:effect|@effect\/.+|effect\/.+)$/
const DECLARATION_IMPORT =
  /(?:\bfrom\s+|\bimport\s*\(\s*|\bimport\s+|\bimport\s+type\s+|\bexport\s+(?:type\s+)?\*\s+(?:as\s+\w+\s+)?from\s+|\breference\s+types\s*=\s*)['"]([^'"]+)['"]/g

function declarationFiles(directory: string): string[] {
  return readdirSync(directory).flatMap((name) => {
    const path = join(directory, name)
    if (statSync(path).isDirectory()) return declarationFiles(path)
    return name.endsWith('.d.ts') ? [path] : []
  })
}

function packageRoot(name: string, from: string): string | null {
  let directory = from
  for (;;) {
    const candidate = join(directory, 'node_modules', name)
    if (existsSync(join(candidate, 'package.json'))) return realpathSync(candidate)
    const parent = dirname(directory)
    if (parent === directory) return null
    directory = parent
  }
}

function packageNameOf(specifier: string): string {
  const parts = specifier.split('/')
  return specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]!
}

/** Bare specifiers a package's declarations import, across its whole tree. */
function declaredBareImports(directory: string): Set<string> {
  const names = new Set<string>()
  for (const file of declarationFiles(directory)) {
    for (const match of readFileSync(file, 'utf8').matchAll(DECLARATION_IMPORT)) {
      const specifier = match[1]!
      if (specifier.startsWith('.') || specifier.startsWith('/')) continue
      names.add(specifier)
    }
  }
  return names
}

for (const producer of PRODUCERS) {
  test(`${producer} declarations, and the packages they import, never name Effect`, () => {
    const start = join(webModules, producer)
    expect(existsSync(join(start, 'package.json'))).toBe(true)
    // Resolve from the real directory: bun keeps a package's dependencies beside its real path.
    const realStart = realpathSync(start)
    const offenders: string[] = []
    const visited = new Set<string>()
    const queue: string[] = [realStart]
    while (queue.length > 0) {
      const dir = queue.shift()!
      if (visited.has(dir)) continue
      visited.add(dir)
      for (const file of declarationFiles(dir)) {
        for (const match of readFileSync(file, 'utf8').matchAll(DECLARATION_IMPORT)) {
          if (EFFECT_SPECIFIER.test(match[1]!))
            offenders.push(`${relative(root, file)} -> ${match[1]}`)
        }
      }
      for (const specifier of declaredBareImports(dir)) {
        const name = packageNameOf(specifier)
        if (EFFECT_SPECIFIER.test(name)) continue
        const next = packageRoot(name, dir)
        if (next) queue.push(next)
      }
    }
    expect(offenders).toEqual([])
    expect(visited.size).toBeGreaterThan(1)
  })
}

test('a consumer with skipLibCheck disabled compiles against the producer declarations', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'adea-decl-consumer-'))
  try {
    const consumer = join(scratch, 'consumer')
    mkdirSync(join(consumer, 'node_modules/@adea-ai'), { recursive: true })
    const tsc = join(root, 'node_modules/.bin/tsc')
    for (const producer of PRODUCERS) {
      const from = join(webModules, producer)
      symlinkSync(from, join(consumer, 'node_modules', producer))
    }
    const entries: string[] = []
    for (const producer of PRODUCERS) {
      const manifest = JSON.parse(
        readFileSync(join(webModules, producer, 'package.json'), 'utf8')
      ) as {
        exports?: Record<string, unknown>
      }
      const subpaths = Object.keys(manifest.exports ?? { '.': null }).filter(
        (key) => !key.includes('*')
      )
      subpaths.forEach((subpath, index) => {
        const specifier = subpath === '.' ? producer : `${producer}/${subpath.slice(2)}`
        entries.push(
          `import * as m_${producer.replace(/\W/g, '_')}_${index} from '${specifier}'\nvoid m_${producer.replace(/\W/g, '_')}_${index}`
        )
      })
    }
    writeFileSync(join(consumer, 'index.ts'), entries.join('\n') + '\n')
    writeFileSync(
      join(consumer, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          strict: true,
          noEmit: true,
          skipLibCheck: false,
          module: 'nodenext',
          moduleResolution: 'nodenext',
          target: 'es2022',
          types: [],
        },
        files: ['index.ts'],
      })
    )
    const result = spawnSync(tsc, ['-p', join(consumer, 'tsconfig.json')], {
      cwd: consumer,
      encoding: 'utf8',
    })
    expect(result.stdout + result.stderr).not.toMatch(/effect/i)
    expect(result.status, result.stdout + result.stderr).toBe(0)
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})

// adea#287 D5: "does not import Effect" is not "does not install Effect". Every client-facing package
// (the protected roots of .adea/backend-checks.json, the mixed auth package included) and the two
// producer artifacts must have an install closure without Effect: a consumer that installs them gets
// no Effect runtime, whatever the server exports of a package do. Only apps/web, which is the server
// runtime and not published, installs Effect.
type ManifestEdges = {
  dependencies?: Record<string, string>
  optionalDependencies?: Record<string, string>
  peerDependencies?: Record<string, string>
  peerDependenciesMeta?: Record<string, { optional?: boolean }>
}

function installClosure(start: string): Map<string, string | null> {
  const seen = new Map<string, string | null>()
  const edgesOf = (manifest: ManifestEdges, origin: string) => {
    const required = Object.keys(manifest.peerDependencies ?? {}).filter(
      (name) => !manifest.peerDependenciesMeta?.[name]?.optional
    )
    return [
      ...Object.keys(manifest.dependencies ?? {}),
      ...Object.keys(manifest.optionalDependencies ?? {}),
      ...required,
    ].map((name) => ({ name, origin }))
  }
  const pending = edgesOf(
    JSON.parse(readFileSync(join(start, 'package.json'), 'utf8')) as ManifestEdges,
    start
  )
  while (pending.length > 0) {
    const { name, origin } = pending.shift()!
    if (seen.has(name)) continue
    const directory = packageRoot(name, origin)
    seen.set(name, directory)
    if (directory) {
      pending.push(
        ...edgesOf(
          JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8')) as ManifestEdges,
          directory
        )
      )
    }
  }
  return seen
}

const CLIENT_ROOTS = (
  JSON.parse(readFileSync(join(root, '.adea/backend-checks.json'), 'utf8')) as {
    protected: { root: string }[]
  }
).protected.map((entry) => entry.root)

for (const directory of CLIENT_ROOTS) {
  test(`${directory} installs no Effect (client install closure)`, () => {
    const closure = installClosure(join(root, directory))
    const effect = [...closure.keys()].filter((name) => /^effect$|^@effect\//.test(name))
    expect(effect).toEqual([])
  })
}

for (const producer of PRODUCERS) {
  test(`${producer} install closure installs no Effect and resolves every dependency`, () => {
    const closure = installClosure(realpathSync(join(webModules, producer)))
    expect([...closure.keys()].filter((name) => /^effect$|^@effect\//.test(name))).toEqual([])
    expect([...closure].filter(([, dir]) => dir === null).map(([name]) => name)).toEqual([])
  })
}
