import { afterAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { solidLibraryConfig } from './solid-library-vite-config.mts'

const root = resolve(import.meta.dir, '../..')
const fixture = mkdtempSync(join(tmpdir(), 'solid-library-config-'))
afterAll(() => rmSync(fixture, { recursive: true, force: true }))

type Library = {
  plugins?: unknown[]
  build?: {
    target?: string
    sourcemap?: boolean
    minify?: boolean
    lib?: { entry?: string[]; formats?: string[] }
    rollupOptions?: {
      external?: (id: string) => boolean
      output?: {
        entryFileNames?: string
        format?: string
        preserveModules?: boolean
        preserveModulesRoot?: string
      }
    }
  }
}

function configFor(directory: string) {
  return solidLibraryConfig(pathToFileURL(join(directory, 'vite.config.ts')).href) as Library
}

describe('the shared Solid library Vite config', () => {
  test('collects every TypeScript module under src, nested ones included, and nothing else', () => {
    const src = join(fixture, 'src')
    mkdirSync(join(src, 'nested', 'deeper'), { recursive: true })
    for (const file of ['index.ts', 'view.tsx', 'nested/part.ts', 'nested/deeper/leaf.tsx']) {
      writeFileSync(join(src, file), 'export {}\n')
    }
    writeFileSync(join(src, 'styles.css'), '')
    writeFileSync(join(src, 'nested', 'notes.md'), '')

    const entries = configFor(fixture).build?.lib?.entry ?? []
    expect(entries.toSorted()).toEqual(
      ['index.ts', 'nested/deeper/leaf.tsx', 'nested/part.ts', 'view.tsx'].map((file) =>
        join(src, file)
      )
    )
  })

  test('builds a real package as preserved ES modules rooted at its src', () => {
    const packageRoot = join(root, 'packages', 'data')
    const config = configFor(packageRoot)
    const build = config.build
    const srcRoot = join(packageRoot, 'src')

    expect(build?.lib?.entry?.length).toBeGreaterThan(0)
    expect(build?.lib?.entry?.every((entry) => entry.startsWith(srcRoot))).toBe(true)
    expect(build?.lib?.formats).toEqual(['es'])
    expect(build?.target).toBe('es2022')
    expect(build?.sourcemap).toBe(false)
    expect(build?.minify).toBe(false)
    expect(build?.rollupOptions?.output).toEqual({
      entryFileNames: '[name].js',
      format: 'es',
      preserveModules: true,
      preserveModulesRoot: srcRoot,
    })
  })

  test('compiles with the Solid plugin', () => {
    const names = (configFor(join(root, 'packages', 'data')).plugins ?? [])
      .flat()
      .map((plugin) => (plugin as { name?: string } | null)?.name)
    expect(names).toContain('solid')
  })

  test('bundles relative, absolute, own-alias and virtual ids and leaves packages external', () => {
    const external = configFor(join(root, 'packages', 'data')).build?.rollupOptions?.external
    expect(external).toBeFunction()
    for (const id of ['./local', '../up', '/abs/path', '#alias', '\0virtual']) {
      expect(external?.(id)).toBe(false)
    }
    for (const id of ['solid-js', '@solidjs/web', '@adea-ai/types']) {
      expect(external?.(id)).toBe(true)
    }
  })
})
