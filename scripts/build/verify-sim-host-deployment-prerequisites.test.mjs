import assert from 'node:assert/strict'
import test from 'node:test'

import { verifySimHostDeploymentPrerequisites } from './verify-sim-host-deployment-prerequisites.mjs'

const environment = {
  CLOUDFLARE_API_TOKEN: 'test-token',
  CLOUDFLARE_ACCOUNT_ID: 'aa2dc82d7e02aff12b77800a8201df3f',
  SIM_EXPORT_PREFIX: 'agent-sim/0123abcd',
}

function replies({
  customDomains = [],
  managedEnabled = false,
  engine = [{ key: 'agent-sim/0123abcd/engine.js', size: 4_360_982 }],
  integrity = [{ key: 'agent-sim/0123abcd/integrity.json', size: 900 }],
} = {}) {
  return [
    { result: { domains: customDomains } },
    { result: { enabled: managedEnabled } },
    { result: engine },
    { result: integrity },
  ]
}

const fetchQueue =
  (values, requests = []) =>
  async (url, init) => {
    requests.push({
      url: String(url),
      method: init.method,
      authorization: init.headers.authorization,
    })
    const body = values.shift()
    return new Response(JSON.stringify({ success: true, ...body }), {
      headers: { 'content-type': 'application/json' },
    })
  }

test('passes for a private bucket with a published export, using only authenticated GETs', async () => {
  const requests = []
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

test('requires every input and rejects malformed ones before any request', async () => {
  for (const name of Object.keys(environment)) {
    const partial = { ...environment }
    delete partial[name]
    await assert.rejects(
      verifySimHostDeploymentPrerequisites(partial, fetchQueue([])),
      new RegExp(name)
    )
  }
  const requests = []
  for (const change of [{ CLOUDFLARE_ACCOUNT_ID: 'x' }, { SIM_EXPORT_PREFIX: '../other' }]) {
    await assert.rejects(
      verifySimHostDeploymentPrerequisites({ ...environment, ...change }, fetchQueue([], requests))
    )
  }
  assert.equal(requests.length, 0)
})
