// How a lane profile's cookie values are sealed on each platform (#610).
//
// The lane store writes the profile's own Chromium cookie database, so it must seal each value
// the way the lane's browser will open it:
//
//   - macOS: AES-128-CBC under a key from the "Chromium Safe Storage" Keychain item.
//   - Linux: the lane's browser runs with `--password-store=basic`, which seals "v10" values
//     under the fixed "peanuts" password. A keyring would make an import depend on whichever
//     Secret Service the desktop runs, and a headless lane has no session to unlock one.
//   - Windows: AES-256-GCM under the 32-byte key in the profile's `Local State`, itself sealed
//     with DPAPI for the current user. A profile that has never run gets a fresh key, sealed the
//     same way, so the browser reads it as its own.
//
// Every scheme prepends the SHA-256 of the host to the plaintext and checks it on the way back,
// so a value read under a wrong key is refused rather than returned. No value is ever logged.
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import {
  CHROMIUM_LINUX_V10_PASSWORD,
  decryptChromiumValue,
  deriveChromiumKey,
  deriveLinuxChromiumKey,
  readKeychainSecretWithSecurity,
  type KeychainSecretReader,
} from './cookie-sources'

export type LaneCookieCipher = Readonly<{
  encrypt: (value: string, hostKey: string) => Uint8Array
  /** Null when the value is not one this key sealed. */
  decrypt: (encrypted: Uint8Array, hostKey: string) => string | null
}>

/** A cipher, or why there is none. The message names the key store, never a value. */
export type LaneCookieCipherResult = LaneCookieCipher | Readonly<{ unavailable: string }>

/**
 * The flags a lane's browser needs so its cookie values are sealed the way this module seals
 * them. Only Linux needs one.
 */
export function laneCookieKeyArgv(platform: NodeJS.Platform): string[] {
  return platform === 'linux' ? ['--password-store=basic'] : []
}

function hashed(value: string, hostKey: string): Buffer {
  return Buffer.concat([createHash('sha256').update(hostKey).digest(), Buffer.from(value)])
}

/** AES-128-CBC with a 16-space IV and the "v10" marker: the macOS and Linux scheme. */
function cbcCipher(key: Buffer): LaneCookieCipher {
  return {
    encrypt(value, hostKey) {
      const cipher = createCipheriv('aes-128-cbc', key, Buffer.alloc(16, ' '))
      return Buffer.concat([
        Buffer.from('v10', 'utf8'),
        cipher.update(hashed(value, hostKey)),
        cipher.final(),
      ])
    },
    decrypt: (encrypted, hostKey) => decryptChromiumValue(encrypted, key, { hostKey }),
  }
}

/** macOS: the key from the lane browser's Keychain item. */
export async function keychainLaneCipher(
  service: string,
  reader: KeychainSecretReader = readKeychainSecretWithSecurity
): Promise<LaneCookieCipherResult> {
  const secret = await reader(service)
  if (secret === null)
    return {
      unavailable: `the "${service}" Keychain item could not be read; cookies are never written unencrypted`,
    }
  return cbcCipher(deriveChromiumKey(secret))
}

/** Linux: the basic password store's fixed key, matching `--password-store=basic`. */
export function basicLaneCipher(): LaneCookieCipher {
  return cbcCipher(deriveLinuxChromiumKey(CHROMIUM_LINUX_V10_PASSWORD))
}

/** DPAPI for the current user. Null is a refusal or no DPAPI on this host. */
export type Dpapi = Readonly<{
  protect: (data: Uint8Array) => Promise<Uint8Array | null>
  unprotect: (data: Uint8Array) => Promise<Uint8Array | null>
}>

const DPAPI_PREFIX = Buffer.from('DPAPI', 'utf8')
const GCM_NONCE = 12
const GCM_TAG = 16

/** AES-256-GCM with a 12-byte nonce and the "v10" marker: the Windows scheme. */
export function gcmCipher(key: Uint8Array): LaneCookieCipher {
  return {
    encrypt(value, hostKey) {
      const nonce = randomBytes(GCM_NONCE)
      const cipher = createCipheriv('aes-256-gcm', key, nonce)
      const body = Buffer.concat([cipher.update(hashed(value, hostKey)), cipher.final()])
      return Buffer.concat([Buffer.from('v10', 'utf8'), nonce, body, cipher.getAuthTag()])
    },
    decrypt(encrypted, hostKey) {
      const bytes = Buffer.from(encrypted)
      if (bytes.length < 3 + GCM_NONCE + GCM_TAG) return null
      if (bytes.subarray(0, 3).toString('utf8') !== 'v10') return null
      try {
        const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(3, 3 + GCM_NONCE))
        decipher.setAuthTag(bytes.subarray(bytes.length - GCM_TAG))
        const plaintext = Buffer.concat([
          decipher.update(bytes.subarray(3 + GCM_NONCE, bytes.length - GCM_TAG)),
          decipher.final(),
        ])
        const hash = createHash('sha256').update(hostKey).digest()
        return (
          plaintext.length >= 32 && plaintext.subarray(0, 32).equals(hash)
            ? plaintext.subarray(32)
            : plaintext
        ).toString('utf8')
      } catch {
        return null
      }
    },
  }
}

