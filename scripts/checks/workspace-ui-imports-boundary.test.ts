import { describe, expect, test } from 'bun:test'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const root = resolve(import.meta.dir, '../..')

function sourceFiles(directory: string): string[] {
  const files: string[] = []
  if (!existsSync(directory)) return files
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) files.push(...sourceFiles(path))
    else if (entry.isFile() && /\.(tsx?|mts|cts)$/.test(entry.name)) files.push(path)
  }
  return files
}

// workspace-ui has no root entry. Its old barrel re-exported every module in
// the package, including the dialogs and the conventional shell, so a runtime
// import of one symbol pulled the whole re-export graph into the importing
// chunk — which is how the plugins and settings dialogs ended up preloaded at
// startup. Every import names its module (@adea-ai/workspace-ui/<module>),
// which keeps each chunk's graph shallow.
const ROOT_IMPORT = /(?:from\s+|import\(\s*)['"]@adea-ai\/workspace-ui['"]/

describe('workspace-ui import boundary', () => {
  test('the package publishes no root barrel', () => {
    const manifest = JSON.parse(
      readFileSync(join(root, 'packages/workspace-ui/package.json'), 'utf8')
    ) as { exports: Record<string, unknown>; main?: string }
    expect(Object.keys(manifest.exports)).not.toContain('.')
    expect(manifest.main).toBeUndefined()
    expect(existsSync(join(root, 'packages/workspace-ui/src/index.ts'))).toBe(false)
  })

  test('nothing imports the package root', () => {
    const offenders = [
      'apps/web/src',
      'packages/workspace-ui/src',
      'packages/dev-view/src',
    ].flatMap((directory) =>
      sourceFiles(join(root, directory)).filter((file) =>
        ROOT_IMPORT.test(readFileSync(file, 'utf8'))
      )
    )
    expect(offenders.map((file) => file.slice(root.length + 1))).toEqual([])
  })
})
