import { describe, expect, mock, test } from 'bun:test'
import { Effect, Layer } from 'effect'

// control-plane-scope.ts is server-only; the scope port is loaded on first use, so mock the marker.
mock.module('server-only', () => ({}))
const { runRequest } = await import('../src/server/effect/boundary')
const { routeFailureResponse } = await import('../src/server/effect/error-catalogue')
const { ControlPlaneClient, ControlPlaneScope } =
  await import('../src/server/effect/control-plane-port')
const { provideControlPlaneScope } = await import('../src/server/control-plane-scope')
const { requestDatabaseLayer } = await import('../src/server/effect/database')

/**
 * The Control Plane ports reach a route through the request boundary: the production client is
 * provided for every request, and a test or a caller can replace it for one program.
 */

const request = new Request('https://adea.example/api/v1/x', {
  headers: {
    'x-request-id': 'req_01M82KTPDEBZFYSP80Z6RH5J4D',
    'x-correlation-id': 'trc_01M82KTPDE965QY5TWPVV04V17',
  },
})

describe('control plane ports on the request boundary', () => {
  test('a route reads the production client and correlates its admin hop from the request', async () => {
    const response = await runRequest(
      Effect.gen(function* () {
        const controlPlane = yield* ControlPlaneClient
        const correlation = controlPlane.adminCorrelation(
          request,
          Date.parse('2026-10-07T06:00:00.000Z')
        )
        return Response.json({
          listing: typeof controlPlane.listNodeRuntimeConnections,
          requestId: correlation.requestId,
          traceId: correlation.traceId,
        })
      }),
      { request, mapping: (error) => routeFailureResponse(error, request) }
    )
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      listing: 'function',
      requestId: 'req_01M82KTPDEBZFYSP80Z6RH5J4D',
      traceId: 'trc_01M82KTPDE965QY5TWPVV04V17',
    })
  })

  test('a program can replace the client for itself, and the scope port is provided too', async () => {
    const fake = {
      adminCorrelation: () => ({ requestId: 'fake', traceId: 'fake' }),
      listNodeRuntimeConnections: async () => {
        throw new Error('not called in this test')
      },
    }
    const response = await runRequest(
      provideControlPlaneScope(
        Effect.gen(function* () {
          const controlPlane = yield* ControlPlaneClient
          const scope = yield* ControlPlaneScope
          return Response.json({
            requestId: controlPlane.adminCorrelation(
              request,
              Date.parse('2026-10-07T06:00:00.000Z')
            ).requestId,
            scope: typeof scope.resolveControlPlaneScope,
          })
        })
      ).pipe(
        Effect.provide(Layer.succeed(ControlPlaneClient, fake)),
        Effect.provide(requestDatabaseLayer(() => ({}) as never))
      ),
      { request, mapping: (error) => routeFailureResponse(error, request) }
    )
    expect(await response.json()).toEqual({ requestId: 'fake', scope: 'function' })
  })
})
