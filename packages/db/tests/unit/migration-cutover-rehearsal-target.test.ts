import { expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'

test('the populated rehearsal rejects inherited connection options before connecting', () => {
  const rehearsal = resolve(import.meta.dir, '../integration/migration-cutover-rehearsal.test.ts')
  const result = spawnSync(
    process.execPath,
    [
      '--conditions=react-server',
      'test',
      rehearsal,
      '--test-name-pattern',
      'the pre-cutover database has exactly the journal entries',
    ],
    {
      encoding: 'utf8',
      env: {
        ...process.env,
        CI: 'true',
        MIGRATION_SNAPSHOT_CAPTURE_DATABASE_URL:
          'postgresql://test:test@127.0.0.1:1/postgres?options=-c%20search_path%3Dpublic',
      },
      timeout: 15_000,
    }
  )
  expect(result.error).toBeUndefined()
  expect(result.status).not.toBe(0)
  expect(result.stdout + result.stderr).toContain('must not carry the parameter "options"')
})
