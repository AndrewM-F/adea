import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import {
  addDesktopPreloads,
  type ClientManifestEntry,
  DESKTOP_START_MODULES,
  desktopStartChunks,
  writeDesktopPreloads,
} from './desktop-preloads.ts'

const starts = Object.fromEntries(
  DESKTOP_START_MODULES.map((key, index) => [
    key,
    { file: `assets/start-${index}.js`, imports: ['shared'] },
  ])
)

test('lists each static import of the start modules once, before the chunk that needs it', () => {
  const manifest: Record<string, ClientManifestEntry> = {
    ...starts,
    shared: { file: 'assets/shared.js', imports: ['cycle'] },
    cycle: { file: 'assets/cycle.js', imports: ['shared'] },
    later: { file: 'assets/later.js' },
  }
  expect(desktopStartChunks(manifest)).toEqual([
    'assets/cycle.js',
    'assets/shared.js',
    ...DESKTOP_START_MODULES.map((_, index) => `assets/start-${index}.js`),
  ])
})

test('fails the build when a start module has moved', () => {
  expect(() => desktopStartChunks({})).toThrow('The client manifest has no')
})

test('adds only the missing preloads, last in the head', () => {
  const html =
    '<html><head><!--$--><link rel="modulepreload" href="/assets/a.js"><meta name="b"></head><body></body></html>'
  expect(addDesktopPreloads(html, ['assets/a.js', 'assets/c.js'])).toBe(
    '<html><head><!--$--><link rel="modulepreload" href="/assets/a.js"><meta name="b"><link rel="modulepreload" href="/assets/c.js"></head><body></body></html>'
  )
})

test.each(['.vite/manifest.json', '../.checks/vite-manifest.json'])(
  'writes the preloads into the client whose build map is %s',
  (map) => {
    const root = mkdtempSync(join(tmpdir(), 'desktop-preloads-'))
    try {
      const client = join(root, 'client')
      mkdirSync(client)
      mkdirSync(dirname(join(client, map)), { recursive: true })
      const manifest = { ...starts, shared: { file: 'assets/shared.js' } }
      writeFileSync(join(client, map), JSON.stringify(manifest))
      writeFileSync(join(client, 'index.html'), '<html><head></head><body></body></html>')

      expect(writeDesktopPreloads(client)).toBe(DESKTOP_START_MODULES.length + 1)
      const html = readFileSync(join(client, 'index.html'), 'utf8')
      expect(html).toStartWith(
        '<html><head><link rel="modulepreload" href="/assets/shared.js"><link rel="modulepreload" href="/assets/start-0.js">'
      )
      expect(html.match(/modulepreload/g)).toHaveLength(DESKTOP_START_MODULES.length + 1)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }
)
