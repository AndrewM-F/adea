import assert from 'node:assert/strict'
import test from 'node:test'

import { verifySimHostDeploymentPrerequisites } from './verify-sim-host-deployment-prerequisites.ts'

const environment: Record<string, string> = {
  CLOUDFLARE_API_TOKEN: 'test-token',
  CLOUDFLARE_ACCOUNT_ID: 'aa2dc82d7e02aff12b77800a8201df3f',
  SIM_EXPORT_PREFIX: 'agent-sim/0123abcd',
}

/** One answer the fake Cloudflare API makes: the payload its `result` field carries. */
interface Reply {
  readonly result: unknown
}

/** One request the preflight made, as the test records and asserts on it. */
interface RecordedRequest {
  readonly url: string
  readonly method: string
  readonly authorization: string
}

/** The shapes the preflight sends a request with: one authenticated JSON GET. */
interface GetInit {
  readonly method: string
  readonly headers: Record<string, string>
}

/** The export listings the fake API answers with; each field is overridable per test. */
interface Replies {
  readonly customDomains?: readonly { readonly domain: string }[]
  readonly managedEnabled?: boolean
  readonly engine?: readonly { readonly key: string; readonly size: number }[]
  readonly integrity?: readonly { readonly key: string; readonly size: number }[]
}

function replies({
  customDomains = [],
  managedEnabled = false,
  engine = [{ key: 'agent-sim/0123abcd/engine.js', size: 4_360_982 }],
  integrity = [{ key: 'agent-sim/0123abcd/integrity.json', size: 900 }],
}: Replies = {}): Reply[] {
  return [
    { result: { domains: customDomains } },
    { result: { enabled: managedEnabled } },
    { result: engine },
    { result: integrity },
  ]
}

// The fake answers the fields the preflight reads. Bun's `fetch` type also carries `preconnect`,
// which a fake has no use for, so the queue is asserted to the type the preflight declares.
const fetchQueue = (values: Reply[], requests: RecordedRequest[] = []): typeof fetch =>
  (async (url: string, init: GetInit): Promise<Response> => {
    requests.push({
      url: String(url),
      method: init.method,
      authorization: init.headers.authorization,
    })
    const body = values.shift()!
    return new Response(JSON.stringify({ success: true, ...body }), {
      headers: { 'content-type': 'application/json' },
    })
  }) as typeof fetch

test('passes for a private bucket with a published export, using only authenticated GETs', async () => {
  const requests: RecordedRequest[] = []
  assert.deepEqual(
    await verifySimHostDeploymentPrerequisites(environment, fetchQueue(replies(), requests)),
    { bucketPrivate: true, exportPublished: true }
  )
  assert.equal(requests.length, 4)
  for (const request of requests) {
    assert.equal(request.method, 'GET')
    assert.equal(request.authorization, 'Bearer test-token')
    assert.match(
      request.url,
      /\/accounts\/aa2dc82d7e02aff12b77800a8201df3f\/r2\/buckets\/adea-agent-sim\//
    )
  }
})

test('refuses a bucket with any public access', async () => {
  await assert.rejects(
    verifySimHostDeploymentPrerequisites(
      environment,
      fetchQueue(replies({ customDomains: [{ domain: 'sim.example' }] }))
    ),
    /custom public domain/
  )
  await assert.rejects(
    verifySimHostDeploymentPrerequisites(
      environment,
      fetchQueue(replies({ managedEnabled: true }))
    ),
    /public domain must be disabled/
  )
})

test('refuses an export prefix without its entry or integrity manifest', async () => {
  await assert.rejects(
    verifySimHostDeploymentPrerequisites(environment, fetchQueue(replies({ engine: [] }))),
    /no published engine\.js/
  )
  await assert.rejects(
    verifySimHostDeploymentPrerequisites(
      environment,
      fetchQueue(replies({ integrity: [{ key: 'agent-sim/0123abcd/integrity.json', size: 0 }] }))
    ),
    /no published integrity\.json/
  )
})

test('an answer Cloudflare refused or marked as failed never passes for a private bucket', async () => {
  const answers: [Response, RegExp][] = [
    [new Response('{"success":true,"result":[]}', { status: 403 }), /GET failed \(403\)/],
    [new Response('{"success":false,"result":[]}'), /returned an API error/],
    [new Response('null'), /returned an API error/],
  ]
  for (const [answer, reason] of answers) {
    const refused = (async () => answer.clone()) as unknown as typeof fetch
    await assert.rejects(verifySimHostDeploymentPrerequisites(environment, refused), (error) => {
      assert.match(String(error), reason)
      assert.doesNotMatch(String(error), /test-token/)
      return true
    })
  }
})

test('requires every input and rejects malformed ones before any request', async () => {
  for (const name of Object.keys(environment)) {
    const partial = { ...environment }
    delete partial[name]
    await assert.rejects(
      verifySimHostDeploymentPrerequisites(partial, fetchQueue([])),
      new RegExp(name)
    )
  }
  const requests: RecordedRequest[] = []
  for (const change of [{ CLOUDFLARE_ACCOUNT_ID: 'x' }, { SIM_EXPORT_PREFIX: '../other' }]) {
    await assert.rejects(
      verifySimHostDeploymentPrerequisites({ ...environment, ...change }, fetchQueue([], requests))
    )
  }
  assert.equal(requests.length, 0)
})
