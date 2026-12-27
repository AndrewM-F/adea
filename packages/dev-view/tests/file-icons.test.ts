import { describe, expect, test } from 'bun:test'

import { createIconEngine, type IconifySet, type IconPalette } from '../src/file-icons/engine'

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

  test('iconUrl resolves an icon by exact name and recolors strokes for the active theme palette', () => {
    const colored = createIconEngine(
      {
        width: 16,
        height: 16,
        icons: {
          'folder-macos': {
            body: '<path stroke="#cad3f5" d="a"/><path stroke="#8aadf4" d="b"/><path stroke="#8087a2" d="c"/><path stroke="#eed49f" d="d"/>',
          },
        },
      },
      { fileNames: {}, fileExtensions: {}, folderNames: {} }
    )
    const palette: IconPalette = {
      key: 'catppuccin-latte',
      foreground: 'latte-fg',
      muted: 'latte-muted',
      red: 'latte-red',
      brightRed: 'latte-bright-red',
      yellow: 'latte-yellow',
      brightYellow: 'latte-bright-yellow',
      green: 'latte-green',
      cyan: 'latte-cyan',
      brightCyan: 'latte-bright-cyan',
      blue: 'latte-blue',
      brightBlue: 'latte-bright-blue',
      magenta: 'latte-magenta',
      brightMagenta: 'latte-bright-magenta',
    }
    const nativeSvg = decodeURIComponent(colored.iconUrl('folder-macos'))
    expect(nativeSvg).toContain('stroke="#cad3f5"')
    const latteSvg = decodeURIComponent(colored.iconUrl('folder-macos', palette))
    expect(latteSvg).toContain('stroke="latte-fg"')
    expect(latteSvg).toContain('stroke="latte-blue"')
    expect(latteSvg).toContain('stroke="latte-muted"')
    expect(latteSvg).toContain('stroke="latte-bright-yellow"')
    expect(latteSvg).not.toContain('#cad3f5')
  })

  test('app icons override compound extensions only when the icon exists', () => {
    const custom = { fileExtensions: { 'test.ts': 'json' } }
    const missing = { fileExtensions: { 'test.ts': 'missing' } }
    expect(pathOf(engine.fileIconUrl('api.TEST.ts', undefined, custom))).toBe('json')
    expect(pathOf(engine.fileIconUrl('api.TEST.ts', undefined, missing))).toBe('ts-test')
  })

  test('expanded folders prefer the app open icon, then the app closed icon, then the built-in icon', () => {
    const folders = createIconEngine(
      { ...set, icons: { ...set.icons, 'folder-archive': { body: '<path d="archive"/>' } } },
      { fileNames: {}, fileExtensions: {}, folderNames: {} }
    )
    for (const [src, expected] of [
      ['folder-database', 'db-open'],
      ['folder-archive', 'archive'],
      ['missing', 'src'],
    ] as const) {
      expect(pathOf(folders.folderIconUrl('src', true, undefined, { folderNames: { src } }))).toBe(
        expected
      )
    }
  })

  test('recoloring a fill uses the current palette after a theme switch', () => {
    const colored = createIconEngine(
      { width: 16, height: 16, icons: { badge: { body: '<path fill="#C6A0F6" d="e"/>' } } },
      { fileNames: {}, fileExtensions: {}, folderNames: {} }
    )
    const palette: IconPalette = {
      key: 'catppuccin-latte',
      foreground: 'latte-fg',
      muted: 'latte-muted',
      red: 'latte-red',
      brightRed: 'latte-bright-red',
      yellow: 'latte-yellow',
      brightYellow: 'latte-bright-yellow',
      green: 'latte-green',
      cyan: 'latte-cyan',
      brightCyan: 'latte-bright-cyan',
      blue: 'latte-blue',
      brightBlue: 'latte-bright-blue',
      magenta: 'latte-magenta',
      brightMagenta: 'latte-bright-magenta',
    }
    const dark = { ...palette, key: 'dark', magenta: 'dark-magenta' }
    expect(decodeURIComponent(colored.iconUrl('badge', palette))).toContain('fill="latte-magenta"')
    expect(decodeURIComponent(colored.iconUrl('badge', dark))).toContain('fill="dark-magenta"')
  })
})