const MAX_LOCAL_STATE_BYTES = 8 * 1024 * 1024

/**
 * Windows: the profile's `Local State` key, unsealed with DPAPI. A profile with no key yet gets a
 * fresh one, sealed and written into `Local State` beside what the file already holds.
 */
export async function windowsLaneCipher(
  profileDirectory: string,
  dpapi: Dpapi = powershellDpapi
): Promise<LaneCookieCipherResult> {
  const path = join(profileDirectory, 'Local State')
  let state: Record<string, unknown> = {}
  let text: string | undefined
  try {
    text = readFileSync(path, 'utf8')
  } catch {
    text = undefined
  }
  if (text !== undefined) {
    if (text.length > MAX_LOCAL_STATE_BYTES)
      return { unavailable: "the lane profile's Local State is too large to read" }
    try {
      const parsed = JSON.parse(text) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed))
        state = parsed as Record<string, unknown>
      else return { unavailable: "the lane profile's Local State is not a JSON object" }
    } catch {
      return { unavailable: "the lane profile's Local State is not JSON" }
    }
  }
  const osCrypt =
    state.os_crypt && typeof state.os_crypt === 'object'
      ? (state.os_crypt as Record<string, unknown>)
      : {}
  if (typeof osCrypt.encrypted_key === 'string') {
    const sealed = Buffer.from(osCrypt.encrypted_key, 'base64')
    if (!sealed.subarray(0, DPAPI_PREFIX.length).equals(DPAPI_PREFIX))
      return { unavailable: "the lane profile's key is not a DPAPI key" }
    const key = await dpapi.unprotect(sealed.subarray(DPAPI_PREFIX.length))
    if (!key || key.byteLength !== 32)
      return { unavailable: "DPAPI could not unseal the lane profile's key" }
    return gcmCipher(key)
  }
  const key = randomBytes(32)
  const sealed = await dpapi.protect(key)
  if (!sealed) return { unavailable: 'DPAPI could not seal a key for the lane profile' }
  const next = {
    ...state,
    os_crypt: {
      ...osCrypt,
      encrypted_key: Buffer.concat([DPAPI_PREFIX, Buffer.from(sealed)]).toString('base64'),
    },
  }
  try {
    mkdirSync(profileDirectory, { recursive: true, mode: 0o700 })
    const temporary = `${path}.adea-${process.pid}`
    writeFileSync(temporary, JSON.stringify(next), { mode: 0o600 })
    renameSync(temporary, path)
  } catch {
    return { unavailable: "the lane profile's Local State could not be written" }
  }
  return gcmCipher(key)
}

const DPAPI_TIMEOUT_MS = 30_000
const MAX_DPAPI_BYTES = 64 * 1024

/** The PowerShell that seals or unseals the base64 on stdin and writes base64 to stdout. */
export function dpapiScript(direction: 'Protect' | 'Unprotect'): string {
  return [
    'Add-Type -AssemblyName System.Security',
    '$b = [Convert]::FromBase64String([Console]::In.ReadToEnd().Trim())',
    `$o = [Security.Cryptography.ProtectedData]::${direction}($b, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)`,
    '[Console]::Out.Write([Convert]::ToBase64String($o))',
  ].join('; ')
}

async function runDpapi(
  direction: 'Protect' | 'Unprotect',
  data: Uint8Array
): Promise<Uint8Array | null> {
  try {
    const proc = Bun.spawn(
      [
        'powershell.exe',
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-Command',
        dpapiScript(direction),
      ],
      {
        stdin: Buffer.from(Buffer.from(data).toString('base64'), 'utf8'),
        stdout: 'pipe',
        stderr: 'ignore',
        timeout: DPAPI_TIMEOUT_MS,
      }
    )
    const [text, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited])
    if (code !== 0 || proc.signalCode || text.length === 0 || text.length > MAX_DPAPI_BYTES)
      return null
    const out = Buffer.from(text.trim(), 'base64')
    return out.byteLength > 0 ? out : null
  } catch {
    return null
  }
}

/** The production DPAPI: Windows PowerShell's ProtectedData, one bounded run per call. */
export const powershellDpapi: Dpapi = {
  protect: (data) => runDpapi('Protect', data),
  unprotect: (data) => runDpapi('Unprotect', data),
}
