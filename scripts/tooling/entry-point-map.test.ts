import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  buildEntryPointMap,
  CLASSES,
  dispositionsOf,
  workspaceRoots,
  writeEntryPointMapEffect,
} from './entry-point-map.ts'
import { runHostEffect } from './host-effect.ts'
import type { EntryPointMap } from './entry-point-map.ts'

// adea#287 C1 and A5: every workspace package and every `exports` entry point has one class and one
// disposition. A package with no disposition, or an export missing from the committed map, fails.
const root = join(fileURLToPath(new URL('..', import.meta.url)), '..')
const checks = JSON.parse(readFileSync(join(root, '.adea/backend-checks.json'), 'utf8')) as Record<
  string,
  unknown
>
const committed = JSON.parse(
  readFileSync(join(root, '.adea/entry-points.json'), 'utf8')
) as EntryPointMap

test('every workspace package has a disposition in backend-checks', () => {
  const unmapped = workspaceRoots(root).filter(
    (dir) => dispositionsOf(dir, checks as never) === null
  )
  expect(unmapped).toEqual([])
})

test('the committed entry-point map equals the generated one (no unmapped or stale entries)', () => {
  expect(buildEntryPointMap(root)).toEqual(committed)
})

test('every entry point has one of the four classes', () => {
  const bad = Object.entries(committed.packages).flatMap(([dir, pkg]) =>
    Object.entries(pkg.entries)
      .filter(([, cls]) => !CLASSES.includes(cls))
      .map(([key, cls]) => `${dir} ${key} ${cls}`)
  )
  expect(bad).toEqual([])
})

test('no client entry point is a server export', () => {
  const offenders = Object.entries(committed.packages).flatMap(([dir, pkg]) =>
    Object.entries(pkg.entries)
      .filter(([key, cls]) => cls === 'client' && /\/(server|start)$/.test(key))
      .map(([key]) => `${dir} ${key}`)
  )
  expect(offenders).toEqual([])
})

test('a written map marks a package nobody has classified as unmapped instead of guessing', async () => {
  const repository = mkdtempSync(join(tmpdir(), 'adea-entry-points-'))
  const write = (path: string, value: unknown) => {
    mkdirSync(join(repository, path, '..'), { recursive: true })
    writeFileSync(join(repository, path), JSON.stringify(value))
  }
  try {
    write('.adea/backend-checks.json', {
      targets: [{ root: 'apps/web', id: 'web' }],
      protected: [{ root: 'packages/auth', id: 'auth' }],
    })
    write('apps/web/package.json', { name: 'web', exports: './index.ts' })
    write('packages/auth/package.json', {
      name: 'auth',
      exports: { '.': './index.ts', './server': './server.ts' },
    })
    write('packages/new/package.json', { name: 'new', exports: { './server': './server.ts' } })
    mkdirSync(join(repository, 'packages/not-a-package'))
    await runHostEffect(writeEntryPointMapEffect(repository))
    expect(
      JSON.parse(readFileSync(join(repository, '.adea/entry-points.json'), 'utf8')).packages
    ).toEqual({
      'apps/web': { name: 'web', disposition: 'targets:web', entries: { '.': 'server' } },
      'packages/auth': {
        name: 'auth',
        disposition: 'protected:auth',
        entries: { '.': 'client', './server': 'server' },
      },
      'packages/new': { name: 'new', disposition: 'unmapped', entries: { './server': 'unmapped' } },
    })
  } finally {
    rmSync(repository, { recursive: true, force: true })
  }
})
