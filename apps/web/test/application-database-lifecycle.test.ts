// adea#292: on Workers the request's database client is not closed by the request scope, because
// the invocation closes its socket (Cloudflare's Hyperdrive connection lifecycle guidance). Each
// request still gets its own client, and outside Workers the scope still closes it.
import { afterEach, describe, expect, mock, test } from 'bun:test'

mock.module('server-only', () => ({}))

const opened: Array<{ closes: number }> = []
const actualDb = await import('@adea-ai/db')
mock.module('@adea-ai/db', () => ({
  ...actualDb,
  createDatabase: () => {
    const record = { closes: 0 }
    opened.push(record)
    return {
      client: {},
      db: { record },
      close: async () => {
        record.closes += 1
      },
    }
  },
}))

const { applicationDatabase } = await import('../src/server/database')
const { withRequestScope } = await import('../src/server/request-scope')

const userAgent = Object.getOwnPropertyDescriptor(globalThis.navigator, 'userAgent')
const asWorkers = () =>
  Object.defineProperty(globalThis.navigator, 'userAgent', {
    configurable: true,
    value: 'Cloudflare-Workers',
  })

afterEach(() => {
  opened.length = 0
  if (userAgent) Object.defineProperty(globalThis.navigator, 'userAgent', userAgent)
  else delete (globalThis.navigator as { userAgent?: string }).userAgent
})

describe('the request database client lifecycle', () => {
  test('outside Workers the request scope closes the client', async () => {
    process.env.DATABASE_URL ??= 'postgresql://app:secret@127.0.0.1:1/adea'
    await withRequestScope(() => applicationDatabase())
    expect(opened.map((record) => record.closes)).toEqual([1])
  })

  test('on Workers the invocation closes it, and each request still gets its own client', async () => {
    process.env.DATABASE_URL ??= 'postgresql://app:secret@127.0.0.1:1/adea'
    asWorkers()
    const first = await withRequestScope(() => {
      const database = applicationDatabase()
      expect(applicationDatabase()).toBe(database)
      return database
    })
    const second = await withRequestScope(() => applicationDatabase())
    expect(second).not.toBe(first)
    expect(opened).toHaveLength(2)
    expect(opened.map((record) => record.closes)).toEqual([0, 0])
  })
})
