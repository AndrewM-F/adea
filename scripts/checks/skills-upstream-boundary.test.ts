// The MIT `skills` package (vercel-labs/skills) enters ADEA through one module,
// apps/desktop/shell/src/dev-runtime/skills/upstream.ts, which loads it lazily and checks its version.
// This check keeps it that way: no other module imports the package, nobody reaches into its
// unstable internals (`skills/dist/*`, `skills/src/*`), and the pin stays exact.
import { describe, expect, test } from 'bun:test'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'

const root = resolve(import.meta.dir, '../..')
const UPSTREAM = 'apps/desktop/shell/src/dev-runtime/skills/upstream.ts'
const SELF = 'scripts/checks/skills-upstream-boundary.test.ts'
const SKIP = new Set([
  'node_modules',
  'dist',
  'dist-desktop',
  'dist-cli',
  'build',
  '.turbo',
  'coverage',
])
const SOURCE = /\.(?:ts|tsx|mts|cts|js|mjs|cjs|jsx)$/
// `from 'skills…'`, `import('skills…')`, `require('skills…')`, `import 'skills…'`.
const SPECIFIER =
  /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|\bimport\s+)(['"])(skills(?:\/[^'"]*)?)\1/g

function sources(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (SKIP.has(name) || name.startsWith('.')) continue
    const path = join(dir, name)
    const stats = statSync(path)
    if (stats.isDirectory()) sources(path, out)
    else if (SOURCE.test(name)) out.push(relative(root, path))
  }
  return out
}

function imports(file: string) {
  return [...readFileSync(join(root, file), 'utf8').matchAll(SPECIFIER)].map((match) => match[2]!)
}

describe('skills upstream boundary', () => {
  const files = ['apps', 'packages', 'scripts'].flatMap((dir) => sources(join(root, dir)))

  test('only the upstream adapter imports the skills package', () => {
    const offenders = files
      .filter((file) => file !== UPSTREAM && file !== SELF)
      .flatMap((file) => imports(file).map((specifier) => `${file}: ${specifier}`))
    expect(offenders).toEqual([])
  })

  test('the adapter uses only the public entry point, loaded lazily', () => {
    const specifiers = imports(UPSTREAM)
    expect(specifiers.length).toBeGreaterThan(0)
    expect(specifiers.every((specifier) => specifier === 'skills')).toBe(true)
    const source = readFileSync(join(root, UPSTREAM), 'utf8')
    // Values come only through `import('skills')`; a static value import would load it at start.
    expect(source).not.toMatch(/^import\s+(?!type\b)[^;]*from\s*['"]skills['"]/m)
    expect(source).toContain("import('skills')")
  })

  test('the dependency is pinned exactly and matches the adapter version', () => {
    const manifest = JSON.parse(readFileSync(join(root, 'apps/desktop/package.json'), 'utf8')) as {
      dependencies: Record<string, string>
    }
    const pinned = manifest.dependencies.skills
    expect(pinned).toMatch(/^\d+\.\d+\.\d+$/)
    const source = readFileSync(join(root, UPSTREAM), 'utf8')
    expect(source).toContain(`SKILLS_UPSTREAM_VERSION = '${pinned}'`)
    const lock = readFileSync(join(root, 'bun.lock'), 'utf8')
    expect(lock).toContain(`"skills": ["skills@${pinned}"`)
  })
})
