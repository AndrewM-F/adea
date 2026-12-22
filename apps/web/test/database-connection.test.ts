import { afterEach, describe, expect, test } from 'bun:test'

import {
  resolveDatabaseConnection,
  resolveDatabaseConnectionString,
  shouldCloseDatabaseWithRequest,
  shouldRegisterDatabaseShutdownHooks,
} from '../src/server/database-connection'
import { runInRunner } from '../src/server/request-runner'
import { captureWorkerBindings } from '../src/server/worker-bindings'

const VALID_URL = 'postgresql://app:secret@db.example.com:5432/agent_hq?sslmode=require'

afterEach(() => {
  // Leave no captured binding behind for the next test file on this worker.
  captureWorkerBindings(undefined)
})

describe('database connection resolution', () => {
  test('returns DATABASE_URL when no Hyperdrive binding is present', () => {
    expect(resolveDatabaseConnectionString({ DATABASE_URL: VALID_URL })).toBe(VALID_URL)
    expect(resolveDatabaseConnection({ DATABASE_URL: VALID_URL }).source).toBe('direct')
  })

  test('prefers the Hyperdrive binding and reports the pooled source', () => {
    const hyperdrive = 'postgresql://app:secret@db.hyperdrive.cloudflare.com:5432/agent_hq'
    captureWorkerBindings({ HYPERDRIVE: { connectionString: hyperdrive } })
    expect(resolveDatabaseConnection({ DATABASE_URL: VALID_URL })).toEqual({
      connectionString: hyperdrive,
      source: 'hyperdrive',
    })
  })

  test('ignores an empty Hyperdrive binding and falls back to DATABASE_URL', () => {
    captureWorkerBindings({ HYPERDRIVE: {} })
    expect(resolveDatabaseConnection({ DATABASE_URL: VALID_URL }).source).toBe('direct')
  })

  test('requires DATABASE_URL when no Hyperdrive binding is present', () => {
    expect(() => resolveDatabaseConnectionString({})).toThrow('DATABASE_URL is required')
  })

  test('rejects client-exposed database keys', () => {
    expect(() =>
      resolveDatabaseConnectionString({
        DATABASE_URL: VALID_URL,
        NEXT_PUBLIC_DATABASE_URL: VALID_URL,
      })
    ).toThrow('must never be client-exposed')
  })

  test('applies strict TLS to a direct hosted URL', () => {
    expect(() =>
      resolveDatabaseConnectionString({
        DATABASE_URL: 'postgresql://app:secret@db.example.com:5432/agent_hq',
      })
    ).toThrow('Hosted DATABASE_URL must require TLS')
  })

  test('registers shutdown hooks outside the Workers runtime', () => {
    expect(shouldRegisterDatabaseShutdownHooks()).toBe(true)
  })

  // A runner object outlives its requests: a client nothing closes would hold its connection until
  // PostgreSQL refuses new ones.
  test('on Workers the invocation closes the client, and in a runner object the request does', async () => {
    const real = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { userAgent: 'Cloudflare-Workers' },
    })
    try {
      expect(shouldCloseDatabaseWithRequest()).toBe(false)
      const answer = await runInRunner({ version: undefined, count: { add: () => null } }, () =>
        Response.json(shouldCloseDatabaseWithRequest())
      )
      expect(await answer.json()).toBe(true)
    } finally {
      if (real) Object.defineProperty(globalThis, 'navigator', real)
      else Reflect.deleteProperty(globalThis, 'navigator')
    }
  })
})
