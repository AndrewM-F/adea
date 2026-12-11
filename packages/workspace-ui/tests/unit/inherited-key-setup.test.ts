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
