import { describe, expect, test } from 'bun:test'

import { createIconEngine, type IconifySet } from '../src/file-icons/engine'

const set: IconifySet = {
  width: 16,
  height: 16,
  icons: {
    file: { body: '<path d="file"/>' },
    folder: { body: '<path d="folder"/>' },
    'folder-open': { body: '<path d="folder-open"/>' },
    'folder-src': { body: '<path d="src"/>' },
    'folder-database': { body: '<path d="db"/>' },
    'folder-database-open': { body: '<path d="db-open"/>' },
    typescript: { body: '<path d="ts"/>' },
    'typescript-test': { body: '<path d="ts-test"/>' },
    json: { body: '<path d="json"/>' },
    license: { body: '<path d="license"/>' },
  },
  aliases: { 'npm-lock': { parent: 'json' } },
}

const engine = createIconEngine(set, {
  fileNames: { license: 'license', 'package-lock.json': 'npm-lock' },
  fileExtensions: { ts: 'typescript', 'test.ts': 'typescript-test' },
  folderNames: { migrations: 'folder-database' },
})

const pathOf = (url: string): string => decodeURIComponent(url).match(/d="([^"]+)"/)?.[1] ?? ''

describe('file icon engine', () => {
  test('a special file name wins over its extension', () => {
    expect(pathOf(engine.fileIconUrl('LICENSE'))).toBe('license')
  })

  test('an alias resolves to its parent icon', () => {
    expect(pathOf(engine.fileIconUrl('package-lock.json'))).toBe('json')
  })

  test('the longest compound extension is tried first', () => {
    expect(pathOf(engine.fileIconUrl('api.test.ts'))).toBe('ts-test')
    expect(pathOf(engine.fileIconUrl('api.spec.ts'))).toBe('ts')
  })

  test('an extension with no mapping falls back to its own icon name, then the plain file', () => {
    expect(pathOf(engine.fileIconUrl('data.json'))).toBe('json')
    expect(pathOf(engine.fileIconUrl('notes.unknown'))).toBe('file')
    expect(pathOf(engine.fileIconUrl('Makefile'))).toBe('file')
  })

  test('folders use mapped, then named, then plain icons, open or closed', () => {
    expect(pathOf(engine.folderIconUrl('migrations', false))).toBe('db')
    expect(pathOf(engine.folderIconUrl('migrations', true))).toBe('db-open')
    expect(pathOf(engine.folderIconUrl('src', true))).toBe('src')
    expect(pathOf(engine.folderIconUrl('docs', true))).toBe('folder-open')
  })

  test('urls are SVG data urls with the set viewBox', () => {
    expect(engine.fileIconUrl('a.ts')).toStartWith('data:image/svg+xml;utf8,')
    expect(decodeURIComponent(engine.fileIconUrl('a.ts'))).toContain('viewBox="0 0 16 16"')
  })
})
