import assert from 'node:assert/strict'
import test from 'node:test'

import { verifySimHostDeploymentPrerequisites } from './verify-sim-host-deployment-prerequisites.mjs'

const environment = {
  CLOUDFLARE_API_TOKEN: 'test-token',
  CLOUDFLARE_ACCOUNT_ID: 'aa2dc82d7e02aff12b77800a8201df3f',
  SIM_REHEARSAL_HYPERDRIVE_ID: 'cccccccccccccccccccccccccccccccc',
  SIM_REHEARSAL_APP_HYPERDRIVE_ID: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  SIM_REHEARSAL_AUTH_HYPERDRIVE_ID: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
  SIM_REHEARSAL_EXPORT_PREFIX: 'agent-sim/rehearsal-7d',
}

function replies({
  cachingDisabled = true,
  customDomains = [],
  managedEnabled = false,
  objects = [
    { key: 'agent-sim/rehearsal-7d/engine.js', size: 1168 },
    { key: 'agent-sim/rehearsal-7d/engine.json', size: 64 },
    { key: 'agent-sim/rehearsal-7d/provenance.json', size: 572 },
  ],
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
    {
      result: {
        name: 'adea-sim-rehearsal-app',
        caching: { disabled: true },
        origin: {
          database: 'sim_rehearsal',
          host: 'tokaido.proxy.rlwy.net',
          port: 23573,
          scheme: 'postgresql',
          user: 'sim_app_runtime',
        },
      },
    },
    {
      result: {
        name: 'adea-sim-rehearsal-auth',
        caching: { disabled: true },
        origin: {
          database: 'sim_rehearsal',
          host: 'tokaido.proxy.rlwy.net',
          port: 23573,
          scheme: 'postgresql',
          user: 'sim_auth_runtime',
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

test('requires three dedicated uncached database roles and the exact private fixture object inventory', async () => {
  const requests = []
  const result = await verifySimHostDeploymentPrerequisites(
    environment,
    fetchQueue(replies(), requests)
  )
  assert.deepEqual(result, {
    hyperdrivesVerified: [
      'adea-sim-rehearsal',
      'adea-sim-rehearsal-app',
      'adea-sim-rehearsal-auth',
    ],
    bucketPrivate: true,
    exportObjectsVerified: 3,
    exportBytes: 1804,
    exportPrefixPopulated: true,
  })
  assert.equal(requests.length, 6)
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
    /matching dedicated config name/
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
    /existing Railway rehearsal endpoint/
  )
})

test('requires the exact rehearsal database and dedicated host role identities', async () => {
  for (const [index, database, user, expectedError] of [
    [0, 'adea-sim-rehearsal', 'sim_host', /sim_rehearsal PostgreSQL database/],
    [0, 'adea-production', 'sim_host', /sim_rehearsal PostgreSQL database/],
    [0, 'sim_rehearsal', 'postgres', /dedicated sim_host/],
    [1, 'adea-sim-rehearsal', 'sim_app_runtime', /sim_rehearsal PostgreSQL database/],
    [1, 'sim_rehearsal', 'postgres', /dedicated sim_app_runtime/],
    [2, 'adea-sim-rehearsal', 'sim_auth_runtime', /sim_rehearsal PostgreSQL database/],
    [2, 'sim_rehearsal', 'postgres', /dedicated sim_auth_runtime/],
  ]) {
    const bad = replies()
    bad[index] = {
      result: {
        ...bad[index].result,
        origin: { ...bad[index].result.origin, database, user },
      },
    }
    await assert.rejects(
      verifySimHostDeploymentPrerequisites(environment, fetchQueue(bad)),
      expectedError
    )
  }
})

test('rejects duplicate and production Hyperdrive IDs, including case variants', async () => {
  for (const replacements of [
    { SIM_REHEARSAL_APP_HYPERDRIVE_ID: environment.SIM_REHEARSAL_HYPERDRIVE_ID },
    { SIM_REHEARSAL_AUTH_HYPERDRIVE_ID: '5FAAD934A0A14A29BBB4780CA2F53FA6' },
  ]) {
    await assert.rejects(
      verifySimHostDeploymentPrerequisites(environmentWith(replacements), fetchQueue([])),
      /pairwise distinct|production configuration/
    )
  }
})

test('requires every app and auth connection to disable caching and use the rehearsal endpoint', async () => {
  for (const [index, field, value, expected] of [
    [1, 'caching', { disabled: false }, /adea-sim-rehearsal-app query caching must be disabled/],
    [2, 'caching', { disabled: false }, /adea-sim-rehearsal-auth query caching must be disabled/],
    [
      1,
      'origin',
      { host: 'production.proxy.rlwy.net' },
      /adea-sim-rehearsal-app must target the existing Railway rehearsal endpoint/,
    ],
    [
      2,
      'origin',
      { database: 'production' },
      /adea-sim-rehearsal-auth must target the sim_rehearsal/,
    ],
  ]) {
    const invalid = replies()
    invalid[index] = {
      result: {
        ...invalid[index].result,
        [field]: { ...invalid[index].result[field], ...value },
      },
    }
    await assert.rejects(
      verifySimHostDeploymentPrerequisites(environment, fetchQueue(invalid)),
      expected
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
    /exactly the three approved fixture objects/
  )
  await assert.rejects(
    verifySimHostDeploymentPrerequisites(
      environment,
      fetchQueue(replies({ objects: [{ key: 'agent-sim/rehearsal-7d/engine.js', size: 1168 }] }))
    ),
    /exactly the three approved fixture objects/
  )
  await assert.rejects(
    verifySimHostDeploymentPrerequisites(
      environment,
      fetchQueue(
        replies({
          objects: [
            { key: 'agent-sim/rehearsal-7d/engine.js', size: 1168 },
            { key: 'agent-sim/rehearsal-7d/engine.json', size: 64 },
            { key: 'agent-sim/rehearsal-7d/provenance.json', size: 572 },
            { key: 'agent-sim/rehearsal-7d/extra.bin', size: 1 },
          ],
        })
      )
    ),
    /exactly the three approved fixture objects/
  )
  await assert.rejects(
    verifySimHostDeploymentPrerequisites(
      environment,
      fetchQueue(
        replies({
          objects: [
            { key: 'agent-sim/rehearsal-7d/engine.js', size: 1168 },
            { key: 'agent-sim/rehearsal-7d/engine.json', size: 64 },
            { key: 'agent-sim/rehearsal-7d/provenance.json', size: 573 },
          ],
        })
      )
    ),
    /pinned fixture byte sizes/
  )
})

function environmentWith(overrides) {
  return { ...environment, ...overrides }
}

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
