import { afterEach, describe, expect, test } from 'bun:test'

import {
  controlPlaneFetch,
  controlPlaneOriginAllowed,
  controlPlaneSdkBaseUrl,
} from '../src/server/control-plane-transport'
import { captureWorkerBindings } from '../src/server/worker-bindings'

const privateOrigin = 'http://control-plane.railway.internal:8080'
const production = { NODE_ENV: 'production' }

function recordingBinding(calls: string[]) {
  return {
    // A method, like a Workers binding: it needs its receiver.
    async fetch(this: unknown, input: RequestInfo | URL) {
      if (this === undefined) throw new TypeError('Illegal invocation')
      calls.push(input instanceof Request ? input.url : String(input))
      return new Response('via binding')
    },
  } as unknown as { fetch: typeof fetch }
}

afterEach(() => captureWorkerBindings(undefined))

describe('Control Plane transport', () => {
  test('production accepts HTTPS, and private HTTP only when the binding can carry it', () => {
    expect(controlPlaneOriginAllowed(new URL('https://cp.example'), production)).toBe(true)
    expect(controlPlaneOriginAllowed(new URL(privateOrigin), production)).toBe(false)
    expect(controlPlaneOriginAllowed(new URL('http://cp.example'), production)).toBe(false)

    captureWorkerBindings({ CONTROL_PLANE_API: recordingBinding([]) })
    expect(controlPlaneOriginAllowed(new URL(privateOrigin), production)).toBe(true)
    expect(controlPlaneOriginAllowed(new URL('https://cp.example'), production)).toBe(true)
    // The binding never makes a public plain-HTTP origin acceptable.
    expect(controlPlaneOriginAllowed(new URL('http://cp.example'), production)).toBe(false)
    expect(controlPlaneOriginAllowed(new URL('http://railway.internal.example'), production)).toBe(
      false
    )
    expect(controlPlaneOriginAllowed(new URL('ftp://cp.railway.internal'), production)).toBe(false)
  })

  test('outside production the origin rule is unchanged', () => {
    expect(controlPlaneOriginAllowed(new URL('http://127.0.0.1:9'), {})).toBe(true)
    expect(controlPlaneOriginAllowed(new URL(privateOrigin), {})).toBe(true)
  })

  test('sends private hosts through the binding as plain HTTP and everything else to fetch', async () => {
    const viaBinding: string[] = []
    const viaFallback: string[] = []
    const fallback = (async (input: RequestInfo | URL) => {
      viaFallback.push(String(input))
      return new Response('via fallback')
    }) as typeof fetch
    captureWorkerBindings({ CONTROL_PLANE_API: recordingBinding(viaBinding) })
    const send = controlPlaneFetch(fallback)

    expect(await (await send(new URL('/v1/x', privateOrigin))).text()).toBe('via binding')
    expect(
      await (await send(new URL('https://control-plane.railway.internal:8080/v1/y'))).text()
    ).toBe('via binding')
    await send(new Request('https://control-plane.railway.internal:8080/v1/z', { method: 'POST' }))
    expect(viaBinding).toEqual([
      'http://control-plane.railway.internal:8080/v1/x',
      'http://control-plane.railway.internal:8080/v1/y',
      'http://control-plane.railway.internal:8080/v1/z',
    ])

    expect(await (await send('https://cp.example/v1/x')).text()).toBe('via fallback')
    expect(viaFallback).toEqual(['https://cp.example/v1/x'])
  })

  test('without the binding every request takes the fallback', async () => {
    const viaFallback: string[] = []
    const send = controlPlaneFetch((async (input: RequestInfo | URL) => {
      viaFallback.push(String(input))
      return new Response('via fallback')
    }) as typeof fetch)
    await send(new URL('/v1/x', privateOrigin))
    expect(viaFallback).toEqual(['http://control-plane.railway.internal:8080/v1/x'])
  })

  test('presents a carried private origin to the SDK as HTTPS and leaves the rest alone', () => {
    expect(controlPlaneSdkBaseUrl(new URL(privateOrigin)).href).toBe(`${privateOrigin}/`)
    captureWorkerBindings({ CONTROL_PLANE_API: recordingBinding([]) })
    expect(controlPlaneSdkBaseUrl(new URL(privateOrigin)).href).toBe(
      'https://control-plane.railway.internal:8080/'
    )
    expect(controlPlaneSdkBaseUrl(new URL('https://cp.example')).href).toBe('https://cp.example/')
    expect(controlPlaneSdkBaseUrl(new URL('http://cp.example')).href).toBe('http://cp.example/')
  })
})
