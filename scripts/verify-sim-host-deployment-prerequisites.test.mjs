import assert from 'node:assert/strict'
import test from 'node:test'

import { verifySimHostDeploymentPrerequisites } from './verify-sim-host-deployment-prerequisites.mjs'

const environment = {
  CLOUDFLARE_API_TOKEN: 'test-token',
  CLOUDFLARE_ACCOUNT_ID: 'aa2dc82d7e02aff12b77800a8201df3f',
  SIM_REHEARSAL_HYPERDRIVE_ID: '9a8c286d8b374a8c83cf05534195a53a',
  SIM_REHEARSAL_EXPORT_PREFIX: 'agent-sim/rehearsal-7d',
}

function replies({
  cachingDisabled = true,
  customDomains = [],
  managedEnabled = false,
  objects = [{}],
} = {}) {
  return [
    {
      result: {
        name: 'adea-sim-rehearsal',
        caching: { disabled: cachingDisabled },
        origin: {
          database: 'sim_rehearsal',
          host: 'tokaido.proxy.rlwy.net',
          port: 23573,
          scheme: 'postgresql',
          user: 'sim_host',
        },
      },
    },
    { result: { domains: customDomains } },
    { result: { enabled: managedEnabled } },
    { result: objects },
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
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }

test('requires the dedicated uncached database and a populated R2 prefix with no public aliases', async () => {
  const requests = []
  const result = await verifySimHostDeploymentPrerequisites(
    environment,
    fetchQueue(replies(), requests)
  )
  assert.deepEqual(result, {
    hyperdriveVerified: true,
    bucketPrivate: true,
    exportPrefixPopulated: true,
  })
  assert.equal(requests.length, 4)
  assert(requests.every((request) => request.method === 'GET'))
  assert(requests.every((request) => request.authorization === 'Bearer test-token'))
  assert(!requests.some((request) => request.url.includes('test-token')))
})

test('rejects an unexpected Hyperdrive configuration name and an enabled query cache', async () => {
  await assert.rejects(
    verifySimHostDeploymentPrerequisites(
      environment,
      fetchQueue([{ result: { name: 'adea-production', caching: { disabled: true } } }])
    ),
    /config must be named adea-sim-rehearsal/
  )
  await assert.rejects(
    verifySimHostDeploymentPrerequisites(
      environment,
      fetchQueue(replies({ cachingDisabled: false }))
    ),
    /query caching must be disabled/
  )
  await assert.rejects(
    verifySimHostDeploymentPrerequisites(
      environment,
      fetchQueue([
        {
          result: {
            name: 'adea-sim-rehearsal',
            caching: { disabled: true },
            origin: {
              database: 'sim_rehearsal',
              user: 'sim_host',
              host: 'production.proxy.rlwy.net',
              port: 5432,
              scheme: 'postgresql',
            },
          },
        },
      ])
    ),
    /existing Railway rehearsal PostgreSQL endpoint/
  )
})

test('requires the exact rehearsal database and dedicated host role identities', async () => {
  for (const [database, user, expectedError] of [
    ['adea-sim-rehearsal', 'sim_host', /sim_rehearsal PostgreSQL database/],
    ['adea-production', 'sim_host', /sim_rehearsal PostgreSQL database/],
    ['sim_rehearsal', 'postgres', /least-privilege sim_host/],
  ]) {
    await assert.rejects(
      verifySimHostDeploymentPrerequisites(
        environment,
        fetchQueue([
          {
            result: {
              name: 'adea-sim-rehearsal',
              caching: { disabled: true },
              origin: {
                database,
                user,
                host: 'tokaido.proxy.rlwy.net',
                port: 23573,
                scheme: 'postgresql',
              },
            },
          },
        ])
      ),
      expectedError
    )
  }
})

test('rejects public R2 aliases and an empty export prefix', async () => {
  await assert.rejects(
    verifySimHostDeploymentPrerequisites(
      environment,
      fetchQueue(replies({ customDomains: [{ domain: 'public.example.test' }] }))
    ),
    /no custom public domain/
  )
  await assert.rejects(
    verifySimHostDeploymentPrerequisites(
      environment,
      fetchQueue(replies({ managedEnabled: true }))
    ),
    /managed public domain must be disabled/
  )
  await assert.rejects(
    verifySimHostDeploymentPrerequisites(environment, fetchQueue(replies({ objects: [] }))),
    /export prefix is empty/
  )
})

test('fails closed on API permission and transport failures without printing response bodies', async () => {
  await assert.rejects(
    verifySimHostDeploymentPrerequisites(
      environment,
      async () => new Response('sensitive', { status: 403 })
    ),
    /GET failed \(403\)/
  )
  await assert.rejects(
    verifySimHostDeploymentPrerequisites(environment, async () => {
      throw new Error('network denied')
    }),
    /network denied/
  )
})
