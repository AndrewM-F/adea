import { expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'

test('a stored Virtual preference and designer URL opt-ins warm their targets in an isolated worker', () => {
  const repoRoot = resolve(import.meta.dir, '../../..')
  const fixture = './apps/web/test/workspace-entry-opt-in.fixture.ts'
  const preload = resolve(repoRoot, 'scripts/test-solid-transform.ts')
  const result = spawnSync(
    process.execPath,
    ['test', '--conditions=browser', '--preload', preload, fixture],
    { cwd: repoRoot, encoding: 'utf8' }
  )

  expect(result.status).toBe(0, result.stdout + result.stderr)
  expect(result.stdout + result.stderr).toContain(
    'a stored Virtual preference and designer URL opt-ins warm their targets'
  )
})
