import { describe, expect, test } from 'bun:test'
import { DESKTOP_SESSION_CLEAR_REASONS } from '@adea-ai/auth/desktop'

import { desktopSessionEndedMessage } from '../src/lib/desktop-session-ended'

describe('the toast for a sign-out the person did not ask for', () => {
  test('says why for every refusal, and nothing for Sign out itself', () => {
    expect(desktopSessionEndedMessage('revoked')).toBe(
      'Signed out: this sign-in was ended on another device or the website.'
    )
    expect(desktopSessionEndedMessage('expired')).toBe('Signed out: your sign-in expired.')
    expect(desktopSessionEndedMessage('superseded')).toBe(
      'Signed out: a newer sign-in replaced this one.'
    )
    expect(desktopSessionEndedMessage('refused')).toBe(
      'Signed out: ADEA refused the saved sign-in.'
    )
    expect(desktopSessionEndedMessage('signed_out')).toBeUndefined()
    expect(desktopSessionEndedMessage('account_check')).toBeUndefined()
  })

  test('each sentence is one short line without dashes', () => {
    for (const reason of DESKTOP_SESSION_CLEAR_REASONS) {
      const message = desktopSessionEndedMessage(reason)
      if (message === undefined) continue
      expect(message).not.toMatch(/[—–]/u)
      expect(message.length).toBeLessThan(90)
    }
  })
})
