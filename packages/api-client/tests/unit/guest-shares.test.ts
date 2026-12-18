// Guest shares (#409): the key stays in the fragment, a snapshot cannot be read as a suggestion,
// and only the strict snapshot shape opens.
import { describe, expect, test } from 'bun:test'

import {
  guestLinkOriginFrom,
  guestLinkUrl,
  newGuestShareSecret,
  openGuestText,
  parseGuestLinkHash,
  parseGuestSnapshot,
  sealGuestText,
} from '../../src/guest-shares'

const shareId = '0f3b1c2d-4e5f-4a6b-8c7d-9e0f1a2b3c4d'

describe('guest links', () => {
  test('carry the share, token and key in the fragment only', () => {
    const link = { shareId, token: newGuestShareSecret(), key: newGuestShareSecret() }
    const url = new URL(guestLinkUrl('https://adea.dev/', link))
    expect(url.pathname).toBe('/guest')
    expect(url.search).toBe('')
    expect(parseGuestLinkHash(url.hash)).toEqual(link)
  })
  test('refuse anything else', () => {
    const secret = newGuestShareSecret()
    for (const hash of [
      '',
      `#${shareId}.${secret}`,
      `#${shareId}.${secret}.${secret}.x`,
      `#not-a-share-id-at-all-but-36-chars!!.${secret}.${secret}`,
    ])
      expect(parseGuestLinkHash(hash)).toBeUndefined()
  })
})

describe('sealing', () => {
  test('round trips and binds its purpose', async () => {
    const key = newGuestShareSecret()
    const sealed = await sealGuestText(key, 'snapshot', 'hello')
    expect(sealed).not.toContain('hello')
    expect(await openGuestText(key, 'snapshot', sealed)).toBe('hello')
    await expect(openGuestText(key, 'feedback', sealed)).rejects.toThrow()
    await expect(openGuestText(newGuestShareSecret(), 'snapshot', sealed)).rejects.toThrow()
  })
})

describe('snapshots', () => {
  const snapshot = {
    v: 1,
    title: 'Launch plan',
    sharedBy: 'Ada',
    messages: [{ author: 'Ada', role: 'person', text: 'Hi', at: '2026-12-15T10:00:00Z' }],
  }
  test('accept the strict shape', () => {
    expect(parseGuestSnapshot(snapshot)).toEqual(snapshot as never)
  })
  test('refuse extra metadata', () => {
    expect(parseGuestSnapshot({ ...snapshot, workspaceId: 'w' })).toBeUndefined()
    expect(
      parseGuestSnapshot({ ...snapshot, messages: [{ ...snapshot.messages[0], fileId: 'f' }] })
    ).toBeUndefined()
    expect(
      parseGuestSnapshot({ ...snapshot, messages: [{ ...snapshot.messages[0], role: 'system' }] })
    ).toBeUndefined()
  })
})

describe('the guest origin a relay names (#409 F4)', () => {
  test('is taken only as a bare https origin under the app’s own domain', () => {
    const app = 'https://octy.ink'
    expect(guestLinkOriginFrom('https://guest.octy.ink', app)).toBe('https://guest.octy.ink')
    expect(guestLinkOriginFrom('https://octy.ink', app)).toBe('https://octy.ink')
    expect(guestLinkOriginFrom('https://guest.example.com', 'https://app.example.com')).toBe(
      'https://guest.example.com'
    )
    for (const value of [
      undefined,
      42,
      'http://guest.octy.ink',
      'https://guest.octy.ink/',
      'https://guest.octy.ink/guest',
      'https://evil.test',
      'https://octy.ink.evil.test',
      'https://notocty.ink',
    ])
      expect(guestLinkOriginFrom(value, app)).toBeUndefined()
  })
})
