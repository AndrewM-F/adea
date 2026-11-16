import { describe, expect, test } from 'bun:test'
import type { ApiProviderKey } from '@adea-ai/api-client'

import {
  canChangeConnection,
  providerKeysLoadNotice,
  connectionDetail,
  connectionStatusLabel,
  connectionStatusTone,
  controlPlaneActionNotice,
  secretProblem,
} from '../../src/control-plane-settings-model'

const connection: ApiProviderKey = {
  connectorRef: 'connector:github',
  createdAt: '2026-10-06T12:00:00.000Z',
  credentialId: 'crd_1',
  provider: 'github',
  revision: 1,
  status: 'active',
}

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
