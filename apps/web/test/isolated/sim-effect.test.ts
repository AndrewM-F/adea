// Pins the Sim launch and configuration routes before and after their move onto the Effect request
// boundary. Route handlers are called directly; the production issuer is never reached because every
// launch below is refused or unconfigured before it.
import { afterEach, beforeAll, describe, expect, mock, test } from 'bun:test'

mock.module('@tanstack/solid-router', () => ({
  createFileRoute: () => (options: unknown) => ({ options }),
}))

type Handler = (context: { request: Request }) => Promise<Response>
type RouteModule = { Route: { options: { server: { handlers: Record<string, Handler> } } } }
let configGet: Handler
let launchPost: Handler
let launchOptions: Handler

beforeAll(async () => {
  const config = (await import('../../src/start/routes/api/sim/config')) as unknown as RouteModule
  const launch = (await import('../../src/start/routes/api/sim/launch')) as unknown as RouteModule
  configGet = config.Route.options.server.handlers.GET!
  launchPost = launch.Route.options.server.handlers.POST!
  launchOptions = launch.Route.options.server.handlers.OPTIONS!
})

const app = 'https://app.example.test'
const savedOrigin = process.env.ADEA_SIM_ORIGIN
const savedDesktopOrigins = process.env.DESKTOP_AUTH_TRUSTED_ORIGINS
const body = {
  schemaVersion: 1,
  workspaceId: 'workspace-one',
  surface: 'hq',
  platform: 'desktop',
  bridgeId: 'bridge_nonce_123456789',
}

afterEach(() => {
  if (savedOrigin === undefined) delete process.env.ADEA_SIM_ORIGIN
  else process.env.ADEA_SIM_ORIGIN = savedOrigin
  if (savedDesktopOrigins === undefined) delete process.env.DESKTOP_AUTH_TRUSTED_ORIGINS
  else process.env.DESKTOP_AUTH_TRUSTED_ORIGINS = savedDesktopOrigins
})

function configRequest(headers: Record<string, string> = {}) {
  return new Request(`${app}/api/sim/config`, { headers })
}

function launchRequest(
  value: unknown,
  headers: Record<string, string> = {},
  origin = app
): Request {
  return new Request(`${app}/api/sim/launch`, {
    method: 'POST',
    headers: { origin, 'content-type': 'application/json', ...headers },
    body: typeof value === 'string' ? value : JSON.stringify(value),
  })
}

