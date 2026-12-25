// The CLI secret store (docs/specs/adea-cli.md, "Secret storage"): the file store reads through a
// descriptor it opened without following links, and every store reuses a read for a short time.
import { afterEach, describe, expect, test } from 'bun:test'
import { chmodSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  cachedSecretStore,
  CLI_SECRET_READ_CACHE_MS,
  createFileSecretStore,
  type CliSecretStoreError,
} from '../shell/src/cli/secret-store'
import { createInMemoryVaultKeyStore, type VaultKeyStore } from '../shell/src/dev-runtime/vault'
import { loadPiDeviceSeed } from '../shell/src/pi-device/identity'

const directories: string[] = []
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})
function scratch(): string {
  const directory = mkdtempSync(join(tmpdir(), 'adea-cli-secrets-'))
  directories.push(directory)
  return directory
}
const unix = process.platform !== 'win32'

describe.if(unix)('file secret store reads', () => {
  test('a secret file replaced by a link or a FIFO is refused, not followed or waited on', () => {
    const directory = join(scratch(), 'secrets')
    const store = createFileSecretStore(directory)
    store.set('svc', 'acct', Buffer.from('secret'))
    expect(store.get('svc', 'acct')).toEqual(Buffer.from('secret'))
    const [name] = readdirSync(directory)
    const path = join(directory, name!)
    const elsewhere = join(scratch(), 'other')
    writeFileSync(elsewhere, `${Buffer.from('planted').toString('base64')}\n`, { mode: 0o600 })
    rmSync(path)
    symlinkSync(elsewhere, path)
    const linked = (() => {
      try {
        store.get('svc', 'acct')
      } catch (error) {
        return error as CliSecretStoreError
      }
    })()
    expect(linked?.code).toBe('unsafe_permissions')
    rmSync(path)
    expect(Bun.spawnSync(['mkfifo', '-m', '600', path]).exitCode).toBe(0)
    expect(() => store.get('svc', 'acct')).toThrow(/must be a file/)
  })

  test('mode and owner are checked on the opened file', () => {
    const directory = join(scratch(), 'secrets')
    const store = createFileSecretStore(directory)
    store.set('svc', 'acct', Buffer.from('secret'))
    const path = join(directory, readdirSync(directory)[0]!)
    chmodSync(path, 0o644)
    expect(() => store.get('svc', 'acct')).toThrow(/mode 600/)
    // Absent stays absent.
    expect(store.get('svc', 'other')).toBeUndefined()
  })

  test('two processes that both find no device seed end up with one', () => {
    const directory = join(scratch(), 'secrets')
    const other = createFileSecretStore(directory)
    const own = createFileSecretStore(directory)
    // The other process mints between this one's read and its write.
    let theirs: Buffer | undefined
    const raced = cachedSecretStore({
      ...own,
      get(service, account) {
        const found = own.get(service, account)
        theirs ??= loadPiDeviceSeed(other)
        return found
      },
    })
    expect(loadPiDeviceSeed(raced)).toEqual(theirs!)
    expect(loadPiDeviceSeed(createFileSecretStore(directory))).toEqual(theirs!)
    // One owner-only secret file, and nothing left beside it.
    expect(readdirSync(directory)).toHaveLength(1)
  })

  test('only a missing directory reads as empty; one that cannot be read never mints a new seed', () => {
    const missing = createFileSecretStore(join(scratch(), 'secrets'))
    expect(missing.get('svc', 'acct')).toBeUndefined()
    // A file where the data directory was: the same class of failure as a directory whose owner
    // or disk refuses the read.
    const file = join(scratch(), 'data')
    writeFileSync(file, '')
    const unreadable = createFileSecretStore(join(file, 'secrets'))
    expect(() => unreadable.get('svc', 'acct')).toThrow(/ENOTDIR/)
  })
})

function counting(base: VaultKeyStore = createInMemoryVaultKeyStore()) {
  let reads = 0
  let fail = false
  const store: VaultKeyStore = {
    get(service, account) {
      reads += 1
      if (fail) throw new Error('store unavailable')
      return base.get(service, account)
    },
    set: (service, account, key) => base.set(service, account, key),
    delete: (service, account) => base.delete(service, account),
  }
  return {
    store,
    base,
    reads: () => reads,
    failing: (value: boolean) => {
      fail = value
    },
  }
}

describe('secret read cache', () => {
  test('a read is reused for the cache window, and only that long', () => {
    let at = 1_000
    const inner = counting()
    inner.base.set('svc', 'acct', Buffer.from('one'))
    const store = cachedSecretStore(inner.store, { now: () => at })
    expect(store.get('svc', 'acct')).toEqual(Buffer.from('one'))
    expect(store.get('svc', 'acct')).toEqual(Buffer.from('one'))
    expect(inner.reads()).toBe(1)
    // Another process writes: seen once the window has passed.
    inner.base.set('svc', 'acct', Buffer.from('two'))
    at += CLI_SECRET_READ_CACHE_MS - 1
    expect(store.get('svc', 'acct')).toEqual(Buffer.from('one'))
    at += 1
    expect(store.get('svc', 'acct')).toEqual(Buffer.from('two'))
    expect(inner.reads()).toBe(2)
    expect(CLI_SECRET_READ_CACHE_MS).toBeLessThanOrEqual(30_000)
  })

  test('its own write or delete is seen at once', () => {
    const inner = counting()
    const store = cachedSecretStore(inner.store, { now: () => 0 })
    expect(store.get('svc', 'acct')).toBeUndefined()
    store.set('svc', 'acct', Buffer.from('fresh'))
    expect(store.get('svc', 'acct')).toEqual(Buffer.from('fresh'))
    store.delete('svc', 'acct')
    expect(store.get('svc', 'acct')).toBeUndefined()
    expect(inner.reads()).toBe(3)
  })

  test('a failed read is never kept, and a scrubbed copy does not scrub the cache', () => {
    const inner = counting()
    inner.base.set('svc', 'acct', Buffer.from('seed'))
    const store = cachedSecretStore(inner.store, { now: () => 0 })
    inner.failing(true)
    expect(() => store.get('svc', 'acct')).toThrow('store unavailable')
    inner.failing(false)
    store.get('svc', 'acct')!.fill(0)
    expect(store.get('svc', 'acct')).toEqual(Buffer.from('seed'))
    expect(inner.reads()).toBe(2)
  })
})
