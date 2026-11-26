// How a lane profile's cookie values are sealed per platform (#610): Linux's basic password store
// (what `--password-store=basic` makes the lane's browser use), and Windows' AES-256-GCM under a
// DPAPI-sealed `Local State` key. DPAPI is scripted; no PowerShell runs here.
import { describe, expect, test } from 'bun:test'
import { createCipheriv } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  decryptChromiumValue,
  deriveLinuxChromiumKey,
} from '../shell/src/dev-runtime/browser/cookie-sources'
import {
  basicLaneCipher,
  dpapiScript,
  gcmCipher,
  laneCookieKeyArgv,
  windowsLaneCipher,
  type Dpapi,
  type LaneCookieCipher,
} from '../shell/src/dev-runtime/browser/lane-cookie-cipher'

function cipherOf(result: Awaited<ReturnType<typeof windowsLaneCipher>>): LaneCookieCipher {
  if ('unavailable' in result) throw new Error(result.unavailable)
  return result
}

/** A stand-in DPAPI: a reversible mask, and a record of how often it was asked. */
function fakeDpapi(options: { refuse?: boolean } = {}) {
  const calls = { protect: 0, unprotect: 0 }
  const mask = (data: Uint8Array) => Buffer.from(data).map((byte) => byte ^ 0x5a)
  const dpapi: Dpapi = {
    protect: async (data) => {
      calls.protect += 1
      return options.refuse ? null : mask(data)
    },
    unprotect: async (data) => {
      calls.unprotect += 1
      return options.refuse ? null : mask(data)
    },
  }
  return { dpapi, calls }
}

function withProfile(run: (directory: string) => Promise<void>): Promise<void> {
  const directory = mkdtempSync(join(tmpdir(), 'adea-lane-cipher-'))
  return run(directory).finally(() => rmSync(directory, { recursive: true, force: true }))
}

describe('the Linux lane cipher', () => {
  test("seals values as Chromium's basic store does, so the lane's browser opens them", () => {
    const cipher = basicLaneCipher()
    const sealed = cipher.encrypt('lane-value', '.example.com')
    expect(Buffer.from(sealed.subarray(0, 3)).toString()).toBe('v10')
    // Chromium's own read: the "peanuts" key, one iteration, the host hash stripped.
    expect(
      decryptChromiumValue(sealed, deriveLinuxChromiumKey('peanuts'), {
        hostKey: '.example.com',
        hashPrefixed: true,
      })
    ).toBe('lane-value')
    expect(cipher.decrypt(sealed, '.example.com')).toBe('lane-value')
    // Under another host the hash does not match: refused, never misread.
    expect(
      decryptChromiumValue(sealed, deriveLinuxChromiumKey('peanuts'), {
        hostKey: '.other.com',
        hashPrefixed: true,
      })
    ).toBeNull()
  })

  test("only Linux needs a flag on the lane's browser", () => {
    expect(laneCookieKeyArgv('linux')).toEqual(['--password-store=basic'])
    expect(laneCookieKeyArgv('darwin')).toEqual([])
    expect(laneCookieKeyArgv('win32')).toEqual([])
  })
})

describe('the Windows lane cipher', () => {
  test('a new profile gets a fresh DPAPI-sealed key in Local State, beside what it holds', () =>
    withProfile(async (directory) => {
      writeFileSync(join(directory, 'Local State'), JSON.stringify({ browser: { kept: true } }))
      const { dpapi, calls } = fakeDpapi()
      const first = cipherOf(await windowsLaneCipher(directory, dpapi))
      const sealed = first.encrypt('windows-value', 'github.com')
      expect(Buffer.from(sealed.subarray(0, 3)).toString()).toBe('v10')

      const state = JSON.parse(readFileSync(join(directory, 'Local State'), 'utf8'))
      expect(state.browser).toEqual({ kept: true })
      const stored = Buffer.from(state.os_crypt.encrypted_key, 'base64')
      expect(stored.subarray(0, 5).toString()).toBe('DPAPI')
      expect(stored).toHaveLength(5 + 32)
      expect(JSON.stringify(state)).not.toContain('windows-value')

      // The next open unseals the same key rather than minting another.
      const second = cipherOf(await windowsLaneCipher(directory, dpapi))
      expect(second.decrypt(sealed, 'github.com')).toBe('windows-value')
      expect(calls).toEqual({ protect: 1, unprotect: 1 })
    }))

  test('a value sealed the way Chrome seals it on Windows opens', () => {
    const key = Buffer.alloc(32, 7)
    const nonce = Buffer.alloc(12, 3)
    const cipher = createCipheriv('aes-256-gcm', key, nonce)
    const body = Buffer.concat([cipher.update('no-hash-value'), cipher.final()])
    const sealed = Buffer.concat([Buffer.from('v10'), nonce, body, cipher.getAuthTag()])
    expect(gcmCipher(key).decrypt(sealed, 'a.test')).toBe('no-hash-value')
    expect(gcmCipher(Buffer.alloc(32, 8)).decrypt(sealed, 'a.test')).toBeNull()
    // A "v20" app-bound value is not one this key opens.
    expect(
      gcmCipher(key).decrypt(Buffer.concat([Buffer.from('v20'), sealed.subarray(3)]), 'a.test')
    ).toBeNull()
  })

  test('a refused DPAPI, a foreign key and a broken Local State are typed, and nothing is written', () =>
    withProfile(async (directory) => {
      expect(await windowsLaneCipher(directory, fakeDpapi({ refuse: true }).dpapi)).toEqual({
        unavailable: 'DPAPI could not seal a key for the lane profile',
      })
      expect(() => readFileSync(join(directory, 'Local State'))).toThrow()

      writeFileSync(
        join(directory, 'Local State'),
        JSON.stringify({
          os_crypt: { encrypted_key: Buffer.from('NOTDPAPIkey').toString('base64') },
        })
      )
      expect(await windowsLaneCipher(directory, fakeDpapi().dpapi)).toEqual({
        unavailable: "the lane profile's key is not a DPAPI key",
      })

      writeFileSync(join(directory, 'Local State'), '{not json')
      expect(await windowsLaneCipher(directory, fakeDpapi().dpapi)).toEqual({
        unavailable: "the lane profile's Local State is not JSON",
      })
      expect(readFileSync(join(directory, 'Local State'), 'utf8')).toBe('{not json')
    }))

  test('the DPAPI script is fixed, current-user scoped, and reads its data from stdin', () => {
    const script = dpapiScript('Unprotect')
    expect(script).toContain('[Security.Cryptography.ProtectedData]::Unprotect(')
    expect(script).toContain('DataProtectionScope]::CurrentUser')
    expect(script).toContain('[Console]::In.ReadToEnd()')
  })
})
