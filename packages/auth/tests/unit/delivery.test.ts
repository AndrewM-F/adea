import { describe, expect, test } from 'bun:test'

import {
  AuthDeliveryUnavailableError,
  createRecordingAuthDelivery,
  createUnconfiguredDelivery,
  trackAuthDeliveryFailures,
} from '../../src/delivery'

describe('provider-independent delivery', () => {
  test('a recording transport captures verification and reset messages without sending', async () => {
    const { delivery, sent } = createRecordingAuthDelivery()

    await delivery.sendVerificationEmail({
      email: 'new@example.test',
      token: 'verify-token',
      url: 'https://auth.test/api/auth/verify-email?token=verify-token',
    })
    const expiresAt = new Date('2030-01-01T00:00:00.000Z')
    await delivery.sendPasswordReset({
      email: 'new@example.test',
      expiresAt,
      token: 'reset-token',
      url: 'https://auth.test/api/auth/reset-password/reset-token',
    })

    expect(sent).toEqual([
      {
        email: 'new@example.test',
        kind: 'verification',
        token: 'verify-token',
        url: 'https://auth.test/api/auth/verify-email?token=verify-token',
      },
      {
        email: 'new@example.test',
        expiresAt,
        kind: 'password-reset',
        token: 'reset-token',
        url: 'https://auth.test/api/auth/reset-password/reset-token',
      },
    ])
  })

  test('a notice about an existing account carries no token or link', async () => {
    const { delivery, sent } = createRecordingAuthDelivery()
    await delivery.sendExistingAccountNotice({ email: 'taken@example.test' })
    expect(sent).toEqual([
      { email: 'taken@example.test', kind: 'existing-account', token: '', url: '' },
    ])
  })

  test('the unconfigured transport fails closed for every message kind', async () => {
    const delivery = createUnconfiguredDelivery()
    await expect(
      delivery.sendVerificationEmail({ email: 'x@example.test', token: 't', url: 'https://x.test' })
    ).rejects.toBeInstanceOf(AuthDeliveryUnavailableError)
    await expect(
      delivery.sendPasswordReset({ email: 'x@example.test', token: 't', url: 'https://x.test' })
    ).rejects.toThrow('password-reset')
    await expect(delivery.sendExistingAccountNotice({ email: 'x@example.test' })).rejects.toThrow(
      'existing-account'
    )
  })

  test('tracking passes successful sends through and records nothing', async () => {
    const recorder = createRecordingAuthDelivery()
    const tracked = trackAuthDeliveryFailures(recorder.delivery)
    const message = { email: 'x@example.test', token: 't', url: 'https://x.test' }

    await tracked.delivery.sendVerificationEmail(message)
    await tracked.delivery.sendPasswordReset(message)

    expect(recorder.sent.map((entry) => entry.kind)).toEqual(['verification', 'password-reset'])
    expect(tracked.failure()).toBeNull()
  })

  test('tracking records the first failed kind and rethrows the original error (#247)', async () => {
    const tracked = trackAuthDeliveryFailures(createUnconfiguredDelivery())
    const message = { email: 'x@example.test', token: 't', url: 'https://x.test' }

    await expect(tracked.delivery.sendPasswordReset(message)).rejects.toBeInstanceOf(
      AuthDeliveryUnavailableError
    )
    expect(tracked.failure()).toBe('password-reset')
    await expect(tracked.delivery.sendVerificationEmail(message)).rejects.toBeInstanceOf(
      AuthDeliveryUnavailableError
    )
    expect(tracked.failure()).toBe('password-reset')

    const verificationFirst = trackAuthDeliveryFailures(createUnconfiguredDelivery())
    await expect(verificationFirst.delivery.sendVerificationEmail(message)).rejects.toThrow(
      'verification'
    )
    expect(verificationFirst.failure()).toBe('verification')
  })
})
