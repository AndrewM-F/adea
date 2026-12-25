import { afterEach, beforeEach, describe, expect, jest, spyOn, test } from 'bun:test'

import { commandEnvelope, postControlPlane, readEnvelope } from '../src/server/control-plane-client'
import { captureWorkerBindings } from '../src/server/worker-bindings'

const requestId = 'req_01JABCDEF0123456789ABCDEFG'
const traceId = 'trc_01JABCDEF0123456789ABCDEFG'
const credential = {
  token: 'inert-test-service-credential',
  workspaceId: 'wsp_01JABCDEF0123456789ABCDEFG',
}
const path = '/v1/device-sync/usage'
const operation = 'device-sync.usage'
let logged: string[] = []
let restoreLog: () => void
beforeEach(() => {
  logged = []
  const log = spyOn(console, 'warn').mockImplementation((line) => logged.push(String(line)))
  restoreLog = () => log.mockRestore()
})
afterEach(() => restoreLog())
const request = () =>
  readEnvelope(credential, { requestId, traceId }, operation, {}, Date.UTC(2026, 9, 7))
const response = () => ({
  contractVersion: { major: 4, minor: 0 },
  requestId,
  correlation: { traceId },
  data: { usedBytes: 0, quotaBytes: 1024 },
})

function hop(answer: () => Response, origin = 'https://control-plane.example') {
  return {
    environment: { CONTROL_PLANE_ORIGIN: origin, NODE_ENV: 'production' },
    fetch: (async () => answer()) as typeof fetch,
    resolveControlPlaneScope: async () => credential,
  }
}

