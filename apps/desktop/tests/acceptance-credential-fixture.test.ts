import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  composeAcceptanceFixture,
  requireNativeAcceptanceCapability,
} from './acceptance-composition'

import { createAcceptanceCredentialFixture } from './acceptance-credential-fixture'

describe('disposable acceptance credential fixture', () => {
  test('the real command surface uses the injected empty auth port', () => {
    const dir = mkdtempSync(join(tmpdir(), 'adea-acceptance-credential-'))
    try {
      const fixture = createAcceptanceCredentialFixture()
      const { invoke } = composeAcceptanceFixture(dir, fixture)
      expect(invoke('desktop_user_session_load')).toEqual({ ok: true, value: null })
      expect(invoke('desktop_auth_attempt_load')).toEqual({ ok: true, value: null })
      expect(invoke('desktop_temporary_workspace_load')).toEqual({ ok: true, value: null })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('refuses absent ports and the unimplemented native capability', () => {
    expect(() => composeAcceptanceFixture('/unused', undefined as never)).toThrow(
      'acceptance requires explicit credential ports'
    )
    expect(() => requireNativeAcceptanceCapability()).toThrow(
      'native acceptance isolation capability is unavailable'
    )
  })

  test('isolates auth values between instances and refuses every vault operation', () => {
    const first = createAcceptanceCredentialFixture()
    const second = createAcceptanceCredentialFixture()
    first.authKeychain.set('canary', 'local-only')
    expect(first.authKeychain.get('canary')).toBe('local-only')
    expect(second.authKeychain.get('canary')).toBeUndefined()
    first.authKeychain.delete('canary')
    expect(first.authKeychain.get('canary')).toBeUndefined()
    expect(() => first.vault.get('service', 'account')).toThrow('acceptance fixture has no vault')
    expect(() => first.vault.set('service', 'account', Buffer.alloc(32))).toThrow(
      'acceptance fixture has no vault'
    )
    expect(() => first.vault.delete('service', 'account')).toThrow(
      'acceptance fixture has no vault'
    )
  })
})
