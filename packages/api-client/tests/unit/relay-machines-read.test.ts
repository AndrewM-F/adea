import { expect, test } from 'bun:test'
import { createApiClient } from '../../src/index'

// adea#292 (Dec 21): the machine picker's four polled reads come back in one `relay/machines`
// request; an older server without the route is read through the four routes instead.

const node = {
  id: 'node',
  controlPlaneRuntimeNodeRefId: 'rnr_node',
  kind: 'local_device',
  displayName: 'Laptop',
  health: 'healthy',
  pairingState: 'paired',
  lastProofAt: null,
  lastSeenAt: null,
  platform: 'macOS',
  softwareVersion: '1.0.0',
  keys: [{ publicKey: 'public-key-canary' }],
  trustMetadata: { install: 'server', arbitrary: 'trust-metadata-canary' },
}

test('the batched read projects machines as the runtime-nodes list does, and passes the rest', async () => {
  const requests: Request[] = []
  const answer = {
    keyring: { revision: 2 },
    nodes: [node],
    presence: { machines: [] },
    octyHost: { host: null, updatedAt: null },
  }
  const client = createApiClient({
    baseUrl: 'https://adea.invalid/api',
    fetchImpl: async (url, init) => {
      requests.push(new Request(url, init))
      return Response.json(String(url).endsWith('/runtime-nodes') ? { nodes: [node] } : answer)
    },
  })
  const read = await client.readRelayMachines('workspace/1')
  expect(requests.map((request) => `${request.method} ${request.url}`)).toEqual([
    'GET https://adea.invalid/api/v1/workspaces/workspace%2F1/relay/machines',
  ])
  expect(read?.keyring).toEqual({ revision: 2 })
  expect(read?.presence).toEqual({ machines: [] })
  expect(read?.octyHost).toEqual({ host: null, updatedAt: null })
  expect(read?.nodes).toEqual((await client.listRuntimeNodes('workspace/1')).nodes)
  expect(JSON.stringify(read)).not.toContain('canary')
})

test('machines this member may not list read as null', async () => {
  const client = createApiClient({
    fetchImpl: async () => Response.json({ keyring: null, nodes: null, presence: null }),
  })
  expect(await client.readRelayMachines('workspace')).toEqual({
    keyring: null,
    nodes: null,
    presence: null,
    octyHost: null,
  })
})

test('a server without the route is asked once, then read through the four routes', async () => {
  let asked = 0
  const client = createApiClient({
    fetchImpl: async () => {
      asked += 1
      return new Response('<!doctype html><title>Not found</title>', {
        status: 404,
        headers: { 'content-type': 'text/html' },
      })
    },
  })
  expect(await client.readRelayMachines('workspace')).toBeNull()
  expect(await client.readRelayMachines('workspace')).toBeNull()
  expect(asked).toBe(1)
})

test("this server's refusal (a JSON 404) is not taken for a missing route", async () => {
  let asked = 0
  const client = createApiClient({
    fetchImpl: async () => {
      asked += 1
      return Response.json({ code: 'workspace_unavailable' }, { status: 404 })
    },
  })
  expect(await client.readRelayMachines('workspace')).toBeNull()
  expect(await client.readRelayMachines('workspace')).toBeNull()
  expect(asked).toBe(2)
})

test('any other failure is thrown, as the four routes threw it', async () => {
  const client = createApiClient({
    fetchImpl: async () => Response.json({ code: 'unavailable' }, { status: 503 }),
  })
  await expect(client.readRelayMachines('workspace')).rejects.toThrow()
})
