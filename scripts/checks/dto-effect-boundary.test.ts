import { expect, test } from 'bun:test'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

// The DTO packages carry wire and state shapes that browsers, desktop and native shells share. They
// are plain data: no Effect value, type or runtime may enter them, so no consumer inherits Effect.
const root = fileURLToPath(new URL('../..', import.meta.url))
const DTO_PACKAGES = ['packages/types', 'packages/api-client', 'packages/state'] as const
const SKIP_DIRECTORIES = new Set(['node_modules', 'dist', 'build', '.turbo'])
const EFFECT_IMPORT =
  /(?:from\s+|import\s*\(\s*|import\s+|require\s*\(\s*)['"](?:effect|@effect\/[^'"]+|effect\/[^'"]+)['"]/

async function sourceFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true })
  const files = await Promise.all(
    entries.map(async (entry) => {
      const path = join(directory, entry.name)
      if (entry.isDirectory()) return SKIP_DIRECTORIES.has(entry.name) ? [] : sourceFiles(path)
      return /\.[cm]?[jt]sx?$/.test(entry.name) ? [path] : []
    })
  )
  return files.flat()
}

// The shapes are plain data with no Effect value or type in code, and no branded identifier: a
// brand is a compile-time token the client can rebuild, and an Effect error class is a runtime tag.
const EFFECT_REFERENCE = /\bEffect[.<]|\bData\.TaggedError\b|\bLayer\.|\bSchema\.(?!Schema)/
const BRAND = /__brand|\bBrand</

test.each(DTO_PACKAGES)(
  '%s source names no Effect value or type and no brand',
  async (directory) => {
    const files = await sourceFiles(join(root, directory))
    const offenders: string[] = []
    for (const file of files) {
      const lines = (await readFile(file, 'utf8')).split('\n')
      lines.forEach((text, index) => {
        const code = text.replace(/\/\/.*$/u, '')
        if (EFFECT_REFERENCE.test(code) || BRAND.test(code))
          offenders.push(`${file.slice(root.length)}:${index + 1}`)
      })
    }
    expect(offenders).toEqual([])
  }
)

const DEPENDENCY_FIELDS = [
  'dependencies',
  'devDependencies',
  'peerDependencies',
  'optionalDependencies',
] as const

test.each(DTO_PACKAGES)('%s source imports nothing from effect', async (directory) => {
  const files = await sourceFiles(join(root, directory))
  expect(files.length).toBeGreaterThan(0)
  const offenders: string[] = []
  for (const file of files) {
    const lines = (await readFile(file, 'utf8')).split('\n')
    lines.forEach((text, index) => {
      if (EFFECT_IMPORT.test(text)) offenders.push(`${file.slice(root.length)}:${index + 1}`)
    })
  }
  expect(offenders).toEqual([])
})

test.each(DTO_PACKAGES)('%s declares no effect dependency', async (directory) => {
  const manifest = JSON.parse(
    await readFile(join(root, directory, 'package.json'), 'utf8')
  ) as Record<(typeof DEPENDENCY_FIELDS)[number], Record<string, string> | undefined>
  const declared = DEPENDENCY_FIELDS.flatMap((field) =>
    Object.keys(manifest[field] ?? {}).filter(
      (name) => name === 'effect' || name.startsWith('@effect/')
    )
  )
  expect(declared).toEqual([])
})