describe('sim configuration route', () => {
  test('without ADEA_SIM_ORIGIN the configuration is unconfigured, with private no-store headers', async () => {
    delete process.env.ADEA_SIM_ORIGIN
    const response = await configGet({ request: configRequest() })
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    expect(response.headers.get('referrer-policy')).toBe('no-referrer')
    expect(response.headers.get('access-control-allow-origin')).toBeNull()
    expect(await response.json()).toEqual({ frameOrigin: null, allowLoopbackHttp: false })
  })

  test('a configured https origin is reported and read at call time', async () => {
    delete process.env.ADEA_SIM_ORIGIN
    expect(await (await configGet({ request: configRequest() })).json()).toEqual({
      frameOrigin: null,
      allowLoopbackHttp: false,
    })
    process.env.ADEA_SIM_ORIGIN = 'https://sim.example.test'
    expect(await (await configGet({ request: configRequest() })).json()).toEqual({
      frameOrigin: 'https://sim.example.test',
      allowLoopbackHttp: false,
    })
  })

  test('an insecure origin is not configured', async () => {
    process.env.ADEA_SIM_ORIGIN = 'http://sim.example.test'
    expect(await (await configGet({ request: configRequest() })).json()).toEqual({
      frameOrigin: null,
      allowLoopbackHttp: false,
    })
  })

  test('a trusted desktop caller gets the CORS echo; an untrusted origin gets none', async () => {
    process.env.ADEA_SIM_ORIGIN = 'https://sim.example.test'
    const desktopOrigin = 'http://127.0.0.1:4789'
    const trusted = await configGet({
      request: configRequest({ origin: desktopOrigin, 'x-adea-client': 'desktop' }),
    })
    expect(trusted.headers.get('access-control-allow-origin')).toBe(desktopOrigin)
    expect(trusted.headers.get('vary')).toBe('Origin')
    const untrusted = await configGet({
      request: configRequest({ origin: 'https://attacker.example', 'x-adea-client': 'desktop' }),
    })
    expect(untrusted.headers.get('access-control-allow-origin')).toBeNull()
  })

  test('an invalid DESKTOP_AUTH_TRUSTED_ORIGINS throws out of the route, before any answer', async () => {
    process.env.DESKTOP_AUTH_TRUSTED_ORIGINS = 'https://*.example.test'
    let thrown: unknown
    try {
      await configGet({ request: configRequest() })
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(Error)
    expect((thrown as Error).message).toBe('Desktop auth trusted origins are invalid')
  })

  test('preflight refuses an untrusted origin and answers a trusted one with 204', async () => {
    const refused = await launchOptions({
      request: new Request(`${app}/api/sim/launch`, {
        method: 'OPTIONS',
        headers: { origin: 'https://attacker.example' },
      }),
    })
    expect(refused.status).toBe(403)
    expect(await refused.json()).toEqual({
      code: 'workspace_unavailable',
      message: 'Workspace unavailable',
    })
    const allowed = await launchOptions({
      request: new Request(`${app}/api/sim/launch`, {
        method: 'OPTIONS',
        headers: { origin: 'http://127.0.0.1:4789' },
      }),
    })
    expect(allowed.status).toBe(204)
    expect(allowed.headers.get('access-control-allow-origin')).toBe('http://127.0.0.1:4789')
    expect(allowed.headers.get('access-control-allow-methods')).toBe('GET, POST, OPTIONS')
  })
})

describe('sim launch route', () => {
  test('an untrusted origin is refused 403 denied before the body is read', async () => {
    const response = await launchPost({
      request: launchRequest(body, {}, 'https://foreign.example.test'),
    })
    expect(response.status).toBe(403)
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    expect(await response.json()).toEqual({ status: 'denied', reason: 'unauthenticated' })
  })

  test('a trusted origin with an unconfigured sim origin answers 200 not_configured', async () => {
    delete process.env.ADEA_SIM_ORIGIN
    const response = await launchPost({ request: launchRequest(body) })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ status: 'unavailable', reason: 'not_configured' })
  })

  test('a malformed body answers 400 invalid_request, and so does a non-JSON content type', async () => {
    process.env.ADEA_SIM_ORIGIN = 'https://sim.example.test'
    const malformed = await launchPost({ request: launchRequest({ ...body, surface: 'lobby' }) })
    expect(malformed.status).toBe(400)
    expect(await malformed.json()).toEqual({ status: 'invalid_request' })
    const plain = await launchPost({
      request: new Request(`${app}/api/sim/launch`, {
        method: 'POST',
        headers: { origin: app, 'content-type': 'text/plain' },
        body: JSON.stringify(body),
      }),
    })
    expect(plain.status).toBe(400)
    expect(await plain.json()).toEqual({ status: 'invalid_request' })
  })

  test('a JSON body over 4096 bytes is cut off and answers 400 invalid_request', async () => {
    process.env.ADEA_SIM_ORIGIN = 'https://sim.example.test'
    const oversize = await launchPost({
      request: launchRequest({ ...body, bridgeId: 'b'.repeat(5000) }),
    })
    expect(oversize.status).toBe(400)
    expect(await oversize.json()).toEqual({ status: 'invalid_request' })
  })

  test('the injected issuer is never reached for a refused launch, and a throwing issuer answers unavailable', async () => {
    const { createSimApiRouteHandlers } = await import('../../src/server/sim-api')
    let calls = 0
    const routes = createSimApiRouteHandlers({
      frameOrigin: () => 'https://sim.example.test',
      trustedHostOrigins: (request) => [new URL(request.url).origin],
      issue: async () => {
        calls += 1
        throw new Error('store down')
      },
    })
    const refused = await routes.launch(launchRequest(body, {}, 'https://foreign.example.test'))
    expect(refused.status).toBe(403)
    expect(calls).toBe(0)
    const thrown = await routes.launch(launchRequest(body))
    expect(thrown.status).toBe(200)
    expect(await thrown.json()).toEqual({ status: 'unavailable', reason: 'service_unavailable' })
    expect(calls).toBe(1)
  })
})
