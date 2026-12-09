import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { buildEntryPointMap, CLASSES, dispositionsOf, workspaceRoots } from './entry-point-map.mjs'

// adea#287 C1 and A5: every workspace package and every `exports` entry point has one class and one
// disposition. A package with no disposition, or an export missing from the committed map, fails.
const root = join(fileURLToPath(new URL('..', import.meta.url)), '..')
const checks = JSON.parse(readFileSync(join(root, '.adea/backend-checks.json'), 'utf8')) as Record<
  string,
  unknown
>
const committed = JSON.parse(readFileSync(join(root, '.adea/entry-points.json'), 'utf8')) as {
  packages: Record<string, { entries: Record<string, string>; disposition: string }>
}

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
