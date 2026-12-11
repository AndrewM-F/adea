// Machine provider keys: kept sealed on this machine, and copied into each workspace's vault
// unless the workspace has a key of its own for that provider.
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { derivePiDeviceIdentity } from '../shell/src/pi-device/identity'
import {
  handlePiDeviceCredentialRequest,
  inheritMachineKeys,
  opaqueId,
  type PiDeviceLocalHost,
} from '../shell/src/pi-device/local-credentials'
import {
  createMachineProviderKeys,
  type MachineProviderKeys,
} from '../shell/src/pi-device/machine-provider-keys'
import type { PiDevicePairing } from '../shell/src/pi-device/pairing'

const WORKSPACE = '0b5c1f7e-2d3a-4b6c-8d9e-0f1a2b3c4d5e'
const CP_WORKSPACE = 'wsp_01JABCDEF0123456789ABCDEFG'
const SECRET = 'sk-machine-0123456789abcdef'
const OTHER_SECRET = 'sk-machine-fedcba9876543210'
const session = { sessionId: 'dss_1', credential: 'desktop-credential-1' }
const identity = derivePiDeviceIdentity(Buffer.alloc(32, 9))
const pairing: PiDevicePairing = {
  runtimeNodeId: '6f1c2f9e-5d4b-4c3a-9b8a-7f6e5d4c3b2a',
  runtimeNodeRefId: 'rnr_01JABCDEF0123456789ABCDEFG',
  assertionIssuer: 'https://runtime-nodes.adea.invalid/rnr_01JABCDEF0123456789ABCDEFG',
  keyId: '7a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d',
  controlPlaneWorkspaceId: CP_WORKSPACE,
}
const host: PiDeviceLocalHost = {
  workspaceId: WORKSPACE,
  hostOrigin: 'http://127.0.0.1:3210',
  pairing,
  identity,
  ready: () => true,
  recheck: () => undefined,
}

const directories: string[] = []
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

function store(key = Buffer.alloc(32, 4)): { keys: MachineProviderKeys; path: string } {
  const directory = mkdtempSync(join(tmpdir(), 'machine-keys-'))
  directories.push(directory)
  const path = join(directory, 'machine-provider-keys.json')
  return {
    path,
    keys: createMachineProviderKeys({
      path,
      key: () => key,
      newId: () => opaqueId('crd', Date.now()),
    }),
  }
}

type VaultEntry = {
  credentialId: string
  provider: string
  connectorRef: string
  revision: number
  status: string
  secret: string
}

/** A Pi host vault that answers list, create, rotate and revoke. */
function vault(entries: VaultEntry[] = []) {
  const writes: Array<{ path: string; payload: Record<string, any> }> = []
  const record = (entry: VaultEntry) => ({
    workspaceId: CP_WORKSPACE,
    credentialId: entry.credentialId,
    provider: entry.provider,
    connectorRef: entry.connectorRef,
    revision: entry.revision,
    status: entry.status,
    createdAt: '2026-12-10T12:00:00.000Z',
  })
  const fetchImpl = (async (url: URL | string, init?: RequestInit) => {
    const path = new URL(url).pathname
    const body = JSON.parse(String(init?.body))
    const answer = (data: unknown, status = 200) =>
      Response.json({ requestId: body.requestId, data }, { status })
    if (path === '/v1/credentials/list') return answer({ credentials: entries.map(record) })
    writes.push({ path, payload: body.payload })
    if (path === '/v1/credentials/create') {
      if (entries.some((entry) => entry.connectorRef === body.payload.connectorRef))
        return Response.json(
          { requestId: body.requestId, error: { code: 'CONNECTOR_REF_IN_USE' } },
          { status: 409 }
        )
      const entry = {
        credentialId: opaqueId('crd', Date.now()),
        provider: body.payload.provider,
        connectorRef: body.payload.connectorRef,
        revision: 1,
        status: 'active',
        secret: body.payload.secret,
      }
      entries.push(entry)
      return answer({ credential: record(entry) })
    }
    const entry = entries.find((candidate) => candidate.credentialId === body.payload.credentialId)!
    if (path === '/v1/credentials/rotate') {
      entry.revision += 1
      entry.secret = body.payload.secret
    } else entry.status = 'revoked'
    return answer({ credential: record(entry) })
  }) as typeof fetch
  return { entries, writes, fetchImpl }
}