describe('published SDK administration boundary', () => {
  test('emits contract 4 for both reads and commands without changing scope', async () => {
    expect(request().contractVersion).toEqual({ major: 4, minor: 0 })
    const command = await commandEnvelope(
      credential,
      { requestId, traceId },
      {
        operation: 'device-sync.object.upload',
        idempotencyKey: 'test-cp4',
        payload: {},
        now: Date.UTC(2026, 9, 7),
      }
    )
    expect(command.contractVersion).toEqual({ major: 4, minor: 0 })
    expect(command.workspaceId).toBe(credential.workspaceId)
  })
  test('carries request and trace identity with a bounded, nonredirecting service hop', async () => {
    let sent: RequestInit | undefined
    const dependencies = hop(() => Response.json(response()))
    dependencies.fetch = (async (_url, init) => {
      sent = init
      return Response.json(response())
    }) as typeof fetch
    expect(await postControlPlane(credential, path, request(), dependencies, operation)).toEqual({
      usedBytes: 0,
      quotaBytes: 1024,
    })
    expect(new Headers(sent?.headers).get('x-correlation-id')).toBe(traceId)
    expect(new Headers(sent?.headers).get('x-request-id')).toBe(requestId)
    // Workers refuse `redirect: 'error'`; the hop asks for 'manual' and refuses a 3xx itself.
    expect(sent?.redirect).toBe('manual')
    expect(sent?.signal).toBeInstanceOf(AbortSignal)
  })

  test('refuses a redirect from the Control Plane instead of following it', async () => {
    for (const status of [301, 302, 307, 308]) {
      await expect(
        postControlPlane(
          credential,
          path,
          request(),
          hop(
            () =>
              new Response(null, { status, headers: { location: 'https://elsewhere.example/' } })
          ),
          operation
        )
      ).rejects.toMatchObject({ code: 'CONTROL_PLANE_UNAVAILABLE', status: 503 })
    }
  })

  test('calls the platform fetch as a plain function, never as a method of the SDK client', async () => {
    const dependencies = hop(() => Response.json(response()))
    // Like Workers' global fetch: "Illegal invocation" for any receiver but none or globalThis.
    dependencies.fetch = async function (this: unknown) {
      if (this !== undefined && this !== globalThis) throw new TypeError('Illegal invocation')
      return Response.json(response())
    } as typeof fetch
    expect(await postControlPlane(credential, path, request(), dependencies, operation)).toEqual({
      usedBytes: 0,
      quotaBytes: 1024,
    })
  })

  test('rejects incompatible, malformed, and miscorrelated success responses', async () => {
    for (const invalid of [
      { ...response(), contractVersion: { major: 3, minor: 0 } },
      { ...response(), contractVersion: { major: 99, minor: 0 } },
      { ...response(), data: { usedBytes: 'not-a-number', quotaBytes: 1024 } },
      { ...response(), requestId: 'req_01JABCDEF0123456789ABCDEFH' },
      { ...response(), correlation: { traceId: 'trc_01JABCDEF0123456789ABCDEFH' } },
    ]) {
      await expect(
        postControlPlane(
          credential,
          path,
          request(),
          hop(() => Response.json(invalid)),
          operation
        )
      ).rejects.toMatchObject({ code: 'CONTROL_PLANE_UNAVAILABLE', status: 503 })
    }
  })

  test('rejects foreign scopes, wrong operations and insecure origins before sending', async () => {
    let calls = 0
    const dependencies = hop(() => {
      calls += 1
      return Response.json(response())
    })
    for (const body of [
      { ...request(), workspaceId: 'wsp_01JABCDEF0123456789ABCDEFH' },
      { ...request(), operation: 'device-sync.log' },
      { ...request(), caller: { servicePrincipalId: 'svc_other' } },
      { ...request(), parameters: { privatePath: '/private/path' } },
    ]) {
      await expect(
        postControlPlane(credential, path, body, dependencies, operation)
      ).rejects.toMatchObject({ code: 'CONTROL_PLANE_UNAVAILABLE' })
    }
    for (const origin of [
      'http://remote.example',
      'https://user:password@control-plane.example',
      'https://control-plane.example/other-service',
    ]) {
      await expect(
        postControlPlane(
          credential,
          path,
          request(),
          { ...dependencies, environment: { CONTROL_PLANE_ORIGIN: origin } },
          operation
        )
      ).rejects.toMatchObject({ code: 'CONTROL_PLANE_UNAVAILABLE' })
    }
    expect(calls).toBe(0)
  })

  test('reaches a private origin through the CONTROL_PLANE_API binding, and only with it', async () => {
    const privateOrigin = 'http://control-plane.railway.internal:8080'
    const sent: string[] = []
    const { fetch: _injected, ...dependencies } = hop(
      () => Response.json(response()),
      privateOrigin
    )
    try {
      // Without the binding the private origin is refused before anything is sent.
      captureWorkerBindings(undefined)
      await expect(
        postControlPlane(credential, path, request(), dependencies, operation)
      ).rejects.toMatchObject({ code: 'CONTROL_PLANE_UNAVAILABLE' })

      captureWorkerBindings({
        CONTROL_PLANE_API: {
          async fetch(this: unknown, input: RequestInfo | URL, init?: RequestInit) {
            if (this === undefined) throw new TypeError('Illegal invocation')
            sent.push(String(input))
            expect(init?.redirect).toBe('manual')
            return Response.json(response())
          },
        },
      })
      expect(await postControlPlane(credential, path, request(), dependencies, operation)).toEqual({
        usedBytes: 0,
        quotaBytes: 1024,
      })
      expect(sent).toEqual([`${privateOrigin}${path}`])
    } finally {
      captureWorkerBindings(undefined)
    }
  })

  test('refuses a secret-bearing response without logging its validation details', async () => {
    const secret = 'inert-secret-canary-never-return'
    const body = {
      ...response(),
      data: { usedBytes: 0, quotaBytes: 1024, secret },
    }
    await expect(
      postControlPlane(
        credential,
        path,
        request(),
        hop(() => Response.json(body)),
        operation
      )
    ).rejects.toMatchObject({ code: 'CONTROL_PLANE_UNAVAILABLE' })
    expect(logged.join(' ')).not.toContain(secret)
    expect(logged.join(' ')).not.toContain(credential.token)
  })

  test('normalizes authentication, transport, and deadline failures without upstream text', async () => {
    const secret = 'inert-rejection-canary-never-return'
    const rejected = {
      ...response(),
      data: undefined,
      error: {
        class: 'authentication',
        code: 'SERVICE_CREDENTIAL_REVOKED',
        message: secret,
        retryable: false,
        source: 'auth',
      },
    }
    const dependencies = hop(() => Response.json(rejected, { status: 401 }))
    await expect(
      postControlPlane(credential, path, request(), dependencies, operation)
    ).rejects.toMatchObject({
      code: 'CONTROL_PLANE_UNAVAILABLE',
      message: 'Control Plane is unavailable',
      status: 503,
    })
    for (const failure of [new Error(secret), new DOMException(secret, 'TimeoutError')]) {
      dependencies.fetch = (async () => {
        throw failure
      }) as typeof fetch
      await expect(
        postControlPlane(credential, path, request(), dependencies, operation)
      ).rejects.toMatchObject({
        code: 'CONTROL_PLANE_UNAVAILABLE',
        message: 'Control Plane is unavailable',
        status: 503,
      })
    }
    expect(logged.join(' ')).not.toContain(secret)
    expect(logged.join(' ')).not.toContain(credential.token)
  })

  test('refuses a major-3 error instead of forwarding its otherwise valid rejection', async () => {
    const rejected = {
      ...response(),
      contractVersion: { major: 3, minor: 0 },
      data: undefined,
      error: {
        class: 'authorization',
        code: 'RUNTIME_NODE_FORBIDDEN',
        message: 'inert-legacy-error',
        retryable: false,
        source: 'policy',
      },
    }
    await expect(
      postControlPlane(
        credential,
        path,
        request(),
        hop(() => Response.json(rejected, { status: 403 })),
        operation
      )
    ).rejects.toMatchObject({ code: 'CONTROL_PLANE_UNAVAILABLE', status: 503 })
    await expect(
      postControlPlane(
        credential,
        path,
        request(),
        hop(() =>
          Response.json({ ...rejected, contractVersion: { major: 4, minor: 0 } }, { status: 403 })
        ),
        operation
      )
    ).rejects.toMatchObject({ code: 'RUNTIME_NODE_FORBIDDEN', status: 403 })
    expect(logged.join(' ')).not.toContain('inert-legacy-error')
  })

  test('aborts a stalled service request at the configured deadline', async () => {
    let aborted = false
    const dependencies = hop(() => Response.json(response()))
    dependencies.fetch = ((_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          aborted = true
          reject(init.signal?.reason)
        })
      })) as typeof fetch
    jest.useFakeTimers()
    try {
      const outcome = postControlPlane(credential, path, request(), dependencies, operation).catch(
        (error: unknown) => error
      )
      await jest.advanceTimersByTimeAsync(4_999)
      expect(aborted).toBe(false)
      await jest.advanceTimersByTimeAsync(1)
      expect(await outcome).toMatchObject({ code: 'CONTROL_PLANE_UNAVAILABLE', status: 503 })
      expect(aborted).toBe(true)
    } finally {
      jest.useRealTimers()
    }
  })
})
