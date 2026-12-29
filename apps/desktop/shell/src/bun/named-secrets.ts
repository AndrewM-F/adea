// Secrets the owner gives ADEA while it runs, under names not known at boot (an installed app's
// tokens, a private app source's token), on Linux and Windows: kept in the OS credential store and
// nowhere else, as the Keychain keeps them on macOS.
//
// `VaultKeyStore` is synchronous and Bun.secrets is not, so each read or write is one short run of
// ADEA's own Bun that calls it and answers, like the `security` run macOS uses. The value goes over
// that process's stdin and stdout, never its arguments or environment. A write is read back before
// it counts. This is the only writer, so a value is kept in memory until the next write.
//
// Windows Credential Manager keeps short values only, so a longer one is kept there in parts, each
// under a name of its own, and the entry under the secret's name says how many there are.
import { insideSandbox } from '../flatpak-host'
import { randomBytes } from 'node:crypto'

import { DevAuthorityError } from '../dev-runtime/authority'
import type { OutsideKeyringSlots, VaultKeyStore } from '../dev-runtime/vault'
import { isolatedBunArgs } from '../isolated-bun'
import { fromKeyringText, toKeyringText } from '../keyring-text'
import { withTelemetryOptOut } from '../telemetry-opt-out'

const TIMEOUT_MS = 10_000

/**
 * How long "nothing is kept under this name" is believed. A locked Linux keyring answers the same,
 * so a secret is found again soon after the keyring is unlocked.
 */
const ABSENT_MS = 30_000

/** The most bytes one entry holds: `CRED_MAX_CREDENTIAL_BLOB_SIZE` on Windows. */
const ENTRY_MAX_BYTES = process.platform === 'win32' ? 5 * 512 : Infinity

/** What the entry of a value in parts holds: which write made them, and how many there are. */
const PARTS = /^adea-parts:([0-9a-f]{16}):(\d{1,3})$/

/** Cuts text into pieces of at most `bytes` UTF-8 bytes, never inside a character. */
function cut(text: string, bytes: number): readonly string[] {
  const parts: string[] = []
  let part = ''
  let size = 0
  for (const character of text) {
    const more = Buffer.byteLength(character)
    if (size + more > bytes) {
      parts.push(part)
      part = ''
      size = 0
    }
    part += character
    size += more
  }
  return [...parts, part]
}

// Runs under `bun -e`. It answers only `{ ok, value }`: the store's own error text may name accounts.
// A locked Linux keyring reads as empty but refuses a write: a delete that finds nothing writes once
// under a name of its own, so a secret behind the lock is never reported removed.
const SCRIPT = `
const { action, service, name, value } = JSON.parse(await Bun.stdin.text())
const answer = (reply) => process.stdout.write(JSON.stringify(reply))
try {
  if (action === 'set') await Bun.secrets.set({ service, name, value })
  if (action === 'delete') {
    if ((await Bun.secrets.get({ service, name })) === null) {
      const probe = { service, name: 'adea-write-check' }
      await Bun.secrets.set({ ...probe, value: '1' })
      await Bun.secrets.delete(probe)
    }
    await Bun.secrets.delete({ service, name })
  }
  answer({ ok: true, value: await Bun.secrets.get({ service, name }) })
} catch {
  answer({ ok: false })
}
`

type Request = Readonly<{
  action: 'get' | 'set' | 'delete'
  service: string
  name: string
  value?: string
}>
type Reply = Readonly<{ ok: boolean; value?: string | null }>

/** On Linux the keyring may be a plain-text file, which loses some characters (keyring-text.ts). */
const KEYRING_TEXT = process.platform === 'linux'

function askBun(asked: Request): Reply {
  const request =
    KEYRING_TEXT && asked.value !== undefined
      ? { ...asked, value: toKeyringText(asked.value) }
      : asked
  // In a Flatpak its runtime has the library this needs; the computer may not.
  const run = insideSandbox(() =>
    Bun.spawnSync([process.execPath, ...isolatedBunArgs(), '-e', SCRIPT], {
      env: withTelemetryOptOut(process.env),
      stdin: Buffer.from(JSON.stringify(request)),
      stdout: 'pipe',
      stderr: 'ignore',
      timeout: TIMEOUT_MS,
      windowsHide: true,
    })
  )
  try {
    const reply = JSON.parse(run.stdout.toString('utf8')) as Reply
    return KEYRING_TEXT && typeof reply.value === 'string'
      ? { ...reply, value: fromKeyringText(reply.value) }
      : reply
  } catch {
    return { ok: false }
  }
}

