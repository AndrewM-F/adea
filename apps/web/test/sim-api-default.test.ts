import { afterEach, expect, test } from 'bun:test'
import { familyProblems } from './contracts/route-families-encoded'
import { createSimLaunchService } from '../src/server/sim-launch-service'
import { createSimApiRouteHandlers, simConfiguration, simLaunch } from '../src/server/sim-api'
import { registerRequestCleanup } from '../src/server/request-scope'
import { desktopTrustedOrigins } from '../src/server/desktop-workspace'

// Production loads its database-backed issuer only after the HTTP boundary admits a valid request.
// These tests pin the unconfigured default and exercise the same route boundary with disposable authority.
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
const launch = (value: unknown, origin = app) =>
  new Request(`${app}/api/sim/launch`, {
    method: 'POST',
    headers: { origin, 'content-type': 'application/json' },
    body: JSON.stringify(value),
  })
const configuration = () => simConfiguration(new Request(`${app}/api/sim/config`))

function disposableRoutes(entitled: boolean) {
  const issued: { code: string; workspaceId: string }[] = []
  let issueCalls = 0
  const issue = createSimLaunchService({
    frameOrigin: process.env.ADEA_SIM_ORIGIN,
    ports: {
      resolvePrincipal: () => ({ userId: 'fixture-user' }),
      authorizeWorkspace: (_principal, action, workspaceId) =>
        action === 'workspace.read' && workspaceId === 'workspace-one',
      policy: () => (entitled ? 'entitled' : 'not_entitled'),
    },
    createStore: (workspaceId) => ({
      issue: (code) => {
        issued.push({ code, workspaceId })
      },
      redeem: () => ({ ok: false as const, reason: 'unknown' as const }),
    }),
  })
  const routes = createSimApiRouteHandlers({
    frameOrigin: () => process.env.ADEA_SIM_ORIGIN,
    trustedHostOrigins: (request) => [new URL(request.url).origin],
    issue: (request, payload) => {
      issueCalls += 1
      return issue(request, payload)
    },
  })
  return { routes, issued, issueCalls: () => issueCalls }
}

afterEach(() => {
  if (savedOrigin === undefined) delete process.env.ADEA_SIM_ORIGIN
  else process.env.ADEA_SIM_ORIGIN = savedOrigin
  if (savedDesktopOrigins === undefined) delete process.env.DESKTOP_AUTH_TRUSTED_ORIGINS
  else process.env.DESKTOP_AUTH_TRUSTED_ORIGINS = savedDesktopOrigins
})

test('without ADEA_SIM_ORIGIN the production launch is not configured and issues no grant', async () => {
  delete process.env.ADEA_SIM_ORIGIN
  expect(await (await configuration()).json()).toEqual({
    frameOrigin: null,
    allowLoopbackHttp: false,
  })
  const response = await simLaunch(launch(body))
  expect(response.status).toBe(200)
  expect(await response.json()).toEqual({ status: 'unavailable', reason: 'not_configured' })
})

test('a configured origin and readable workspace without an allowlist grant issue nothing', async () => {
  process.env.ADEA_SIM_ORIGIN = 'https://sim.example.test'
  const configured: unknown = await (await configuration()).json()
  expect(familyProblems('simConfiguration', configured)).toEqual([])
  expect(configured).toEqual({
    frameOrigin: 'https://sim.example.test',
    allowLoopbackHttp: false,
  })
  const { routes, issued } = disposableRoutes(false)
  const response = await routes.launch(launch(body))
  expect(await response.json()).toEqual({ status: 'denied', reason: 'not_entitled' })
  expect(issued).toEqual([])
})

test('the route uses an injected disposable authority and issues only after entitlement checks', async () => {
  process.env.ADEA_SIM_ORIGIN = 'https://sim.example.test'
  const { routes, issued } = disposableRoutes(true)
  const response = await routes.launch(launch(body))
  const result = await response.json()
  expect(familyProblems('simLaunch', result)).toEqual([])
  expect(result).toMatchObject({
    status: 'granted',
    frameOrigin: 'https://sim.example.test',
    surface: 'hq',
  })
  expect(issued).toHaveLength(1)
  expect(issued[0]?.workspaceId).toBe('workspace-one')
  expect(issued[0]?.code).toBe((result as { code: string }).code)
})

