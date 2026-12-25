import { describe, expect, test } from 'bun:test'
import type { ApiProviderKey } from '@adea-ai/api-client'

import {
  canChangeConnection,
  providerKeysLoadNotice,
  connectionDetail,
  connectionStatusLabel,
  connectionStatusTone,
  controlPlaneActionNotice,
  piHostStartable,
  secretProblem,
} from '../../src/control-plane-settings-model'
import { onSystem } from './on-system'

const connection: ApiProviderKey = {
  connectorRef: 'connector:github',
  createdAt: '2026-10-06T12:00:00.000Z',
  credentialId: 'crd_1',
  provider: 'github',
  revision: 1,
  status: 'active',
}

const down = (reason?: string) => ({ code: 'pi_device_unavailable', status: 503, reason })

describe('provider keys presentation', () => {
  test('describes status and history without secret material', () => {
    expect(connectionStatusLabel(connection)).toBe('Active')
    expect(connectionStatusTone(connection)).toBe('success')
    expect(connectionDetail(connection)).toBe('API key · added 2026-10-06')
    expect(
      connectionDetail({
        ...connection,
        expiresAt: '2027-01-01T00:00:00.000Z',
        revision: 2,
        rotatedAt: '2026-10-07T00:00:00.000Z',
      })
    ).toBe('API key · replaced 2026-10-07 · expires 2027-01-01')
    expect(connectionStatusLabel({ ...connection, status: 'secret_required' })).toBe(
      'Secret required'
    )
    expect(canChangeConnection(connection)).toBe(true)
    expect(canChangeConnection({ ...connection, status: 'revoked' })).toBe(false)
  })

  test("validates a key the way the machine's vault will", () => {
    expect(secretProblem('long-enough-secret')).toBeNull()
    expect(secretProblem('short')).toContain('at least 8')
    expect(secretProblem('line\nbreak-secret')).toContain('control characters')
    expect(secretProblem('x'.repeat(65_537))).toContain('too long')
  })

  test('names why the Pi host is not serving, and offers Start only where it helps', () => {
    // A stopped host, or one whose reason is unknown, can be started.
    expect(providerKeysLoadNotice(down())).toBe("Pi host isn't running.")
    expect(piHostStartable(down())).toBe(true)
    expect(piHostStartable(down('host_not_ready'))).toBe(true)
    expect(piHostStartable(down('something_new'))).toBe(true)
    // A build without the host, or a starting one, says so and offers nothing to press.
    expect(providerKeysLoadNotice(down('no_bundle'))).toContain('no Pi host')
    expect(piHostStartable(down('no_bundle'))).toBe(false)
    expect(providerKeysLoadNotice(down('host_starting'))).toBe('Pi host is starting.')
    expect(piHostStartable(down('host_starting'))).toBe(false)
    // Each system by the name of its own key store; only a Mac has a Keychain.
    for (const [system, store] of [
      ['MacIntel', 'the Keychain'],
      ['Linux x86_64', 'your keyring'],
      ['Win32', 'Credential Manager'],
    ] as const)
      onSystem(system, () =>
        expect(providerKeysLoadNotice(down('credential_store_unavailable'))).toContain(
          `Pi host can't open ${store}.`
        )
      )
    expect(piHostStartable(down('credential_store_unavailable'))).toBe(true)
    expect(providerKeysLoadNotice(down('host_other_workspace'))).toBe(
      'Pi host is serving another workspace.'
    )
    // Any other failure is not the host's.
    expect(piHostStartable({ status: 404 })).toBe(false)
    expect(piHostStartable(null)).toBe(false)
  })

  test('maps failures to fixed text that never echoes the server', () => {
    // Only the desktop app on the workspace's machine answers for provider keys.
    expect(providerKeysLoadNotice({ status: 404 })).toContain('ADEA Desktop')
    expect(providerKeysLoadNotice({ code: 'pi_device_unavailable', status: 503 })).toContain(
      "Pi host isn't running"
    )
    expect(providerKeysLoadNotice({ status: 401 })).toBe('Sign in to see this.')
    expect(providerKeysLoadNotice(new Error('boom'))).toBe(
      'Providers could not be loaded. Try again.'
    )
    for (const code of ['CREDENTIAL_SECRET_INVALID', 'CREDENTIAL_EXISTS'])
      expect(controlPlaneActionNotice('Adding', { code })).not.toContain(code)
    // The desktop's refusals of a key its machine cannot hold say why.
    expect(
      controlPlaneActionNotice('Adding', { code: 'provider_not_supported_on_device', status: 422 })
    ).toContain('never stores provider keys in the cloud')
    expect(
      controlPlaneActionNotice('Adding', { code: 'pi_device_unavailable', status: 503 })
    ).toContain("Pi host isn't running")
    expect(controlPlaneActionNotice('Adding', { status: 403 })).toContain('owners and admins')
    expect(controlPlaneActionNotice('Adding', { status: 409 })).toContain('conflicted')
    expect(controlPlaneActionNotice('Adding', { status: 422 })).toContain('rejected')
    expect(controlPlaneActionNotice('Adding', { status: 404 })).toContain('no longer exists')
    expect(controlPlaneActionNotice('Adding', { status: 503 })).toContain('unavailable')
    expect(controlPlaneActionNotice('Adding', null)).toBe('Adding failed. Try again.')
  })
})
