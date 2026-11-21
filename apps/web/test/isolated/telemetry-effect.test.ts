// Pins the scene-performance telemetry route (POST /api/telemetry/scene-performance) before and
// after its move onto the Effect request boundary. Every status and body below is current behavior.
import { afterEach, beforeAll, describe, expect, mock, test } from 'bun:test'

// The route module imports @tanstack/solid-router, whose module scope needs a DOM. The route only
// uses createFileRoute to declare its handlers, so the stub returns the declaration unchanged.
mock.module('@tanstack/solid-router', () => ({
  createFileRoute: () => (options: unknown) => ({ options }),
}))

type Handler = (context: { request: Request }) => Promise<Response>
let post: Handler

beforeAll(async () => {
  const route =
    (await import('../../src/start/routes/api/telemetry/scene-performance')) as unknown as {
      Route: { options: { server: { handlers: { POST: Handler } } } }
    }
  post = route.Route.options.server.handlers.POST
})

const url = 'https://adea.test/api/telemetry/scene-performance'
const report = {
  version: 1,
  event: 'load',
  scene: 'hq',
  path: '/workspace/hq',
  navigation: { id: 'nav-1', type: 'navigate', startTime: 12 },
  milestones: { phasesMs: { boot: 4 } },
  network: { requests: 2, transferBytes: 300 },
  runtime: { sampleWindowMs: 1000, frames: 60 },
  device: { tier: 'high', mobile: false, devicePixelRatio: 2 },
}

function postRequest(body: BodyInit, headers: Record<string, string> = {}) {
  return new Request(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body,
  })
}

const logged: string[] = []
const originalInfo = console.info
afterEach(() => {
  console.info = originalInfo
  logged.length = 0
})
function captureInfo() {
  console.info = (...args: unknown[]) => {
    logged.push(args.map(String).join(' '))
  }
}

describe('scene performance telemetry route', () => {
  test('a valid same-origin report answers 204 with no-store and logs only the envelope', async () => {
    captureInfo()
    const response = await post({
      request: postRequest(JSON.stringify(report), { origin: new URL(url).origin }),
    })
    expect(response.status).toBe(204)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(await response.text()).toBe('')
    expect(logged).toHaveLength(1)
    expect(logged[0]?.startsWith('[scene-telemetry] ')).toBe(true)
    const envelope = JSON.parse(logged[0]!.slice('[scene-telemetry] '.length)) as {
      receivedAt: string
      report: { scene: string; navigation: { id: string } }
    }
    expect(envelope.report).toEqual(report)
    expect(Number.isNaN(Date.parse(envelope.receivedAt))).toBe(false)
  })

  test('a same-origin fetch metadata header is admitted; a cross-site one is refused with 403', async () => {
    captureInfo()
    const admitted = await post({
      request: postRequest(JSON.stringify(report), { 'sec-fetch-site': 'same-origin' }),
    })
    expect(admitted.status).toBe(204)
    const refused = await post({
      request: postRequest(JSON.stringify(report), {
        'sec-fetch-site': 'cross-site',
        origin: new URL(url).origin,
      }),
    })
    expect(refused.status).toBe(403)
    expect(refused.headers.get('content-type')).toBe('application/json;charset=utf-8')
    expect(await refused.json()).toEqual({ error: 'origin_not_allowed' })
    expect(logged).toHaveLength(1)
  })

  test('without fetch metadata, a foreign Origin is refused with 403 and an absent Origin is admitted', async () => {
    captureInfo()
    const foreign = await post({
      request: postRequest(JSON.stringify(report), { origin: 'https://attacker.example' }),
    })
    expect(foreign.status).toBe(403)
    expect(await foreign.json()).toEqual({ error: 'origin_not_allowed' })
    const bare = await post({ request: postRequest(JSON.stringify(report)) })
    expect(bare.status).toBe(204)
    expect(logged).toHaveLength(1)
  })

  test('a body that is not JSON answers 400 invalid_json', async () => {
    captureInfo()
    const response = await post({ request: postRequest('{not json') })
    expect(response.status).toBe(400)
    expect(response.headers.get('content-type')).toBe('application/json;charset=utf-8')
    expect(await response.json()).toEqual({ error: 'invalid_json' })
    expect(logged).toEqual([])
  })

  test('a declared Content-Length over the limit answers 413 payload_too_large', async () => {
    captureInfo()
    const response = await post({
      request: postRequest(JSON.stringify(report), { 'content-length': String(64 * 1024 + 1) }),
    })
    expect(response.status).toBe(413)
    expect(await response.json()).toEqual({ error: 'payload_too_large' })
    expect(logged).toEqual([])
  })

  test('an understated Content-Length with a streamed body over the limit answers 413', async () => {
    captureInfo()
    const big = JSON.stringify({ ...report, scene: 'x'.repeat(70 * 1024) })
    const response = await post({
      request: postRequest(big, { 'content-length': '10' }),
    })
    expect(response.status).toBe(413)
    expect(await response.json()).toEqual({ error: 'payload_too_large' })
    expect(logged).toEqual([])
  })

  test('a JSON body that is not a valid report answers 422 invalid_report', async () => {
    captureInfo()
    const response = await post({
      request: postRequest(JSON.stringify({ ...report, version: 2 })),
    })
    expect(response.status).toBe(422)
    expect(await response.json()).toEqual({ error: 'invalid_report' })
    const literal = await post({ request: postRequest('null') })
    expect(literal.status).toBe(422)
    expect(await literal.json()).toEqual({ error: 'invalid_report' })
    expect(logged).toEqual([])
  })
})
