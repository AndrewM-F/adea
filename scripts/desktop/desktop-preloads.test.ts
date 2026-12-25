import { expect, test } from 'bun:test'

import {
  addDesktopPreloads,
  type ClientManifestEntry,
  DESKTOP_START_MODULES,
  desktopStartChunks,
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
