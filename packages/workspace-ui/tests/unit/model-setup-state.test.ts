import { describe, expect, test } from 'bun:test'
import type { ApiProviderKey } from '@adea-ai/api-client'

import { modelSetupBlock } from '../../src/model-setup-state'

const key = (status: ApiProviderKey['status']): ApiProviderKey => ({
  connectorRef: 'connector:openai',
  createdAt: '2026-11-20T12:00:00.000Z',
  credentialId: 'crd_1',
  provider: 'openai',
  revision: 1,
  status,
})
const down = (reason?: string) => ({ code: 'pi_device_unavailable', status: 503, reason })
const base = {
  readyModels: 0,
  keys: undefined,
  keysError: undefined,
  inventoryLoaded: false,
  inventoryError: undefined,
}

describe('model setup block', () => {
  test('a ready model needs nothing, whatever else failed', () => {
    expect(modelSetupBlock({ ...base, readyModels: 1, keysError: down() })).toBeUndefined()
  })

  test('a stopped Pi host is named, with Start', () => {
    expect(modelSetupBlock({ ...base, keysError: down('host_not_ready') })).toEqual({
      kind: 'host_down',
      text: "Pi host isn't running.",
      action: { kind: 'start_host', label: 'Start Pi host' },
    })
    // A build without the host cannot be started: it points at Providers instead.
    // Turned off on purpose: its switch is under Octy, and Providers has nothing for it.
    expect(modelSetupBlock({ ...base, keysError: down('disabled') })?.action).toEqual({
      kind: 'open_octy',
      label: 'Open Octy',
    })
    expect(modelSetupBlock({ ...base, keysError: down('no_bundle') })?.action?.kind).toBe(
      'open_providers'
    )
  })

  test('a starting host offers nothing to press', () => {
    expect(modelSetupBlock({ ...base, keysError: down('host_starting') })).toEqual({
      kind: 'host_starting',
      text: 'Pi host is starting.',
    })
  })

  test('no provider key held points at Settings › Providers', () => {
    const block = modelSetupBlock({ ...base, keys: { connections: [key('revoked')] } })
    expect(block?.kind).toBe('no_provider')
    expect(block?.action).toEqual({ kind: 'open_providers', label: 'Add provider key' })
  })

  test('a key whose models are not set up says so once the inventory answered', () => {
    const keys = { connections: [key('active')] }
    expect(modelSetupBlock({ ...base, keys })).toBeUndefined()
    expect(modelSetupBlock({ ...base, keys, inventoryLoaded: true })?.kind).toBe('no_ready_model')
  })

  test('a browser away from the desktop names where keys live', () => {
    expect(modelSetupBlock({ ...base, keysError: { status: 404 } })?.kind).toBe('desktop_only')
  })

  test('any other inventory failure offers Retry', () => {
    expect(modelSetupBlock({ ...base, inventoryError: new Error('x') })?.action?.kind).toBe('retry')
  })
})
