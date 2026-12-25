import { describe, expect, test } from 'bun:test'

import {
  routeFailureResponse,
  storeRefusal,
  WorkspaceRouteAgentRevisionConflict,
  WorkspaceRouteCommandFailed,
  WorkspaceRouteForbidden,
  WorkspaceRouteGuardRefused,
  WorkspaceRouteInvalidRequest,
  WorkspaceRouteJsonFailure,
  WorkspaceRouteProjectConflict,
  WorkspaceRoutePortableImportRefused,
  WorkspaceRoutePortableTooLarge,
  WorkspaceRouteRefusal,
  WorkspaceRouteUnauthenticated,
  WorkspaceRouteUnavailable,
} from '../src/server/effect/error-catalogue'
import type { WorkspacePrincipalResolution } from '../src/server/workspace-principal'

/**
 * The shared error catalogue answers every route tag with the status, code and body the route
 * families always gave. A change here is a change to the public API, so each answer is pinned.
 */

const request = new Request('https://adea.example/api/v1/workspaces/x')
const resolution = {
  principal: { kind: 'user', userId: '00000000-0000-4000-8000-000000000001' },
  clearTemporaryCredential: false,
  sessionRotated: false,
  temporary: false,
} as unknown as WorkspacePrincipalResolution

const json = async (response: Response) => ({
  status: response.status,
  body: await response.json(),
  cacheControl: response.headers.get('cache-control'),
})

describe('shared error catalogue', () => {
  test('the shared workspace answers keep their status and body', async () => {
    expect(await json(routeFailureResponse(new WorkspaceRouteUnauthenticated(), request))).toEqual({
      status: 401,
      body: { code: 'workspace_unavailable', message: 'Workspace unavailable' },
      cacheControl: null,
    })
    expect(
      (await json(routeFailureResponse(new WorkspaceRouteUnavailable(), request))).status
    ).toBe(404)
    expect((await json(routeFailureResponse(new WorkspaceRouteForbidden(), request))).status).toBe(
      403
    )
    expect(await json(routeFailureResponse(new WorkspaceRouteInvalidRequest(), request))).toEqual({
      status: 400,
      body: { code: 'invalid_request', message: 'Invalid request' },
      cacheControl: null,
    })
  })

  test('a guard refusal is answered with the guard own response', async () => {
    const guard = new Response(null, { status: 403 })
    expect(routeFailureResponse(new WorkspaceRouteGuardRefused({ response: guard }), request)).toBe(
      guard
    )
  })

  test('a JSON refusal keeps the session it belongs to and its own headers', async () => {
    const response = routeFailureResponse(
      new WorkspaceRouteRefusal({
        resolution,
        status: 409,
        body: { code: 'project_conflict', message: 'taken' },
        headers: { 'cache-control': 'private, no-store' },
      }),
      request
    )
    expect(await json(response)).toEqual({
      status: 409,
      body: { code: 'project_conflict', message: 'taken' },
      cacheControl: 'private, no-store',
    })
  })

  test('a JSON failure without CORS answers the plain body (telemetry)', async () => {
    const response = routeFailureResponse(
      new WorkspaceRouteJsonFailure({
        status: 422,
        body: { error: 'invalid_report' },
        cors: false,
      }),
      request
    )
    expect(await json(response)).toEqual({
      status: 422,
      body: { error: 'invalid_report' },
      cacheControl: null,
    })
  })

  test('the family conflicts keep their codes', async () => {
    expect(
      (await json(routeFailureResponse(new WorkspaceRouteProjectConflict(), request))).body
    ).toEqual({
      code: 'project_conflict',
      message: 'Project id already used with different fields',
    })
    expect(
      await json(routeFailureResponse(new WorkspaceRouteAgentRevisionConflict(), request))
    ).toEqual({
      status: 409,
      body: { code: 'AGENT_REVISION_CONFLICT', message: 'Agent changed; refresh and retry' },
      cacheControl: null,
    })
  })

  test('the portable answers keep their statuses and codes', async () => {
    const tooLarge = await json(
      routeFailureResponse(new WorkspaceRoutePortableTooLarge({ maxBytes: 1024 }), request)
    )
    expect(tooLarge.status).toBe(413)
    expect(tooLarge.body).toEqual({ error: 'too_large', maxBytes: 1024 })
    expect(tooLarge.cacheControl).toBe('private, no-store')
    const cases: [PortableImportRefusal, number, unknown][] = [
      ['invalid_document', 422, { error: 'invalid_document', issues: [] }],
      ['digest_mismatch', 422, { error: 'digest_mismatch', issues: [] }],
      ['unresolved_users', 422, { error: 'unresolved_users', message: 'm' }],
      ['importer_unavailable', 403, { error: 'importer_unavailable' }],
      ['target_exists', 409, { error: 'target_exists' }],
      ['verification_failed', 500, { error: 'verification_failed' }],
    ]
    for (const [code, status, body] of cases) {
      const refused = await json(
        routeFailureResponse(
          new WorkspaceRoutePortableImportRefused({ code, issues: [], message: 'm' }),
          request
        )
      )
      expect({ status: refused.status, body: refused.body }).toEqual({ status, body })
    }
  })

  test('a command failure is answered by the family classifier, never by the catalogue', async () => {
    const classified = routeFailureResponse(
      new WorkspaceRouteCommandFailed({ cause: new Error('boom'), resolution }),
      request,
      (cause) => Response.json({ seen: (cause as Error).message }, { status: 418 })
    )
    expect(await json(classified)).toEqual({
      status: 418,
      body: { seen: 'boom' },
      cacheControl: null,
    })
  })

  test('a temporary database failure is 503 with Retry-After, never a refusal', async () => {
    const lost = Object.assign(new Error('write CONNECTION_CLOSED'), { code: 'CONNECTION_CLOSED' })
    const deadlock = new Error('Failed query', {
      cause: Object.assign(new Error('deadlock detected'), { code: '40P01' }),
    })
    // Reads sent together in one transaction: the one after the failed read can report first.
    const beside = new Error('Failed query', {
      cause: Object.assign(new Error('current transaction is aborted'), { code: '25P02' }),
    })
    for (const cause of [lost, deadlock, beside]) {
      const answer = routeFailureResponse(
        new WorkspaceRouteCommandFailed({ cause, resolution }),
        request,
        () => Response.json({ code: 'invalid_request' }, { status: 400 })
      )
      expect(answer.headers.get('retry-after')).toBe('1')
      expect(await json(answer)).toEqual({
        status: 503,
        body: {
          code: 'temporarily_unavailable',
          message: 'ADEA is unreachable. Try again shortly.',
        },
        cacheControl: 'no-store',
      })
      const own = storeRefusal(() => new WorkspaceRouteUnavailable())(cause)
      expect(routeFailureResponse(own, request).status).toBe(503)
    }
    // A constraint violation is the store's refusal, not an outage.
    const refused = Object.assign(new Error('duplicate key'), { code: '23505' })
    expect(storeRefusal(() => new WorkspaceRouteUnavailable())(refused)).toBeInstanceOf(
      WorkspaceRouteUnavailable
    )
  })

  test('without a classifier a command failure rethrows its cause as a defect', () => {
    const cause = new Error('store down')
    expect(() =>
      routeFailureResponse(new WorkspaceRouteCommandFailed({ cause, resolution }), request)
    ).toThrow(cause)
  })
})

type PortableImportRefusal =
  | 'invalid_document'
  | 'digest_mismatch'
  | 'unresolved_users'
  | 'importer_unavailable'
  | 'target_exists'
  | 'verification_failed'
