import { describe, expect, test } from 'bun:test'

import { entryChunkCycle } from '../start/client-bundle.ts'

const chunk = (
  fileName: string,
  imports: string[],
  exports: string[] = ['x'],
  isEntry = false
) => ({
  type: 'chunk' as const,
  fileName,
  imports,
  exports,
  isEntry,
})
const bundle = (...chunks: ReturnType<typeof chunk>[]) =>
  Object.fromEntries(chunks.map((entry) => [entry.fileName, entry]))

describe('entryChunkCycle', () => {
  test('finds a group chunk that imports the entry chunk back (the octy.ink blank page)', () => {
    const cycle = entryChunkCycle(
      bundle(
        chunk('index.js', ['boot.js'], ['n', 't'], true),
        chunk('boot.js', ['nav.js', 'index.js']),
        chunk('nav.js', [])
      )
    )
    expect(cycle).toEqual(['index.js', 'boot.js', 'index.js'])
  })

  test('follows a longer path back to the entry', () => {
    expect(
      entryChunkCycle(
        bundle(
          chunk('index.js', ['boot.js'], ['n'], true),
          chunk('boot.js', ['mount.js']),
          chunk('mount.js', ['index.js'])
        )
      )
    ).toEqual(['index.js', 'boot.js', 'mount.js', 'index.js'])
  })

  test('an entry facade that exports nothing cannot close a cycle', () => {
    expect(
      entryChunkCycle(
        bundle(chunk('index.js', ['boot.js'], [], true), chunk('boot.js', ['index.js']))
      )
    ).toBeUndefined()
  })

  test('a cycle between two lazy chunks is not an entry cycle', () => {
    expect(
      entryChunkCycle(
        bundle(
          chunk('index.js', ['theme.js'], [], true),
          chunk('theme.js', ['render.js']),
          chunk('render.js', ['theme.js'])
        )
      )
    ).toBeUndefined()
  })

  test('assets and dynamic imports are ignored', () => {
    expect(
      entryChunkCycle({
        'index.js': chunk('index.js', ['boot.js'], ['n'], true),
        'boot.js': chunk('boot.js', []),
        'index.css': { type: 'asset' as const, fileName: 'index.css' },
      })
    ).toBeUndefined()
  })
})
