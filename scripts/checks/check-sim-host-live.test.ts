import assert from 'node:assert/strict'
import test from 'node:test'

import { SIM_NATIVE_SHELL_ORIGIN, main, verifySimHostLive } from './check-sim-host-live.ts'

const origin = 'https://agent-sim.adea-ai.workers.dev'
const parent = 'https://octy.ink'

function response(status: number, headers: Record<string, string> = {}, body = ''): Response {
  return new Response(body, { status, headers })
}

test('accepts the exact test frame policy and a denied unauthenticated asset response', async () => {
  const requests: string[] = []
  const replies = [
    response(200, {
      'content-security-policy': `default-src 'self'; frame-ancestors ${parent} ${SIM_NATIVE_SHELL_ORIGIN}`,
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
    }),
    response(401, { 'cache-control': 'private, no-store' }),
  ]
  await verifySimHostLive(origin, parent, async (url) => {
    requests.push(String(url))
    return replies.shift() as Response
  })
  assert.deepEqual(requests, [`${origin}/frame`, `${origin}/assets/agent-sim/engine.js`])
})

test('rejects a frame policy that allows an extra or wildcard parent', async () => {
  await assert.rejects(
    verifySimHostLive(origin, parent, async () =>
      response(200, {
        'content-security-policy': `frame-ancestors ${parent} https://unexpected.example.test`,
        'referrer-policy': 'no-referrer',
        'x-content-type-options': 'nosniff',
      })
    )
  )
  await assert.rejects(
    verifySimHostLive(origin, parent, async () =>
      response(200, {
        'content-security-policy': 'frame-ancestors *',
        'referrer-policy': 'no-referrer',
        'x-content-type-options': 'nosniff',
      })
    )
  )
})

test('rejects public asset access and missing cache controls', async () => {
  await assert.rejects(
    verifySimHostLive(origin, parent, async (url) =>
      String(url).endsWith('/frame')
        ? response(200, {
            'content-security-policy': `frame-ancestors ${parent} ${SIM_NATIVE_SHELL_ORIGIN}`,
            'referrer-policy': 'no-referrer',
            'x-content-type-options': 'nosniff',
          })
        : response(200, { 'cache-control': 'public' }, 'private bytes')
    )
  )
})

const noRequest = async () => assert.fail('no request is made for a bad origin')

test('rejects a non-HTTPS or non-canonical origin before any request', async () => {
  await assert.rejects(
    verifySimHostLive('http://agent-sim.example.test', parent, noRequest),
    /SIM_ORIGIN/
  )
  await assert.rejects(
    verifySimHostLive(origin, `${parent}/path`, noRequest),
    /EXPECTED_PARENT_ORIGIN/
  )
})

test('the command names its usage and makes no request without both origins', async () => {
  await assert.rejects(main([], noRequest), /usage: node scripts\/checks\/check-sim-host-live\.ts/)
  await assert.rejects(main([origin], noRequest), /SIM_ORIGIN EXPECTED_PARENT_ORIGIN/)
})

test('the command reports the live frame only after both checks pass', async () => {
  const logged: string[] = []
  const live = async (url: URL) =>
    String(url).endsWith('/frame')
      ? response(200, {
          'content-security-policy': `frame-ancestors ${parent} ${SIM_NATIVE_SHELL_ORIGIN}`,
          'referrer-policy': 'no-referrer',
          'x-content-type-options': 'nosniff',
        })
      : response(401, { 'cache-control': 'private, no-store' })
  await main([origin, parent], live, (line) => logged.push(line))
  assert.deepEqual(logged, ['Hosted frame is live; unauthenticated engine access is denied.'])

  logged.length = 0
  await assert.rejects(
    main(
      [origin, parent],
      async () => response(503),
      (line) => logged.push(line)
    )
  )
  assert.deepEqual(logged, [])
})
