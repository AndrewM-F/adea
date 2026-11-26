// Cookie sources on Linux and Windows (#610): the profile layouts each platform keeps, the Linux
// key schemes ("v10" under the fixed password, "v11" under the Secret Service secret), the meta
// version that decides the domain hash, and the typed states when a key cannot be had. Every
// store is a SQLite fixture built here; the Secret Service is scripted, never the host's.
import { describe, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { createCipheriv, createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  countCookieDomains,
  deriveLinuxChromiumKey,
  detectCookieSources,
  readCookieSource,
  readSecretServiceSecret,
  type BoundedRunner,
  type DetectedCookieSource,
  type SecretLookup,
  type SecretLookupResult,
} from '../shell/src/dev-runtime/browser/cookie-sources'
import { removeScratch } from './support/remove-scratch'

const LINUX = { platform: 'linux', env: {} } as const
const WINDOWS = { platform: 'win32', env: {} } as const
const KEYRING_SECRET = 'keyring-safe-storage-secret'

function withHome(run: (home: string) => Promise<void> | void): Promise<void> {
  const home = mkdtempSync(join(tmpdir(), 'adea-cookie-platforms-'))
  return Promise.resolve(run(home)).finally(() => removeScratch(home))
}

type Row = Readonly<{ host: string; name: string; value: string; prefix: 'v10' | 'v11' }>

/** Seals a value as Linux Chromium does: AES-128-CBC, 16-space IV, the domain hash when `hashed`. */
function seal(row: Row, hashed: boolean): Buffer {
  const key = deriveLinuxChromiumKey(row.prefix === 'v10' ? 'peanuts' : KEYRING_SECRET)
  const cipher = createCipheriv('aes-128-cbc', key, Buffer.alloc(16, ' '))
  const body = Buffer.concat([
    hashed ? createHash('sha256').update(row.host).digest() : Buffer.alloc(0),
    Buffer.from(row.value),
  ])
  return Buffer.concat([Buffer.from(row.prefix), cipher.update(body), cipher.final()])
}

/** A Chromium cookie store with a meta table at `version`, as current Linux builds write it. */
function chromiumStore(path: string, rows: readonly Row[], version = 24): void {
  mkdirSync(join(path, '..'), { recursive: true })
  const database = new Database(path)
  database.exec('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT)')
  database.query("INSERT INTO meta VALUES ('version', $v)").run({ $v: String(version) })
  database.exec(`CREATE TABLE cookies (
    host_key TEXT, name TEXT, encrypted_value BLOB, value TEXT, path TEXT, expires_utc INTEGER,
    is_secure INTEGER, is_httponly INTEGER, samesite INTEGER, top_frame_site_key TEXT,
    has_cross_site_ancestor INTEGER
  )`)
  const insert = database.query(
    "INSERT INTO cookies VALUES ($host, $name, $sealed, '', '/', 0, 1, 0, 1, '', 0)"
  )
  for (const row of rows)
    insert.run({ $host: row.host, $name: row.name, $sealed: seal(row, version >= 24) })
  database.close()
}

function firefoxStore(path: string, host: string): void {
  mkdirSync(join(path, '..'), { recursive: true })
  const database = new Database(path)
  database.exec(`CREATE TABLE moz_cookies (
    host TEXT, name TEXT, value TEXT, path TEXT, expiry INTEGER,
    isSecure INTEGER, isHttpOnly INTEGER, sameSite INTEGER
  )`)
  database
    .query("INSERT INTO moz_cookies VALUES ($host, 'sid', 'firefox-value', '/', 0, 1, 1, 1)")
    .run({ $host: host })
  database.close()
}

/** A scripted Secret Service that records each lookup it was asked for. */
function secretService(answer: SecretLookupResult) {
  const asked: SecretLookup[] = []
  return {
    asked,
    reader: async (lookup: SecretLookup) => {
      asked.push(lookup)
      return answer
    },
  }
}

function source(sources: readonly DetectedCookieSource[], id: string): DetectedCookieSource {
  const found = sources.find((candidate) => candidate.id === id)
  if (!found) throw new Error(`no source ${id} in ${sources.map((s) => s.id).join(', ')}`)
  return found
}

describe('Linux detection', () => {
  test('each Chromium profile under ~/.config is its own source, keyed by the Secret Service', () =>
    withHome((home) => {
      const chrome = join(home, '.config', 'google-chrome')
      chromiumStore(join(chrome, 'Default', 'Cookies'), [])
      chromiumStore(join(chrome, 'Profile 1', 'Network', 'Cookies'), [])
      writeFileSync(
        join(chrome, 'Local State'),
        JSON.stringify({ profile: { info_cache: { 'Profile 1': { name: 'Work' } } } })
      )
      chromiumStore(join(home, '.config', 'chromium', 'Default', 'Cookies'), [])
      chromiumStore(
        join(home, '.config', 'BraveSoftware', 'Brave-Browser', 'Default', 'Cookies'),
        []
      )
      chromiumStore(join(home, '.config', 'microsoft-edge', 'Default', 'Cookies'), [])
      // A macOS layout on a Linux host is not looked at.
      chromiumStore(
        join(home, 'Library', 'Application Support', 'Google', 'Chrome', 'Default', 'Cookies'),
        []
      )

      const sources = detectCookieSources(home, LINUX)
      expect(sources.map(({ id, label, availability }) => ({ id, label, availability }))).toEqual([
        { id: 'chrome:Default', label: 'Chrome · Default', availability: 'available' },
        { id: 'chrome:Profile 1', label: 'Chrome · Work', availability: 'available' },
        { id: 'chromium:Default', label: 'Chromium', availability: 'available' },
        { id: 'brave:Default', label: 'Brave', availability: 'available' },
        { id: 'edge:Default', label: 'Edge', availability: 'available' },
      ])
      expect(source(sources, 'chrome:Default').keyScheme).toEqual({
        kind: 'linux_secret_service',
        lookup: {
          applications: ['chrome'],
          service: 'Chrome Safe Storage',
          kwalletFolder: 'Chrome Keys',
        },
      })
      expect(source(sources, 'edge:Default').keyScheme).toMatchObject({
        lookup: { service: 'Microsoft Edge Safe Storage', kwalletFolder: 'Microsoft Edge Keys' },
      })
    }))

  test('an absolute XDG_CONFIG_HOME moves the Chromium roots; a relative one is ignored', () =>
    withHome((home) => {
      const xdg = join(home, 'xdg')
      chromiumStore(join(xdg, 'google-chrome', 'Default', 'Cookies'), [])
      expect(
        detectCookieSources(home, { platform: 'linux', env: { XDG_CONFIG_HOME: xdg } }).map(
          (s) => s.id
        )
      ).toEqual(['chrome:Default'])
      expect(
        detectCookieSources(home, { platform: 'linux', env: { XDG_CONFIG_HOME: 'xdg' } })
      ).toEqual([])
    }))

  test('Firefox profiles are found natively, under XDG, in the snap and in the Flatpak', () =>
    withHome((home) => {
      const native = join(home, '.mozilla', 'firefox')
      firefoxStore(join(native, 'ab12.default-release', 'cookies.sqlite'), '.example.com')
      writeFileSync(
        join(native, 'profiles.ini'),
        '[General]\nStartWithLastProfile=1\n\n[Profile0]\nName=default-release\nIsRelative=1\nPath=ab12.default-release\n'
      )
      firefoxStore(
        join(home, '.config', 'mozilla', 'firefox', 'xd34.default', 'cookies.sqlite'),
        '.example.com'
      )
      firefoxStore(
        join(
          home,
          'snap',
          'firefox',
          'common',
          '.mozilla',
          'firefox',
          'sn56.default',
          'cookies.sqlite'
        ),
        '.example.com'
      )
      firefoxStore(
        join(
          home,
          '.var',
          'app',
          'org.mozilla.firefox',
          '.mozilla',
          'firefox',
          'fp78.default',
          'cookies.sqlite'
        ),
        '.example.com'
      )
      // A profile directory without a store is not a source.
      mkdirSync(join(native, 'empty.profile'), { recursive: true })

      expect(
        detectCookieSources(home, LINUX).map(({ id, label, kind, availability }) => ({
          id,
          label,
          kind,
          availability,
        }))
      ).toEqual([
        {
          id: 'firefox:ab12.default-release',
          label: 'Firefox · default-release',
          kind: 'firefox',
          availability: 'available',
        },
        {
          id: 'firefox:xdg:xd34.default',
          label: 'Firefox · xd34.default',
          kind: 'firefox',
          availability: 'available',
        },
        {
          id: 'firefox:snap:sn56.default',
          label: 'Firefox Snap · sn56.default',
          kind: 'firefox',
          availability: 'available',
        },
        {
          id: 'firefox:flatpak:fp78.default',
          label: 'Firefox Flatpak · fp78.default',
          kind: 'firefox',
          availability: 'available',
        },
      ])
    }))
})

describe('Linux reading', () => {
  test('"v10" values open under the fixed password without asking the Secret Service', () =>
    withHome(async (home) => {
      chromiumStore(join(home, '.config', 'chromium', 'Default', 'Cookies'), [
        { host: '.example.com', name: 'sid', value: 'basic-value', prefix: 'v10' },
      ])
      const keyring = secretService({ state: 'unavailable', reason: 'none' })
      const result = await readCookieSource(
        source(detectCookieSources(home, LINUX), 'chromium:Default'),
        { secretService: keyring.reader }
      )
      expect(result).toMatchObject({ ok: true, cookies: [{ name: 'sid', value: 'basic-value' }] })
      expect(keyring.asked).toEqual([])
    }))

  test('"v11" values open under the Secret Service secret, asked for once', () =>
    withHome(async (home) => {
      chromiumStore(join(home, '.config', 'google-chrome', 'Default', 'Cookies'), [
        { host: '.example.com', name: 'a', value: 'keyring-one', prefix: 'v11' },
        { host: 'github.com', name: 'b', value: 'keyring-two', prefix: 'v11' },
        { host: '.example.com', name: 'c', value: 'basic-three', prefix: 'v10' },
      ])
      const keyring = secretService({ state: 'found', secret: KEYRING_SECRET })
      const result = await readCookieSource(
        source(detectCookieSources(home, LINUX), 'chrome:Default'),
        { secretService: keyring.reader }
      )
      expect(result.ok).toBe(true)
      if (!result.ok) return
      expect(result.cookies.map((cookie) => [cookie.name, cookie.value])).toEqual([
        ['a', 'keyring-one'],
        ['b', 'keyring-two'],
        ['c', 'basic-three'],
      ])
      expect(keyring.asked).toEqual([
        { applications: ['chrome'], service: 'Chrome Safe Storage', kwalletFolder: 'Chrome Keys' },
      ])
    }))

  test('a store before meta version 24 has no domain hash to strip', () =>
    withHome(async (home) => {
      chromiumStore(
        join(home, '.config', 'chromium', 'Default', 'Cookies'),
        [{ host: '.example.com', name: 'old', value: 'x'.repeat(40), prefix: 'v10' }],
        23
      )
      const result = await readCookieSource(
        source(detectCookieSources(home, LINUX), 'chromium:Default')
      )
      expect(result).toMatchObject({ ok: true, cookies: [{ value: 'x'.repeat(40) }] })
    }))

  test('a wrong secret is a typed decryption failure: the domain hash does not match', () =>
    withHome(async (home) => {
      chromiumStore(join(home, '.config', 'google-chrome', 'Default', 'Cookies'), [
        { host: '.example.com', name: 'a', value: 'keyring-one', prefix: 'v11' },
      ])
      const keyring = secretService({ state: 'found', secret: 'some-other-secret' })
      const result = await readCookieSource(
        source(detectCookieSources(home, LINUX), 'chrome:Default'),
        { secretService: keyring.reader }
      )
      expect(result).toMatchObject({
        ok: false,
        code: 'decryption_failed',
        remediation: { action: 'cookieImport.unlockKeyringAndRetry' },
      })
      expect(JSON.stringify(result)).not.toContain('keyring-one')
    }))

  test('no secret, or no Secret Service, is a typed state and never a partial import', () =>
    withHome(async (home) => {
      chromiumStore(join(home, '.config', 'google-chrome', 'Default', 'Cookies'), [
        { host: '.example.com', name: 'a', value: 'keyring-one', prefix: 'v11' },
        { host: '.example.com', name: 'c', value: 'basic-three', prefix: 'v10' },
      ])
      const chrome = source(detectCookieSources(home, LINUX), 'chrome:Default')
      const missing = await readCookieSource(chrome, {
        secretService: secretService({ state: 'not_found' }).reader,
      })
      expect(missing).toMatchObject({
        ok: false,
        code: 'secret_not_found',
        remediation: { action: 'cookieImport.unlockKeyringAndRetry' },
      })
      const absent = await readCookieSource(chrome, {
        secretService: secretService({ state: 'unavailable', reason: 'no D-Bus session' }).reader,
      })
      expect(absent).toMatchObject({
        ok: false,
        code: 'secret_service_unavailable',
        remediation: { action: 'cookieImport.startSecretService' },
      })
      expect(absent.ok === false && absent.message).toContain('no D-Bus session')
      const thrown = await readCookieSource(chrome, {
        secretService: async () => {
          throw new Error('bus gone')
        },
      })
      expect(thrown).toMatchObject({ ok: false, code: 'secret_service_unavailable' })
      // Choosing only the "v10" rows' domain needs no secret at all.
      const narrowed = await readCookieSource(
        chrome,
        { secretService: secretService({ state: 'not_found' }).reader },
        ['example.org']
      )
      expect(narrowed).toEqual({ ok: true, cookies: [] })
    }))

  test('the domain picker lists a Linux store without a secret', () =>
    withHome((home) => {
      chromiumStore(join(home, '.config', 'google-chrome', 'Default', 'Cookies'), [
        { host: '.example.com', name: 'a', value: 'v', prefix: 'v11' },
        { host: 'www.example.com', name: 'b', value: 'v', prefix: 'v10' },
        { host: 'github.com', name: 'c', value: 'v', prefix: 'v11' },
      ])
      expect(
        countCookieDomains(source(detectCookieSources(home, LINUX), 'chrome:Default'))
      ).toEqual({
        ok: true,
        domains: [
          { domain: 'example.com', cookies: 2, importable: true },
          { domain: 'github.com', cookies: 1, importable: true },
        ],
      })
    }))
})

describe('the Secret Service read', () => {
  const lookup: SecretLookup = {
    applications: ['microsoft-edge', 'Microsoft Edge'],
    service: 'Microsoft Edge Safe Storage',
    kwalletFolder: 'Microsoft Edge Keys',
  }

  function scripted(answers: Record<string, Awaited<ReturnType<BoundedRunner>>>) {
    const ran: string[][] = []
    const run: BoundedRunner = async (argv) => {
      ran.push([...argv])
      return answers[argv.join(' ')] ?? { kind: 'missing' }
    }
    return { ran, run }
  }

  test('asks secret-tool for each application attribute, then kwallet-query, with fixed argv', async () => {
    const { ran, run } = scripted({})
    expect(await readSecretServiceSecret(lookup, run)).toEqual({
      state: 'unavailable',
      reason: 'no Secret Service client (secret-tool) is installed',
    })
    expect(ran).toEqual([
      ['secret-tool', 'lookup', 'application', 'microsoft-edge'],
      ['secret-tool', 'lookup', 'application', 'Microsoft Edge'],
      [
        'kwallet-query',
        '--read-password',
        'Microsoft Edge Safe Storage',
        '--folder',
        'Microsoft Edge Keys',
        'kdewallet',
      ],
    ])
  })

  test('a found secret loses only its trailing newline, and wins over a later client', async () => {
    const { ran, run } = scripted({
      'secret-tool lookup application Microsoft Edge': {
        kind: 'exited',
        code: 0,
        stdout: ' s3cret \n',
        stderrSeen: false,
      },
    })
    expect(await readSecretServiceSecret(lookup, run)).toEqual({
      state: 'found',
      secret: ' s3cret ',
    })
    expect(ran).toHaveLength(2)
  })

  test('a silent miss is not found; a complaint alone is unavailable', async () => {
    const miss = { kind: 'exited', code: 1, stdout: '', stderrSeen: false } as const
    const complaint = { kind: 'exited', code: 1, stdout: '', stderrSeen: true } as const
    expect(
      await readSecretServiceSecret(
        lookup,
        scripted({ 'secret-tool lookup application microsoft-edge': miss }).run
      )
    ).toEqual({ state: 'not_found' })
    expect(
      await readSecretServiceSecret(
        lookup,
        scripted({ 'secret-tool lookup application microsoft-edge': complaint }).run
      )
    ).toEqual({ state: 'unavailable', reason: 'the Secret Service did not answer' })
  })

  test('KWallet answers when libsecret has no item', async () => {
    const { run } = scripted({
      'secret-tool lookup application microsoft-edge': {
        kind: 'exited',
        code: 1,
        stdout: '',
        stderrSeen: false,
      },
      'kwallet-query --read-password Microsoft Edge Safe Storage --folder Microsoft Edge Keys kdewallet':
        { kind: 'exited', code: 0, stdout: 'wallet-secret\n', stderrSeen: false },
    })
    expect(await readSecretServiceSecret(lookup, run)).toEqual({
      state: 'found',
      secret: 'wallet-secret',
    })
  })
})

describe('Windows detection', () => {
  test('Chrome and Edge are listed as unsupported (app-bound encryption); Firefox reads', () =>
    withHome(async (home) => {
      chromiumStore(
        join(
          home,
          'AppData',
          'Local',
          'Google',
          'Chrome',
          'User Data',
          'Default',
          'Network',
          'Cookies'
        ),
        []
      )
      chromiumStore(
        join(
          home,
          'AppData',
          'Local',
          'Google',
          'Chrome',
          'User Data',
          'Profile 2',
          'Network',
          'Cookies'
        ),
        []
      )
      chromiumStore(
        join(
          home,
          'AppData',
          'Local',
          'Microsoft',
          'Edge',
          'User Data',
          'Default',
          'Network',
          'Cookies'
        ),
        []
      )
      chromiumStore(
        join(
          home,
          'AppData',
          'Local',
          'BraveSoftware',
          'Brave-Browser',
          'User Data',
          'Default',
          'Network',
          'Cookies'
        ),
        []
      )
      const profile = join(
        home,
        'AppData',
        'Roaming',
        'Mozilla',
        'Firefox',
        'Profiles',
        'q1.default-release'
      )
      firefoxStore(join(profile, 'cookies.sqlite'), '.example.com')

      const sources = detectCookieSources(home, WINDOWS)
      expect(sources.map(({ id, availability, detail }) => ({ id, availability, detail }))).toEqual(
        [
          { id: 'chrome:Default', availability: 'unsupported', detail: 'app-bound encryption' },
          { id: 'chrome:Profile 2', availability: 'unsupported', detail: 'app-bound encryption' },
          {
            id: 'brave:Default',
            availability: 'unsupported',
            detail: 'Windows key storage is not read yet',
          },
          { id: 'edge:Default', availability: 'unsupported', detail: 'app-bound encryption' },
          { id: 'firefox:q1.default-release', availability: 'available', detail: undefined },
        ]
      )
      // Unsupported is typed at every step, never an empty list of domains or cookies.
      const chrome = source(sources, 'chrome:Default')
      expect(countCookieDomains(chrome)).toMatchObject({ ok: false, code: 'unsupported_format' })
      expect(await readCookieSource(chrome)).toMatchObject({
        ok: false,
        code: 'unsupported_format',
        message: 'this profile cannot be imported: app-bound encryption',
        remediation: { action: 'cookieImport.chooseAnotherSource' },
      })
      expect(await readCookieSource(source(sources, 'firefox:q1.default-release'))).toMatchObject({
        ok: true,
        cookies: [{ domain: '.example.com', name: 'sid', value: 'firefox-value' }],
      })
    }))

  test('LOCALAPPDATA and APPDATA move the roots when absolute', () =>
    withHome((home) => {
      const local = join(home, 'elsewhere', 'Local')
      const roaming = join(home, 'elsewhere', 'Roaming')
      chromiumStore(join(local, 'Microsoft', 'Edge', 'User Data', 'Default', 'Cookies'), [])
      firefoxStore(
        join(roaming, 'Mozilla', 'Firefox', 'Profiles', 'p.default', 'cookies.sqlite'),
        'a.test'
      )
      expect(
        detectCookieSources(home, {
          platform: 'win32',
          env: { LOCALAPPDATA: local, APPDATA: roaming },
        }).map((s) => s.id)
      ).toEqual(['edge:Default', 'firefox:p.default'])
    }))
})
