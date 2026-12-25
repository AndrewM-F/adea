// The secrets an owner gives installed apps on Linux and Windows: saved in the OS credential store
// under names the boot didn't know, and never reported saved when they weren't.
import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { resolveBootCredentialStore } from '../shell/src/bun/boot-credential-store'
import { createNamedSecretStore } from '../shell/src/bun/named-secrets'

type Ask = NonNullable<Parameters<typeof createNamedSecretStore>[0]>

const SERVICE = 'com.adea.desktop.app-secrets'
const NAME = 'dev.example.app/apiKey'

function memoryKeyring() {
  const items = new Map<string, string>()
  const asked: string[] = []
  const ask: Ask = ({ action, service, name, value }) => {
    asked.push(action)
    const key = `${service}|${name}`
    if (action === 'set') items.set(key, value!)
    if (action === 'delete') items.delete(key)
    return { ok: true, value: items.get(key) ?? null }
  }
  return { ask, asked, items }
}

describe('secrets kept by name', () => {
  test('one is saved, read by a later run, replaced and removed', () => {
    const { ask } = memoryKeyring()
    const store = createNamedSecretStore(ask)
    expect(store.get(SERVICE, NAME)).toBeUndefined()
    store.set(SERVICE, NAME, Buffer.from('fake ü 1'))
    expect(createNamedSecretStore(ask).get(SERVICE, NAME)?.toString()).toBe('fake ü 1')
    store.set(SERVICE, NAME, Buffer.from('fake 2'))
    expect(store.get(SERVICE, NAME)?.toString()).toBe('fake 2')
    store.delete(SERVICE, NAME)
    expect(createNamedSecretStore(ask).get(SERVICE, NAME)).toBeUndefined()
  })

  test('the credential store is asked once for a value, not at every read', () => {
    const { ask, asked } = memoryKeyring()
    const store = createNamedSecretStore(ask)
    store.get(SERVICE, NAME)
    store.get(SERVICE, NAME)
    expect(asked).toEqual(['get'])
  })

  test('a secret behind a locked keyring is found once the keyring is unlocked', () => {
    let clock = 0
    let locked = true
    const store = createNamedSecretStore(
      () => ({ ok: true, value: locked ? null : 'fake' }),
      () => clock
    )
    expect(store.get(SERVICE, NAME)).toBeUndefined()
    locked = false
    clock += 60_000
    expect(store.get(SERVICE, NAME)?.toString()).toBe('fake')
  })

  test('a refusal, or a write that didn’t stay, is an error', () => {
    const refusing = createNamedSecretStore(() => ({ ok: false }))
    expect(() => refusing.get(SERVICE, NAME)).toThrow('refused to get')
    expect(() => refusing.set(SERVICE, NAME, Buffer.from('fake'))).toThrow('refused to set')
    const forgetting = createNamedSecretStore(() => ({ ok: true, value: null }))
    expect(() => forgetting.set(SERVICE, NAME, Buffer.from('fake'))).toThrow('refused to set')
  })
})

describe('where an entry holds little', () => {
  const ENTRY = 2_560
  const long = (size: number) => Buffer.from(`fake ${'ü'.repeat(size)} end`)

  test('a longer secret is kept in parts, and nothing of it stays once it goes', () => {
    const { ask, items } = memoryKeyring()
    const open = () => createNamedSecretStore(ask, Date.now, ENTRY)
    open().set(SERVICE, NAME, long(5_000))
    expect(items.size).toBeGreaterThan(4)
    for (const value of items.values()) expect(Buffer.byteLength(value)).toBeLessThanOrEqual(ENTRY)
    expect(open().get(SERVICE, NAME)).toEqual(long(5_000))
    open().set(SERVICE, NAME, long(2_000))
    expect(items.size).toBe(3)
    expect(open().get(SERVICE, NAME)).toEqual(long(2_000))
    open().set(SERVICE, NAME, Buffer.from('fake short'))
    expect([...items.values()]).toEqual(['fake short'])
    open().set(SERVICE, NAME, long(5_000))
    open().delete(SERVICE, NAME)
    expect(items.size).toBe(0)
  })

  test('one that could not be saved whole leaves the old one', () => {
    const { ask, items } = memoryKeyring()
    createNamedSecretStore(ask, Date.now, ENTRY).set(SERVICE, NAME, Buffer.from('fake old'))
    let writes = 0
    const full: Ask = (request) =>
      request.action === 'set' && ++writes > 2 ? { ok: false } : ask(request)
    const store = createNamedSecretStore(full, Date.now, ENTRY)
    expect(() => store.set(SERVICE, NAME, long(5_000))).toThrow('refused to set')
    expect(store.get(SERVICE, NAME)?.toString()).toBe('fake old')
    expect(items.size).toBe(1)
  })
})

