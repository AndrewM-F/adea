import { describe, expect, test } from 'bun:test'

import { assertE2eDatabaseReady, missingDatabaseObject } from '../e2e/helpers/database-preflight'

const url = 'postgresql://adea_local_app:adea_local_app@127.0.0.1:55432/adea?sslmode=disable'

function psqlExiting(status: number, stderr: string, error?: Error & { code?: string }) {
  const calls: Array<{ args: readonly string[]; env: NodeJS.ProcessEnv }> = []
  const spawn = (
    _command: string,
    args: readonly string[],
    options: { env: NodeJS.ProcessEnv }
  ) => {
    calls.push({ args, env: options.env })
    return { error, status, stderr }
  }
  return { calls, spawn }
}

describe('e2e database preflight', () => {
  test('a missing role fails at once, naming it and the rename', () => {
    const { calls, spawn } = psqlExiting(
      2,
      'psql: error: connection to server at "127.0.0.1", port 55432 failed: FATAL:  role "adea_local_app" does not exist\n'
    )
    expect(() => assertE2eDatabaseReady(url, spawn)).toThrow(
      /role "adea_local_app" does not exist.*bun run db:rename-local/
    )
    expect(calls[0]?.env.PGDATABASE).toBe('adea')
    expect(calls[0]?.env.PGCONNECT_TIMEOUT).toBe('5')
  })

  test('a missing database is named too', () => {
    expect(missingDatabaseObject('FATAL:  database "adea" does not exist')).toBe(
      'database "adea" does not exist'
    )
  })

  test('a reachable database, an outage or no psql leaves the run to the tests', () => {
    expect(() => assertE2eDatabaseReady(url, psqlExiting(0, '').spawn)).not.toThrow()
    expect(() =>
      assertE2eDatabaseReady(url, psqlExiting(2, 'connection refused').spawn)
    ).not.toThrow()
    const enoent = Object.assign(new Error('spawn psql ENOENT'), { code: 'ENOENT' })
    expect(() => assertE2eDatabaseReady(url, psqlExiting(-1, '', enoent).spawn)).not.toThrow()
    expect(() =>
      assertE2eDatabaseReady(undefined, psqlExiting(2, 'role "x" does not exist').spawn)
    ).not.toThrow()
  })
})
