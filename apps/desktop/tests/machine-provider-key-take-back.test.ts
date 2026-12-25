// A machine key the person removed is taken back from the workspace that inherited it, also when
// that workspace's host refused the first time.
import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { derivePiDeviceIdentity } from '../shell/src/pi-device/identity'
import {
  inheritMachineKeys,
  opaqueId,
  type PiDeviceLocalHost,
} from '../shell/src/pi-device/local-credentials'
import { createMachineProviderKeys } from '../shell/src/pi-device/machine-provider-keys'

const CP_WORKSPACE = 'wsp_01JABCDEF0123456789ABCDEFG'
const host: PiDeviceLocalHost = {
  workspaceId: '0b5c1f7e-2d3a-4b6c-8d9e-0f1a2b3c4d5e',
  hostOrigin: 'http://127.0.0.1:3210',
  pairing: {
    runtimeNodeId: '6f1c2f9e-5d4b-4c3a-9b8a-7f6e5d4c3b2a',
    runtimeNodeRefId: 'rnr_01JABCDEF0123456789ABCDEFG',
    assertionIssuer: 'https://runtime-nodes.adea.invalid/rnr_01JABCDEF0123456789ABCDEFG',
    keyId: '7a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d',
    controlPlaneWorkspaceId: CP_WORKSPACE,
  },
  identity: derivePiDeviceIdentity(Buffer.alloc(32, 9)),
  ready: () => true,
  recheck: () => undefined,
}

const directories: string[] = []
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

/** The workspace's vault: one credential, and a host that can be made to fail a removal. */
function vault() {
  const state = { credential: undefined as Record<string, unknown> | undefined, failRevoke: false }
  const fetchImpl = (async (url: URL | string, init?: RequestInit) => {
    const { requestId, payload } = JSON.parse(String(init?.body))
    const action = new URL(url).pathname.split('/').at(-1)
    if (action === 'list')
      return Response.json({
        requestId,
        data: { credentials: state.credential ? [state.credential] : [] },
      })
    if (action === 'create')
      state.credential = {
        workspaceId: CP_WORKSPACE,
        credentialId: opaqueId('crd', Date.now()),
        provider: payload.provider,
        connectorRef: payload.connectorRef,
        revision: 1,
        status: 'active',
        createdAt: '2026-12-10T12:00:00.000Z',
      }
    if (action === 'revoke') {
      if (state.failRevoke) return Response.json({ requestId }, { status: 503 })
      state.credential = { ...state.credential, status: 'revoked' }
    }
    return Response.json({ requestId, data: { credential: state.credential } })
  }) as typeof fetch
  return { state, fetchImpl }
}

test('a removed machine key the host did not give back is taken back by the next run', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'machine-key-take-back-'))
  directories.push(directory)
  const keys = createMachineProviderKeys({
    path: join(directory, 'machine-provider-keys.json'),
    key: () => Buffer.alloc(32, 4),
    newId: () => opaqueId('crd', Date.now()),
  })
  const { state, fetchImpl } = vault()
  const key = keys.create({
    provider: 'openai',
    connectorRef: 'connector:openai',
    secret: ['sk', 'machine', '0123456789abcdef'].join('-'),
    idempotencyKey: 'create-openai-0123456789',
  })
  await inheritMachineKeys(host, keys, { fetchImpl })
  keys.revoke(key.credentialId)
  state.failRevoke = true
  await inheritMachineKeys(host, keys, { fetchImpl })
  expect(state.credential?.status).toBe('active')

  state.failRevoke = false
  await inheritMachineKeys(host, keys, { fetchImpl })
  expect(state.credential?.status).toBe('revoked')
  expect(keys.inherited(host.workspaceId)).toEqual({})
})
