// Pins the web-entry route's status, headers and JSON body for each access decision, its defect
// path, and the client-abort answer (499) now that it runs on the Effect request boundary
// (adea#286). The access decision is the only seam replaced; the route module, the request scope
// and runRequest are the real ones.
import { describe, expect, mock, test } from 'bun:test'
import { Effect } from 'effect'

mock.module('server-only', () => ({}))
mock.module('@tanstack/solid-router', () => ({
  createFileRoute: (path: string) => (options: unknown) => ({ path, options }),
}))

type Access = 'allowed' | 'sign-in' | 'denied' | 'unavailable'
let next: () => Promise<Access> = async () => 'allowed'
let reads = 0

mock.module('../src/server/workspace-entry-access', () => ({
  readWorkspaceEntryAccessEffect: () => {
    reads += 1
    return Effect.promise(() => next())
  },
}))

type Handler = (context: { request: Request }) => Promise<Response>
const { Route } = await import('../src/start/routes/api/web-entry')
const GET = (Route as unknown as { options: { server: { handlers: { GET: Handler } } } }).options
  .server.handlers.GET

const request = (signal?: AbortSignal) =>
  new Request('https://adea.test/api/web-entry', signal ? { signal } : {})

describe('web-entry route', () => {
  test.each([
    ['allowed', 200],
    ['sign-in', 401],
    ['denied', 403],
    ['unavailable', 503],
  ] as const)(
    '%s answers %i with the JSON decision and no-store headers',
    async (access, status) => {
      next = async () => access
      const response = await GET({ request: request() })
      expect(response.status).toBe(status)
      expect(response.headers.get('content-type')).toStartWith('application/json')
      expect(response.headers.get('cache-control')).toBe('private, no-store')
      expect(response.headers.get('vary')).toBe('Cookie, Authorization')
      expect(await response.json()).toEqual({ access })
    }
  )

  test('each request reads the decision again; nothing is cached', async () => {
    next = async () => 'allowed'
    const before = reads
    await GET({ request: request() })
    await GET({ request: request() })
    expect(reads - before).toBe(2)
  })

  test('a failing decision rethrows the original error, as before', async () => {
    const boom = new Error('session store down')
    next = async () => {
      throw boom
    }
    await expect(GET({ request: request() })).rejects.toBe(boom)
  })

  test('a client abort during the read answers an empty 499', async () => {
    const controller = new AbortController()
    next = () =>
      new Promise<Access>((resolve) => {
        controller.signal.addEventListener('abort', () => resolve('allowed'), { once: true })
        setTimeout(() => controller.abort(), 0)
      })
    const response = await GET({ request: request(controller.signal) })
    expect(response.status).toBe(499)
    expect(response.body).toBeNull()
  })
})