const add = (keys: MachineProviderKeys, provider = 'openai', secret = SECRET) =>
  keys.create({
    provider,
    connectorRef: `connector:${provider}`,
    secret,
    idempotencyKey: `create-${provider}-0123456789`,
  })

describe('machine provider key store', () => {
  test('keeps keys sealed and lists metadata only', () => {
    const { keys, path } = store()
    const created = add(keys)
    expect(created).toMatchObject({
      provider: 'openai',
      connectorRef: 'connector:openai',
      revision: 1,
    })
    expect(JSON.stringify(keys.list())).not.toContain(SECRET)
    expect(readFileSync(path, 'utf8')).not.toContain(SECRET)
    expect(readFileSync(path, 'utf8')).not.toContain('openai')
  })

  test('a retried create answers the first one; a second key of one name is refused', () => {
    const { keys } = store()
    const first = add(keys)
    expect(add(keys)).toEqual(first)
    expect(() =>
      keys.create({
        provider: 'openai',
        connectorRef: 'connector:openai',
        secret: OTHER_SECRET,
        idempotencyKey: 'another-create-0123456789',
      })
    ).toThrow('CONNECTOR_REF_IN_USE')
  })

  test('rotate checks the revision; revoke removes the key', () => {
    const { keys } = store()
    const created = add(keys)
    expect(() =>
      keys.rotate(created.credentialId, {
        expectedRevision: 2,
        secret: OTHER_SECRET,
        idempotencyKey: 'rotate-0123456789abc',
      })
    ).toThrow('REVISION_CONFLICT')
    const rotated = keys.rotate(created.credentialId, {
      expectedRevision: 1,
      secret: OTHER_SECRET,
      idempotencyKey: 'rotate-0123456789abc',
    })
    expect(rotated.revision).toBe(2)
    expect(keys.secrets()[0]!.secret).toBe(OTHER_SECRET)
    keys.revoke(created.credentialId)
    expect(keys.list()).toEqual([])
  })

  test('a file sealed under another key does not open', () => {
    const { keys, path } = store()
    add(keys)
    const other = createMachineProviderKeys({
      path,
      key: () => Buffer.alloc(32, 5),
      newId: () => opaqueId('crd', Date.now()),
    })
    expect(() => other.list()).toThrow('machine_keys_unreadable')
    writeFileSync(path, '{"v":1}')
    const broken = createMachineProviderKeys({
      path,
      key: () => Buffer.alloc(32, 4),
      newId: () => opaqueId('crd', Date.now()),
    })
    expect(() => broken.list()).toThrow('machine_keys_unreadable')
  })
})

describe('inheriting machine keys', () => {
  test('copies a machine key into a workspace that has none for the provider', async () => {
    const { keys } = store()
    add(keys)
    const { entries, fetchImpl } = vault()
    const result = await inheritMachineKeys(host, keys, { fetchImpl })
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({ provider: 'openai', secret: SECRET })
    expect(result.changed).toHaveLength(1)
    expect(result.inherited[0]).toMatchObject({ source: 'machine', provider: 'openai' })
    expect(JSON.stringify(result)).not.toContain(SECRET)
    // Nothing changed since: a second run writes nothing.
    const again = await inheritMachineKeys(host, keys, { fetchImpl })
    expect(again.changed).toEqual([])
    expect(again.inherited).toHaveLength(1)
  })

  test("a workspace's own key for the provider wins, and takes back an earlier copy", async () => {
    const { keys } = store()
    add(keys)
    const own = {
      credentialId: opaqueId('crd', Date.now()),
      provider: 'openai',
      connectorRef: 'connector:openai:work',
      revision: 1,
      status: 'active',
      secret: OTHER_SECRET,
    }
    const workspace = vault([own])
    await inheritMachineKeys(host, keys, { fetchImpl: workspace.fetchImpl })
    expect(workspace.entries).toEqual([own])

    const later = vault()
    await inheritMachineKeys(host, keys, { fetchImpl: later.fetchImpl })
    expect(later.entries).toHaveLength(1)
    later.entries.push({ ...own })
    await inheritMachineKeys(host, keys, { fetchImpl: later.fetchImpl })
    expect(later.entries[0]!.status).toBe('revoked')
  })

  test('a replaced machine key replaces the copy; a removed one takes it back', async () => {
    const { keys } = store()
    const created = add(keys)
    const { entries, fetchImpl } = vault()
    await inheritMachineKeys(host, keys, { fetchImpl })
    keys.rotate(created.credentialId, {
      expectedRevision: 1,
      secret: OTHER_SECRET,
      idempotencyKey: 'rotate-0123456789abc',
    })
    const rotated = await inheritMachineKeys(host, keys, { fetchImpl })
    expect(entries[0]).toMatchObject({ revision: 2, secret: OTHER_SECRET })
    expect(rotated.changed).toHaveLength(1)
    keys.revoke(created.credentialId)
    await inheritMachineKeys(host, keys, { fetchImpl })
    expect(entries[0]!.status).toBe('revoked')
    expect(keys.inherited(WORKSPACE)).toEqual({})
  })

  test('a copy the workspace removed stays removed; one it replaced becomes its own', async () => {
    const { keys } = store()
    add(keys)
    add(keys, 'anthropic')
    const { entries, fetchImpl } = vault()
    await inheritMachineKeys(host, keys, { fetchImpl })
    entries.find((entry) => entry.provider === 'openai')!.status = 'revoked'
    const anthropic = entries.find((entry) => entry.provider === 'anthropic')!
    anthropic.revision = 2
    anthropic.secret = 'sk-workspace-own-0123456789'
    const result = await inheritMachineKeys(host, keys, { fetchImpl })
    expect(result.changed).toEqual([])
    expect(result.inherited).toEqual([])
    expect(entries).toHaveLength(2)
    expect(anthropic.secret).toBe('sk-workspace-own-0123456789')
  })
})

