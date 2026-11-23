import { describe, expect, mock, test } from 'bun:test'
import { Effect, Layer } from 'effect'

import type { RequestAuthorityShape } from '../src/server/effect/request-authority'
import type { WorkspacePrincipalResolution } from '../src/server/workspace-principal'

// The admission helpers live in a server-only module; the test runs them outside a Server Component.
mock.module('server-only', () => ({}))
const { runRequest } = await import('../src/server/effect/boundary')
const { routeFailureResponse } = await import('../src/server/effect/error-catalogue')
const { requestAuthorityLayer } = await import('../src/server/effect/request-authority')
const { requestDatabaseLayer } = await import('../src/server/effect/database')
const { admitWorkspaceRoute } = await import('../src/server/effect/workspace-route')

/**
 * The route admission reads who the caller is and what they may do through the request authority
 * port, in the order the route always checked them: the desktop guard, the principal, the
 * permission. A fake port proves the program asks it, and nothing else decides.
 */

const resolution = {
  principal: { kind: 'user', userId: '00000000-0000-4000-8000-000000000001' },
  clearTemporaryCredential: false,
  sessionRotated: false,
  temporary: false,
} as unknown as WorkspacePrincipalResolution
const workspaceId = '00000000-0000-4000-8000-000000000002'

const fakeAuthority = (
  options: { guardRefusal?: boolean; principal?: boolean; allowed?: boolean } = {}
) => {
  const calls: string[] = []
  const authority: RequestAuthorityShape = {
    guardDesktop: () => {
      calls.push('guard')
      return options.guardRefusal ? new Response(null, { status: 403 }) : null
    },
    resolvePrincipal: async () => {
      calls.push('principal')
      return options.principal === false ? null : resolution
    },
    authorize: async () => {
      calls.push('authorize')
      return { allowed: options.allowed !== false } as never
    },
  }
  return { authority, calls }
}

const admit = (request: Request, authority: RequestAuthorityShape) =>
  runRequest(
    Effect.provide(
      admitWorkspaceRoute(request, 'workspace.read', workspaceId).pipe(
        Effect.as(new Response(null, { status: 204 }))
      ),
      Layer.mergeAll(
        requestAuthorityLayer(authority),
        requestDatabaseLayer(() => ({}) as never)
      )
    ),
    { request, mapping: (error) => routeFailureResponse(error, request) }
  )

describe('request authority port', () => {
  test('admission asks guard, principal, then permission, and answers 204 when all pass', async () => {
    const { authority, calls } = fakeAuthority()
    const response = await admit(new Request('https://adea.example/x'), authority)
    expect(response.status).toBe(204)
    expect(calls).toEqual(['guard', 'principal', 'authorize'])
  })

  test('a guard refusal stops before the principal is resolved', async () => {
    const { authority, calls } = fakeAuthority({ guardRefusal: true })
    const response = await admit(new Request('https://adea.example/x'), authority)
    expect(response.status).toBe(403)
    expect(calls).toEqual(['guard'])
  })

  test('a missing principal is 401 and the permission is never asked', async () => {
    const { authority, calls } = fakeAuthority({ principal: false })
    const response = await admit(new Request('https://adea.example/x'), authority)
    expect(response.status).toBe(401)
    expect(calls).toEqual(['guard', 'principal'])
  })

  test('a denied permission is the same 404 as an unknown workspace', async () => {
    const { authority, calls } = fakeAuthority({ allowed: false })
    const response = await admit(new Request('https://adea.example/x'), authority)
    expect(response.status).toBe(404)
    expect(calls).toEqual(['guard', 'principal', 'authorize'])
  })
})