test('an insecure sim origin is not configured, and a foreign caller is refused before anything else', async () => {
  process.env.ADEA_SIM_ORIGIN = 'http://sim.example.test'
  expect(await (await configuration()).json()).toEqual({
    frameOrigin: null,
    allowLoopbackHttp: false,
  })
  const { routes, issued, issueCalls } = disposableRoutes(true)
  const unavailable = await routes.launch(launch(body))
  expect(await unavailable.json()).toEqual({ status: 'unavailable', reason: 'not_configured' })
  expect(issued).toEqual([])
  expect(issueCalls()).toBe(0)
  const foreign = await simLaunch(launch(body, 'https://foreign.example.test'))
  expect(foreign.status).toBe(403)
  expect(await foreign.json()).toEqual({ status: 'denied', reason: 'unauthenticated' })
})

test('a malformed launch body is rejected before invoking the injected issuer', async () => {
  process.env.ADEA_SIM_ORIGIN = 'https://sim.example.test'
  const { routes, issued, issueCalls } = disposableRoutes(true)
  const response = await routes.launch(launch({ ...body, surface: 'lobby' }))
  expect(response.status).toBe(400)
  expect(await response.json()).toEqual({ status: 'invalid_request' })
  expect(issued).toEqual([])
  expect(issueCalls()).toBe(0)
})

test('an untrusted caller is rejected before the route invokes its issuer', async () => {
  process.env.ADEA_SIM_ORIGIN = 'https://sim.example.test'
  const { routes, issued, issueCalls } = disposableRoutes(true)
  const response = await routes.launch(launch(body, 'https://attacker.example'))
  expect(response.status).toBe(403)
  expect(await response.json()).toEqual({ status: 'denied', reason: 'unauthenticated' })
  expect(issued).toEqual([])
  expect(issueCalls()).toBe(0)
})

test('the launch boundary rejects an untrusted loopback origin and authenticates the shell origin', async () => {
  const shellOrigin = 'http://127.0.0.1:4789'
  const otherOrigin = 'http://127.0.0.1:3000'
  process.env.DESKTOP_AUTH_TRUSTED_ORIGINS = shellOrigin
  process.env.ADEA_SIM_ORIGIN = 'https://sim.example.test'

  expect(desktopTrustedOrigins()).toContain(shellOrigin)
  expect(desktopTrustedOrigins()).not.toContain(otherOrigin)
  const issued: string[] = []
  let issuerCalls = 0
  const issue = createSimLaunchService({
    frameOrigin: process.env.ADEA_SIM_ORIGIN,
    ports: {
      resolvePrincipal: () => null,
      authorizeWorkspace: () => true,
      policy: () => 'entitled',
    },
    createStore: () => ({
      issue: (code) => issued.push(code),
      redeem: () => ({ ok: false as const, reason: 'unknown' as const }),
    }),
  })
  const routes = createSimApiRouteHandlers({
    frameOrigin: () => process.env.ADEA_SIM_ORIGIN,
    trustedHostOrigins: (request) => [new URL(request.url).origin, ...desktopTrustedOrigins()],
    issue: (request, payload) => {
      issuerCalls += 1
      return issue(request, payload)
    },
  })

  const other = await routes.launch(launch(body, otherOrigin))
  expect(other.status).toBe(403)
  expect(issuerCalls).toBe(0)
  const shell = await routes.launch(launch(body, shellOrigin))
  expect(await shell.json()).toEqual({ status: 'denied', reason: 'unauthenticated' })
  expect(issuerCalls).toBe(1)
  expect(issued).toEqual([])
})

test('launch request resources are closed after successful and failed issuance', async () => {
  process.env.ADEA_SIM_ORIGIN = 'https://sim.example.test'
  const closed: string[] = []
  const routes = createSimApiRouteHandlers({
    frameOrigin: () => process.env.ADEA_SIM_ORIGIN,
    trustedHostOrigins: (request) => [new URL(request.url).origin],
    issue: async (_request, payload) => {
      const workspaceId = (payload as { workspaceId: string }).workspaceId
      registerRequestCleanup(() => closed.push(workspaceId))
      if (workspaceId === 'workspace-failure') throw new Error('fixture failure')
      return {
        status: 'granted',
        code: 'disposable-code',
        expiresAt: '2026-10-28T00:01:00.000Z',
        surface: 'hq',
        frameOrigin: 'https://sim.example.test',
      }
    },
  })

  const success = await routes.launch(launch(body))
  expect((await success.json()).status).toBe('granted')
  expect(closed).toEqual(['workspace-one'])

  const failure = await routes.launch(launch({ ...body, workspaceId: 'workspace-failure' }))
  expect(await failure.json()).toEqual({ status: 'unavailable', reason: 'service_unavailable' })
  expect(closed).toEqual(['workspace-one', 'workspace-failure'])
})