describe('machine key routes', () => {
  const KEYS = `/api/workspaces/${WORKSPACE}/provider-keys/machine`
  const request = (path: string, init: RequestInit = {}) =>
    new Request(`http://127.0.0.1:5199${path}`, {
      ...init,
      headers: {
        'content-type': 'application/json',
        authorization: `Desktop ${session.credential}`,
        'x-adea-desktop-session': session.sessionId,
      },
    })
  const context = (keys: MachineProviderKeys, manager = true, running = false) => ({
    host: () => (running ? host : undefined),
    session: () => session,
    cloud: async () => Response.json({}, { status: manager ? 200 : 403 }),
    machineKeys: keys,
    fetchImpl: vault().fetchImpl,
  })

  test('list and add work while no host runs, and never answer the secret', async () => {
    const { keys } = store()
    const created = await handlePiDeviceCredentialRequest(
      request(KEYS, {
        method: 'POST',
        body: JSON.stringify({
          provider: 'openai',
          secret: SECRET,
          idempotencyKey: 'create-key-0123456789',
        }),
      }),
      context(keys)
    )
    expect(created?.status).toBe(201)
    expect(await created!.text()).not.toContain(SECRET)
    const listed = await handlePiDeviceCredentialRequest(request(KEYS), context(keys))
    const body = (await listed!.json()) as { canManage: boolean; connections: unknown[] }
    expect(body.canManage).toBe(true)
    expect(body.connections).toHaveLength(1)
  })

  test('only managers change machine keys, and only for providers the host serves', async () => {
    const { keys } = store()
    const body = JSON.stringify({
      provider: 'openai',
      secret: SECRET,
      idempotencyKey: 'create-key-0123456789',
    })
    const refused = await handlePiDeviceCredentialRequest(
      request(KEYS, { method: 'POST', body }),
      context(keys, false)
    )
    expect(refused?.status).toBe(403)
    const unsupported = await handlePiDeviceCredentialRequest(
      request(KEYS, {
        method: 'POST',
        body: JSON.stringify({
          provider: 'not-a-provider',
          secret: SECRET,
          idempotencyKey: 'create-key-0123456789',
        }),
      }),
      context(keys)
    )
    expect(unsupported?.status).toBe(422)
    expect(keys.list()).toEqual([])
  })

  test('sync needs the workspace host running', async () => {
    const { keys } = store()
    const sync = `${KEYS}/sync`
    const stopped = await handlePiDeviceCredentialRequest(
      request(sync, { method: 'POST', body: '{}' }),
      context(keys)
    )
    expect(stopped?.status).toBe(503)
    add(keys)
    const ran = await handlePiDeviceCredentialRequest(
      request(sync, { method: 'POST', body: '{}' }),
      context(keys, true, true)
    )
    expect(ran?.status).toBe(200)
    expect(((await ran!.json()) as { changed: unknown[] }).changed).toHaveLength(1)
  })
})
