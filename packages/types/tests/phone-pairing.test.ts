import { describe, expect, test } from 'bun:test'

import {
  PHONE_PAIRING_TTL_MS,
  phonePairingLink,
  readPhonePairingLink,
  workspaceCode,
} from '../src/phone-pairing'

const ORIGIN = 'https://octy.example'
const NOW = Date.parse('2026-12-24T12:00:00Z')
const pairing = {
  workspaceId: '11111111-2222-4333-8444-555555555555',
  workspaceCode: 'WXYZ-0123-4567-89AB',
  expiresAt: NOW + PHONE_PAIRING_TTL_MS,
}

describe('phone pairing link', () => {
  test('round-trips, and keeps its values out of what a server sees', () => {
    const link = phonePairingLink(ORIGIN, pairing)
    expect(readPhonePairingLink(link, ORIGIN, NOW)).toEqual({ state: 'ok', pairing })
    const url = new URL(link)
    expect(`${url.pathname}${url.search}`).toBe('/machines/pair')
  })

  test('carries only the workspace, its public code and a time', () => {
    const values = new URLSearchParams(new URL(phonePairingLink(ORIGIN, pairing)).hash.slice(1))
    expect([...values.keys()].toSorted()).toEqual(['c', 'e', 'v', 'w'])
  })

  test('expires, and a link that outlives any real one is refused', () => {
    const link = phonePairingLink(ORIGIN, pairing)
    expect(readPhonePairingLink(link, ORIGIN, NOW + 60 * 60_000)).toEqual({ state: 'expired' })
    const forever = phonePairingLink(ORIGIN, { ...pairing, expiresAt: NOW + 86_400_000 })
    expect(readPhonePairingLink(forever, ORIGIN, NOW)).toEqual({ state: 'invalid' })
  })

  test('refuses another site, another path and extra or changed values', () => {
    const link = phonePairingLink(ORIGIN, pairing)
    for (const bad of [
      phonePairingLink('https://evil.example', pairing),
      link.replace('/machines/pair', '/machines/pairs'),
      `${link}&token=x`,
      `${link}&w=${pairing.workspaceId}`,
      link.replace('v=1', 'v=2'),
      link.replace('WXYZ', 'WXY!'),
      link.replace('#', '?x=1#'),
      'not a link',
    ])
      expect(readPhonePairingLink(bad, ORIGIN, NOW)).toEqual({ state: 'invalid' })
  })
})

test('a typed workspace code reads as it looks', () => {
  expect(workspaceCode('wxyz 0123 4567 89ab')).toBe('WXYZ-0123-4567-89AB')
  expect(workspaceCode('WXYZOI2L45678 9AB')).toBe('WXYZ-0121-4567-89AB')
  expect(workspaceCode('WXYZ-0123-4567')).toBeUndefined()
  expect(workspaceCode('WXYZ-0123-4567-89AU')).toBeUndefined()
})