const keyOf = (service: string, name: string) => `${service}\u0000${name}`

export function createNamedSecretStore(
  ask: (request: Request) => Reply = askBun,
  now: () => number = Date.now,
  entryMaxBytes: number = ENTRY_MAX_BYTES
): VaultKeyStore {
  const known = new Map<string, Readonly<{ value: string | null; at: number }>>()
  const run = (request: Request): string | null => {
    const reply = ask(request)
    const value = reply.value ?? null
    if (!reply.ok || (request.action !== 'get' && value !== (request.value ?? null)))
      throw new DevAuthorityError(
        'auth_required',
        `the OS credential store refused to ${request.action}`
      )
    return value
  }
  const split = Number.isFinite(entryMaxBytes)
  /** The names of the parts the entry's value says there are; none for a value kept whole. */
  const partNames = (name: string, entry: string | null): readonly string[] => {
    const [, write, count] = (split && entry !== null && PARTS.exec(entry)) || []
    return Array.from({ length: Number(count ?? 0) }, (_, index) => `${name}#${write}.${index}`)
  }
  const removeParts = (service: string, names: readonly string[]) => {
    for (const name of names) run({ action: 'delete', service, name })
  }
  const read = (service: string, name: string): string | null => {
    const entry = run({ action: 'get', service, name })
    const names = partNames(name, entry)
    if (names.length === 0) return entry
    const parts = names.map((part) => run({ action: 'get', service, name: part }))
    return parts.includes(null) ? null : parts.join('')
  }
  const write = (service: string, name: string, value: string) => {
    const old = split ? partNames(name, run({ action: 'get', service, name })) : []
    const whole = !split || (Buffer.byteLength(value) <= entryMaxBytes && !PARTS.test(value))
    const parts = whole ? [] : cut(value, entryMaxBytes)
    const entry = whole ? value : `adea-parts:${randomBytes(8).toString('hex')}:${parts.length}`
    const names = whole ? [] : partNames(name, entry)
    try {
      // The entry last: until then the old value is the one that counts.
      names.forEach((part, index) =>
        run({ action: 'set', service, name: part, value: parts[index]! })
      )
      run({ action: 'set', service, name, value: entry })
    } catch (error) {
      try {
        removeParts(service, names)
      } catch {
        // The store stopped answering; the failure to save is what is said.
      }
      throw error
    }
    try {
      removeParts(service, old)
    } catch {
      // The new value is saved and is the one that is read; an old part nothing names stays behind.
    }
  }
  return {
    get(service, name) {
      const kept = known.get(keyOf(service, name))
      const fresh = kept && (kept.value !== null || now() - kept.at < ABSENT_MS)
      const value = fresh ? kept.value : read(service, name)
      if (!fresh) known.set(keyOf(service, name), { value, at: now() })
      return value === null ? undefined : Buffer.from(value, 'utf8')
    },
    set(service, name, secret) {
      const value = secret.toString('utf8')
      known.delete(keyOf(service, name))
      write(service, name, value)
      known.set(keyOf(service, name), { value, at: now() })
    },
    delete(service, name) {
      known.delete(keyOf(service, name))
      // The parts first: while the entry stands, a refused delete can be done again in full.
      if (split) removeParts(service, partNames(name, run({ action: 'get', service, name })))
      run({ action: 'delete', service, name })
      known.set(keyOf(service, name), { value: null, at: now() })
    },
  }
}

/** `slots`, and any name under one of these services, kept by `createNamedSecretStore`. */
export function withNamedSecrets(
  slots: OutsideKeyringSlots,
  services: readonly string[],
  named: VaultKeyStore = createNamedSecretStore()
): OutsideKeyringSlots {
  const storeOf = (service: string) => (services.includes(service) ? named : slots.store)
  return {
    holds: (service, account) => services.includes(service) || slots.holds(service, account),
    store: {
      get: (service, account) => storeOf(service).get(service, account),
      set: (service, account, secret) => storeOf(service).set(service, account, secret),
      delete: (service, account) => storeOf(service).delete(service, account),
    },
  }
}
