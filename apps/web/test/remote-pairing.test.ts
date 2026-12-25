import { expect, test } from 'bun:test'
import { phonePairingLink } from '@adea-ai/types/phone-pairing'

import {
  deviceLabel,
  readPairing,
  readPairingInput,
  type PairingSession,
} from '../src/lib/remote-pairing'

const ORIGIN = 'https://octy.example'
const CODE = 'WXYZ-0123-4567-89AB'
const NOW = Date.parse('2026-12-25T00:00:00Z')
const OTHER = 'AAAA-0123-4567-89AB'
const WORKSPACE = '6f1c2b8e-1d2a-4c3b-9a8d-7e6f5a4b3c2d'

function session(approval: unknown, trusted: string | null = null) {
  const calls: string[] = []
  const fake = {
    identity: async () => ({ fingerprint: 'OWN' }),
    approval: async () => approval,
    trustPrimary: async () => void calls.push('trust'),
    requestApproval: async () => void calls.push('ask'),
    workspaceCode: async () => trusted,
  } as unknown as PairingSession
  return { fake, calls }
}

test('trusts a workspace only when it proves the code the person gave', async () => {
  const right = session({ state: 'confirm_primary', primaryFingerprint: CODE, keyring: {} })
  expect(await readPairing(right.fake, CODE)).toEqual({ step: 'paired' })
  expect(right.calls).toEqual(['trust'])

  const wrong = session({ state: 'confirm_primary', primaryFingerprint: OTHER, keyring: {} })
  expect(await readPairing(wrong.fake, CODE)).toEqual({ step: 'wrong_workspace' })
  expect(wrong.calls).toEqual([])
})

test('a browser paired before still has to be with the workspace on the screen', async () => {
  expect(await readPairing(session({ state: 'approved' }, CODE).fake, CODE)).toEqual({
    step: 'paired',
  })
  expect(await readPairing(session({ state: 'approved' }, OTHER).fake, CODE)).toEqual({
    step: 'wrong_workspace',
  })
})

test('waiting and removed show this browser’s own code to compare', async () => {
  expect(await readPairing(session({ state: 'pending' }).fake, CODE)).toEqual({
    step: 'waiting',
    ownCode: 'OWN',
  })
  expect(await readPairing(session({ state: 'revoked' }).fake, CODE)).toEqual({
    step: 'removed',
    ownCode: 'OWN',
  })
})

test('reads a typed code or a pasted link, and refuses an expired or foreign one', () => {
  const link = phonePairingLink(ORIGIN, {
    workspaceId: WORKSPACE,
    workspaceCode: CODE,
    expiresAt: NOW + 600_000,
  })
  expect(readPairingInput(CODE.toLowerCase(), ORIGIN)).toEqual({ state: 'ok', code: CODE })
  expect(readPairingInput(link, ORIGIN, NOW)).toEqual({
    state: 'ok',
    code: CODE,
    workspaceId: WORKSPACE,
  })
  expect(readPairingInput(link, ORIGIN, NOW + 24 * 3_600_000).state).toBe('expired')
  expect(readPairingInput(link, 'https://evil.example', NOW).state).toBe('invalid')
  expect(readPairingInput('hello', ORIGIN).state).toBe('invalid')
})

test('names the device by its kind only', () => {
  expect(deviceLabel('Mozilla/5.0 (iPhone; CPU iPhone OS 26_0)')).toBe('iPhone')
  expect(deviceLabel('Mozilla/5.0 (Linux; Android 16) Mobile')).toBe('Android phone')
  expect(deviceLabel('Mozilla/5.0 (X11; Linux x86_64)')).toBe('Browser')
})
