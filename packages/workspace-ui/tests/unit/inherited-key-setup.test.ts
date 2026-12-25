// A workspace inherits this machine's keys: the desktop copies them into its vault, and the app
// sets up models from each copy once, the way a key added in Providers is set up.
import { afterEach, describe, expect, test } from 'bun:test'
import type { AgentHqApiClient, ApiProviderKey } from '@adea-ai/api-client'
import { QueryClient } from '@tanstack/solid-query'

import {
  inheritedCopies,
  inheritMachineKeys,
  resetInheritedKeySetup,
} from '../../src/inherited-key-setup'
import { pickedProviderKey } from '../../src/provider-key-choice'
import { keyInUse } from '../../src/providers-model'

const copy: ApiProviderKey = {
  credentialId: 'crd_01JABCDEF0123456789ABCDEFG',
  provider: 'openai',
  connectorRef: 'connector:openai',
  status: 'active',
  revision: 1,
  createdAt: '2026-12-10T12:00:00.000Z',
  source: 'machine',
}

function client(options: {
  inherited?: ApiProviderKey[]
  connections?: unknown[]
  fail?: boolean
}) {
  const calls: string[] = []
  const api = {
    syncMachineProviderKeys: async () => {
      calls.push('sync')
      if (options.fail) throw Object.assign(new Error('down'), { status: 503 })
      return { inherited: options.inherited ?? [], changed: options.inherited ?? [] }
    },
    listModelConnections: async () => {
      calls.push('inventory')
      return {
        availability: 'available',
        canManage: true,
        target: null,
        connections: options.connections ?? [],
      }
    },
    getWorkspaceModelDefaults: async () => {
      calls.push('defaults')
      return { availability: 'available', canManage: true, defaults: { revision: 1 } }
    },
    createModelConnection: async () => {
      calls.push('register')
      throw new Error('stop after registering')
    },
  } as unknown as AgentHqApiClient
  return { api, calls }
}

afterEach(() => resetInheritedKeySetup())

describe('inherited machine keys', () => {
  test('picks out active machine copies only', () => {
    expect(
      inheritedCopies([
        copy,
        { ...copy, credentialId: 'crd_own', source: undefined },
        { ...copy, credentialId: 'crd_old', status: 'revoked' },
      ]).map((key) => key.credentialId)
    ).toEqual([copy.credentialId])
  })

  test('sets up models for a copy once, and quietly skips a host that cannot answer', async () => {
    const queryClient = new QueryClient()
    const first = client({ inherited: [copy] })
    await inheritMachineKeys(first.api, queryClient, 'w')
    expect(first.calls).toContain('register')
    const again = client({ inherited: [copy] })
    await inheritMachineKeys(again.api, queryClient, 'w')
    expect(again.calls).toEqual(['sync'])
    const down = client({ fail: true })
    await inheritMachineKeys(down.api, queryClient, 'other')
    expect(down.calls).toEqual(['sync'])
  })
})

const named = (letter: string, day: number): ApiProviderKey => ({
  ...copy,
  credentialId: `crd_01J${letter.repeat(23)}`,
  connectorRef: `connector:openai:${letter.toLowerCase()}`,
  createdAt: `2026-12-${day}T12:00:00.000Z`,
})

describe('several machine keys of one provider', () => {
  const older = named('A', 10)
  const newer = named('B', 11)
  const connection = { connectionRef: 'made', provider: 'openai', status: 'active', models: [] }

  /** The keys models were set up from, for a workspace that holds `held` and is given `added`. */
  async function setUpFrom(workspaceId: string, held: ApiProviderKey[], added: ApiProviderKey[]) {
    const registered: string[] = []
    let connections: unknown[] = held.length > 0 ? [connection] : []
    let defaults: unknown = { revision: 1, lead: { connectionRef: 'made', providerModel: 'gpt' } }
    const api = {
      syncMachineProviderKeys: async () => ({ inherited: [...held, ...added], changed: added }),
      listModelConnections: async () => ({
        availability: 'available',
        canManage: true,
        target: null,
        connections,
      }),
      getWorkspaceModelDefaults: async () => ({ defaults }),
      createModelConnection: async (_workspace: string, input: { credentialRef: string }) => {
        registered.push(input.credentialRef)
        connections = [connection]
        return { connection }
      },
      setWorkspaceModelDefaults: async (_workspace: string, input: unknown) => (defaults = input),
    } as unknown as AgentHqApiClient
    await inheritMachineKeys(api, new QueryClient(), workspaceId)
    return registered
  }

  test('a new workspace sets up the key Providers shows as in use', async () => {
    const group = { provider: 'openai', keys: [older, newer] }
    expect(await setUpFrom('several-new', [], [older, newer])).toEqual([
      keyInUse(group, pickedProviderKey('several-new', 'openai')).credentialId,
    ])
  })

  test('a key added for another workspace is not shown as the one in use', async () => {
    const group = { provider: 'openai', keys: [older, newer] }
    expect(await setUpFrom('several-held', [older], [newer])).toEqual([])
    expect(keyInUse(group, pickedProviderKey('several-held', 'openai'))).toBe(older)
  })
})
