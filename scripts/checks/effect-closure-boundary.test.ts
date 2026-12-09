import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { findEffectClosureViolations } from './check-effect-closure'

const repoRoot = fileURLToPath(new URL('../..', import.meta.url))

function write(root: string, path: string, text: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true })
  writeFileSync(join(root, path), text)
}

function packageManifest(name: string, entry: string): string {
  return JSON.stringify({ name, type: 'module', exports: { '.': { types: entry, import: entry } } })
}

function withFixture(build: (root: string) => void, run: (root: string) => Promise<void>) {
  return async () => {
    const root = mkdtempSync(join(tmpdir(), 'effect-closure-'))
    try {
      build(root)
      await run(root)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }
}

test(
  'a package whose declarations are Effect-free passes',
  withFixture(
    (root) => {
      write(
        root,
        'packages/clean/package.json',
        packageManifest('@fixture/clean', './src/index.ts')
      )
      write(root, 'packages/clean/src/index.ts', "export type { Thing } from './thing'\n")
      write(root, 'packages/clean/src/thing.ts', 'export interface Thing {\n  id: string\n}\n')
      write(root, 'packages/clean/src/effect-notes.ts', "export const label = 'effect'\n")
      // apps/web is the server host: Effect there is the intended runtime and is not scanned.
      write(root, 'apps/web/package.json', packageManifest('@fixture/web', './src/index.ts'))
      write(root, 'apps/web/src/index.ts', "import { Effect } from 'effect'\nexport { Effect }\n")
    },
    async (root) => {
      expect(await findEffectClosureViolations(root)).toEqual([])
    }
  )
)

test(
  'an Effect reference in a declaration file fails with its file and line',
  withFixture(
    (root) => {
      write(
        root,
        'packages/leaky/package.json',
        packageManifest('@fixture/leaky', './src/index.ts')
      )
      write(root, 'packages/leaky/src/index.ts', "export type { Thing } from './thing'\n")
      write(root, 'packages/leaky/src/thing.ts', 'export type Thing = { id: string }\n')
      write(
        root,
        'packages/leaky/src/ambient.d.ts',
        [
          '// Not reachable from the entry, still part of the declaration surface.',
          "import type { Layer } from '@effect/platform'",
          'export declare const layer: Layer.Layer<never>',
          '',
        ].join('\n')
      )
    },
    async (root) => {
      expect(await findEffectClosureViolations(root)).toEqual([
        {
          file: 'packages/leaky/src/ambient.d.ts',
          line: 2,
          specifier: '@effect/platform',
        },
      ])
    }
  )
)

test(
  'an Effect reference reached through a relative export from a public entry fails',
  withFixture(
    (root) => {
      write(root, 'apps/mobile/package.json', packageManifest('@fixture/mobile', './src/index.ts'))
      write(root, 'apps/mobile/src/index.ts', "export * from './model'\n")
      write(
        root,
        'apps/mobile/src/model.ts',
        "const value = 1\nexport type Model = Awaited<ReturnType<typeof load>>\nexport const load = () => import('effect/unstable/http')\nexport { value }\n"
      )
    },
    async (root) => {
      expect(await findEffectClosureViolations(root)).toEqual([
        { file: 'apps/mobile/src/model.ts', line: 3, specifier: 'effect/unstable/http' },
      ])
    }
  )
)

test('the repository declaration surface outside apps/web is Effect-free', async () => {
  expect(await findEffectClosureViolations(repoRoot)).toEqual([])
})