test('the boot store refuses a name no service holds', async () => {
  if (process.platform === 'darwin') return
  const items = new Map<string, string>()
  const dataDir = mkdtempSync(join(tmpdir(), 'adea-named-secrets-'))
  const { store } = await resolveBootCredentialStore({
    dataDir,
    runtimeVersion: Bun.version,
    namedSecretServices: [SERVICE],
    secrets: {
      get: async ({ service, name }) => items.get(`${service}|${name}`) ?? null,
      set: async ({ service, name, value }) => void items.set(`${service}|${name}`, value),
    },
  })
  rmSync(dataDir, { recursive: true, force: true })
  expect(() => store.set('com.adea.desktop.other', NAME, Buffer.from('fake'))).toThrow(
    'unknown key slot'
  )
})

const realKeyring =
  process.platform === 'linux' &&
  ['gnome-keyring-daemon', 'dbus-run-session'].every((program) => Bun.which(program))

test.skipIf(!realKeyring)(
  'a real Secret Service keeps an app’s secret across starts, and no file holds it in the clear',
  () => {
    const home = mkdtempSync(join(tmpdir(), 'adea-keyring-'))
    const runtimeDir = join(home, 'run')
    mkdirSync(runtimeDir, { mode: 0o700 })
    const start = (code: string) =>
      `"$1" -e ${JSON.stringify(
        `const { resolveBootCredentialStore } = await import('${join(import.meta.dir, '../shell/src/bun/boot-credential-store.ts')}'); const { store, degraded } = await resolveBootCredentialStore({ dataDir: '${home}/data', runtimeVersion: Bun.version, namedSecretServices: ['${SERVICE}'] }); if (degraded) throw new Error('degraded'); ${code}`
      )}`
    const script = [
      'eval "$(printf test | gnome-keyring-daemon --unlock --components=secrets 2>/dev/null)"',
      start(`store.set('${SERVICE}', '${NAME}', Buffer.from('fake-real-value'))`),
      start(`console.log(String(store.get('${SERVICE}', '${NAME}')))`),
      start(`store.delete('${SERVICE}', '${NAME}')`),
      start(`console.log(String(store.get('${SERVICE}', '${NAME}')))`),
    ].join(' && ')
    try {
      const run = Bun.spawnSync(
        ['dbus-run-session', '--', 'bash', '-c', script, 'test', process.execPath],
        {
          env: { ...process.env, HOME: home, XDG_DATA_HOME: home, XDG_RUNTIME_DIR: runtimeDir },
          stderr: 'pipe',
        }
      )
      expect([run.stdout.toString(), run.exitCode]).toEqual(['fake-real-value\nundefined\n', 0])
      for (const entry of readdirSync(home, { recursive: true, withFileTypes: true }))
        if (entry.isFile())
          expect(readFileSync(join(entry.parentPath, entry.name)).includes('fake-real-value')).toBe(
            false
          )
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  },
  30_000
)

test.skipIf(!realKeyring || !Bun.which('gdbus'))(
  'a secret behind a locked keyring is never reported removed',
  () => {
    const home = mkdtempSync(join(tmpdir(), 'adea-keyring-'))
    const runtimeDir = join(home, 'run')
    mkdirSync(runtimeDir, { mode: 0o700 })
    const code = `
      const { createNamedSecretStore } = await import('${join(import.meta.dir, '../shell/src/bun/named-secrets.ts')}')
      const store = createNamedSecretStore()
      store.delete('${SERVICE}', 'never-kept')
      store.set('${SERVICE}', '${NAME}', Buffer.from('fake-real-value'))
      Bun.spawnSync(['gdbus', 'call', '--session', '-d', 'org.freedesktop.secrets',
        '-o', '/org/freedesktop/secrets', '-m', 'org.freedesktop.Secret.Service.Lock',
        "['/org/freedesktop/secrets/collection/login']"])
      try { store.delete('${SERVICE}', '${NAME}'); console.log('removed') }
      catch (error) { console.log(error.message) }`
    const script = [
      'eval "$(printf test | gnome-keyring-daemon --unlock --components=secrets 2>/dev/null)"',
      '"$1" -e "$2"',
    ].join(' && ')
    const { DISPLAY: _display, WAYLAND_DISPLAY: _wayland, ...env } = process.env
    try {
      const run = Bun.spawnSync(
        ['dbus-run-session', '--', 'bash', '-c', script, 'test', process.execPath, code],
        {
          env: { ...env, HOME: home, XDG_DATA_HOME: home, XDG_RUNTIME_DIR: runtimeDir },
          stderr: 'pipe',
        }
      )
      expect([run.stdout.toString(), run.exitCode]).toEqual([
        'the OS credential store refused to delete\n',
        0,
      ])
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  },
  30_000
)
