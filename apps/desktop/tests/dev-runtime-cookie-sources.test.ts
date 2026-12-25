// Native cookie source detection and reading (#610). The import service had a
// host-injected reader and nothing behind it; these pin the reader's contract:
// typed detection (never an empty list that reads as "no cookies"), both store
// formats, and every failure as a typed state carrying guidance — with the
// decryption path proven against a real SQLite store and a scripted Keychain.
import { describe, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { createCipheriv, createHash, randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  COOKIE_IMPORT_MAX_COOKIES,
  countCookieDomains,
  decryptChromiumValue,
  deriveChromiumKey,
  detectCookieSources,
  readCookieSource,
  readKeychainSecretWithSecurity,
} from '../shell/src/dev-runtime/browser/cookie-sources'
import { COOKIE_IMPORT_MAX_SERIALIZED_BYTES } from '../shell/src/dev-runtime/browser/cookie-limits'
import { createCookieImportService } from '../shell/src/dev-runtime/browser/cookie-import'
import { removeScratch } from './support/remove-scratch'

const SALT = 'saltysalt'
/** The macOS layout these fixtures are built in, whatever host runs them. */
const MAC = { platform: 'darwin' } as const

function scratch(): { home: string; cleanup: () => void } {
  const home = mkdtempSync(join(tmpdir(), 'adea-cookie-sources-'))
  return {
    home,
    cleanup: () => removeScratch(home),
  }
}

type ChromiumFixtureRow = Readonly<{
  domain: string
  name: string
  value: string
  /** The raw `cookies.samesite` column: -1 unspecified, 0 none, 1 lax, 2 strict. */
  sameSite?: number
  /** A partition key's top-level site; absent means an unpartitioned cookie. */
  topFrameSiteKey?: string
  /** The store's partition flag; current Chromium defaults it to 1 on every row. */
  crossSiteAncestor?: number
  /** Writes the plaintext column instead of an encrypted value. */
  plaintext?: boolean
}>

/**
 * A Chrome-shaped store with `rows` in it, encrypted the way Chrome 24+ does.
 * `schema` picks the partition-flag column name: current Chromium builds write
 * `has_cross_site_ancestor`, older ones wrote `is_cross_site`.
 */
function chromiumStore(
  path: string,
  rows: readonly ChromiumFixtureRow[],
  options: {
    secret?: string
    prefix?: string
    schema?: 'current' | 'legacy'
    flagDefault?: number
  } = {}
): void {
  const secret = options.secret ?? 'test-secret'
  const key = deriveChromiumKey(secret)
  const flagColumn = options.schema === 'legacy' ? 'is_cross_site' : 'has_cross_site_ancestor'
  const database = new Database(path)
  database.exec(`CREATE TABLE cookies (
    host_key TEXT, name TEXT, encrypted_value BLOB, value TEXT, path TEXT,
    expires_utc INTEGER, is_secure INTEGER, is_httponly INTEGER, samesite INTEGER,
    top_frame_site_key TEXT, ${flagColumn} INTEGER
  )`)
  const insert = database.query(
    `INSERT INTO cookies VALUES ($host, $name, $value, $plain, $path, $expires, $secure, $httpOnly, $sameSite, $top, $flag)`
  )
  for (const row of rows) {
    const cipher = createCipheriv('aes-128-cbc', key, Buffer.alloc(16, ' '))
    // Chrome 24+ prepends the SHA-256 of the domain to the plaintext.
    const body = Buffer.concat([
      createHash('sha256').update(row.domain).digest(),
      Buffer.from(row.value),
    ])
    const encrypted = Buffer.concat([
      Buffer.from(options.prefix ?? 'v10', 'utf8'),
      cipher.update(body),
      cipher.final(),
    ])
    insert.run({
      $host: row.domain,
      $name: row.name,
      $value: row.plaintext ? Buffer.alloc(0) : encrypted,
      $plain: row.plaintext ? row.value : '',
      $path: '/',
      $expires: 13_400_000_000_000_000,
      $secure: 1,
      $httpOnly: 1,
      $sameSite: row.sameSite ?? 1,
      $top: row.topFrameSiteKey ?? '',
      $flag: row.crossSiteAncestor ?? options.flagDefault ?? 0,
    })
  }
  database.close()
}

function firefoxStore(
  path: string,
  rows: ReadonlyArray<{ domain: string; name: string; value: string }>
): void {
  const database = new Database(path)
  database.exec(`CREATE TABLE moz_cookies (
    host TEXT, name TEXT, value TEXT, path TEXT, expiry INTEGER,
    isSecure INTEGER, isHttpOnly INTEGER, sameSite TEXT
  )`)
  const insert = database.query(
    'INSERT INTO moz_cookies VALUES ($host, $name, $value, $path, $expiry, $secure, $httpOnly, $sameSite)'
  )
  for (const row of rows) {
    insert.run({
      $host: row.domain,
      $name: row.name,
      $value: row.value,
      $path: '/',
      $expiry: 1_800_000_000,
      $secure: 1,
      $httpOnly: 0,
      $sameSite: 'Lax',
    })
  }
  database.close()
}

describe('a current Firefox store', () => {
  // The columns this lane reads, as Firefox 142 and later write them.
  const store = (path: string, rows: readonly (readonly [string, string, number, string?])[]) => {
    const database = new Database(path)
    database.exec(`PRAGMA user_version = 16; CREATE TABLE moz_cookies (
      host TEXT, name TEXT, value TEXT, path TEXT, expiry INTEGER, isSecure INTEGER,
      isHttpOnly INTEGER, sameSite INTEGER, originAttributes TEXT NOT NULL DEFAULT '')`)
    const insert = database.query(
      "INSERT INTO moz_cookies VALUES ('.example.com', ?, ?, '/', ?, 1, 0, 1, ?)"
    )
    for (const [name, value, expiry, attributes] of rows)
      insert.run(name, value, expiry, attributes ?? '')
    database.close()
    return {
      id: 'firefox:test',
      kind: 'firefox' as const,
      label: 'Firefox',
      storePath: path,
      availability: 'available' as const,
    }
  }

  test('expiry is read in milliseconds', async () => {
    const { home: root, cleanup } = scratch()
    try {
      const source = store(join(root, 'cookies.sqlite'), [
        ['old', 'v', Date.parse('2026-01-02T03:04:05.000Z')],
        ['never', 'v', Date.parse('9999-12-31T00:00:00.000Z')],
      ])
      expect(await readCookieSource(source)).toMatchObject({
        ok: true,
        cookies: [
          { name: 'old', expiresAt: '2026-01-02T03:04:05.000Z' },
          { name: 'never', expiresAt: '9999-12-31T00:00:00.000Z' },
        ],
      })
    } finally {
      cleanup()
    }
  })

  test('the cookie of the site itself is read, not the one it has inside other sites', async () => {
    const { home: root, cleanup } = scratch()
    try {
      const source = store(join(root, 'cookies.sqlite'), [
        ['sid', 'work-container', 0, '^userContextId=2'],
        ['sid', 'signed-in', 0],
        ['sid', 'embedded', 0, '^partitionKey=%28https%2Cnews.example%29'],
        ['only', 'in-a-container', 0, '^userContextId=2'],
      ])
      const result = await readCookieSource(source, {}, ['example.com'])
      expect(result.ok && result.cookies.map((cookie) => [cookie.name, cookie.value])).toEqual([
        ['sid', 'signed-in'],
        ['only', 'in-a-container'],
      ])
      expect(countCookieDomains(source)).toMatchObject({ ok: true, domains: [{ cookies: 3 }] })
    } finally {
      cleanup()
    }
  })
})

describe('cookie source detection (#610)', () => {
  test('reports every installed profile as a typed source, including the ones it cannot read', async () => {
    const { home, cleanup } = scratch()
    try {
      const chromeRoot = join(home, 'Library/Application Support/Google/Chrome')
      mkdirSync(join(chromeRoot, 'Default'), { recursive: true })
      mkdirSync(join(chromeRoot, 'Profile 1'), { recursive: true })
      chromiumStore(join(chromeRoot, 'Default/Cookies'), [])
      chromiumStore(join(chromeRoot, 'Profile 1/Cookies'), [])
      mkdirSync(join(home, 'Library/Application Support/Firefox/Profiles/abc.default'), {
        recursive: true,
      })
      firefoxStore(
        join(home, 'Library/Application Support/Firefox/Profiles/abc.default/cookies.sqlite'),
        []
      )
      mkdirSync(join(home, 'Library/Cookies'), { recursive: true })
      writeFileSync(join(home, 'Library/Cookies/Cookies.binarycookies'), 'cook')

      const sources = detectCookieSources(home, MAC)
      const byId = Object.fromEntries(sources.map((source) => [source.id, source]))

      expect(byId['chrome:Default']).toMatchObject({
        kind: 'chrome',
        availability: 'available',
      })
      expect(byId['chrome:Profile 1']).toMatchObject({
        kind: 'chrome',
        label: 'Chrome · Profile 1',
        availability: 'available',
      })
      expect(byId['firefox:abc.default']).toMatchObject({
        kind: 'firefox',
        availability: 'available',
      })
      // Detection never hides a browser it cannot parse: Safari appears as a
      // typed `unsupported_format` source, which is what stops an empty result
      // from being ambiguous with "this browser has no cookies".
      expect(byId['safari:legacy']).toMatchObject({
        kind: 'safari',
        availability: 'unsupported_format',
      })
      // The client-facing identity carries no absolute path.
      for (const source of sources) {
        expect(source.id).not.toContain(home)
        expect(source.label).not.toContain(home)
      }
    } finally {
      cleanup()
    }
  })

  test('each Chrome profile is its own source, found in Network/Cookies and named as Chrome names it', async () => {
    const { home, cleanup } = scratch()
    try {
      const chromeRoot = join(home, 'Library/Application Support/Google/Chrome')
      // Chrome 96 and later keep the store under Network/; an old profile keeps it at the top.
      for (const profile of ['Default', 'Profile 1', 'Profile 3'])
        mkdirSync(join(chromeRoot, profile, 'Network'), { recursive: true })
      chromiumStore(join(chromeRoot, 'Default/Network/Cookies'), [])
      chromiumStore(join(chromeRoot, 'Profile 1/Network/Cookies'), [])
      chromiumStore(join(chromeRoot, 'Profile 3/Cookies'), [])
      // A directory without a store (System Profile, Guest) is no source.
      mkdirSync(join(chromeRoot, 'System Profile'), { recursive: true })
      writeFileSync(
        join(chromeRoot, 'Local State'),
        JSON.stringify({
          profile: {
            info_cache: {
              Default: { name: 'Personal' },
              'Profile 1': { name: 'Work\u0007' },
            },
          },
        })
      )
      const sources = detectCookieSources(home, MAC).filter((source) => source.kind === 'chrome')
      expect(sources.map((source) => [source.id, source.label])).toEqual([
        ['chrome:Default', 'Chrome · Personal'],
        ['chrome:Profile 1', 'Chrome · Work'],
        ['chrome:Profile 3', 'Chrome · Profile 3'],
      ])
      expect(sources[0]?.storePath.endsWith(join('Default', 'Network', 'Cookies'))).toBe(true)
      expect(sources[2]?.storePath.endsWith(join('Profile 3', 'Cookies'))).toBe(true)
    } finally {
      cleanup()
    }
  })

  test('a machine with no supported browser reports no sources rather than failing', async () => {
    const { home, cleanup } = scratch()
    try {
      expect(detectCookieSources(home, MAC)).toEqual([])
    } finally {
      cleanup()
    }
  })
})

describe('the Keychain read', () => {
  test('waits for the answer without holding the event loop (a macOS prompt waits on the person)', async () => {
    let ticks = 0
    const ticker = setInterval(() => (ticks += 1), 5)
    try {
      // The command is this Bun, so the test runs the same on every platform (no `sh` on Windows).
      const read = readKeychainSecretWithSecurity('Chrome Safe Storage', [
        process.execPath,
        '-e',
        'await Bun.sleep(200); console.log(" keychain-secret ")',
      ])
      // Before: a spawnSync that held the whole shell until the prompt was answered.
      expect(read).toBeInstanceOf(Promise)
      expect(await read).toBe('keychain-secret')
      expect(ticks).toBeGreaterThan(5)
      expect(
        await readKeychainSecretWithSecurity('x', [process.execPath, '-e', 'process.exit(44)'])
      ).toBeNull()
      expect(await readKeychainSecretWithSecurity('x', ['/no/such/security'])).toBeNull()
    } finally {
      clearInterval(ticker)
    }
  })
})

describe('cookie source reading (#610)', () => {
  test("a source's domains are its families with counts, read without a value or the Keychain", async () => {
    const { home, cleanup } = scratch()
    try {
      const path = join(home, 'Cookies')
      chromiumStore(path, [
        { domain: '.github.com', name: 'a', value: 'secret-a' },
        { domain: 'api.github.com', name: 'b', value: 'secret-b' },
        { domain: 'github.com', name: 'c', value: 'secret-c' },
        { domain: '.google.com', name: 'd', value: 'secret-d' },
        { domain: 'shop.example.co.uk', name: 'e', value: 'secret-e' },
        { domain: 'localhost', name: 'f', value: 'secret-f' },
      ])
      const result = countCookieDomains({
        id: 'chrome:Default',
        kind: 'chrome',
        label: 'Chrome',
        storePath: path,
        availability: 'available',
      })
      expect(result).toEqual({
        ok: true,
        domains: [
          { domain: 'github.com', cookies: 3, importable: true },
          { domain: 'example.co.uk', cookies: 1, importable: true },
          { domain: 'google.com', cookies: 1, importable: false },
        ],
      })
      expect(JSON.stringify(result)).not.toContain('secret')
      expect(
        countCookieDomains({
          id: 'safari:legacy',
          kind: 'safari',
          label: 'Safari',
          storePath: path,
          availability: 'unsupported_format',
        })
      ).toMatchObject({ ok: false, code: 'unsupported_format' })
    } finally {
      cleanup()
    }
  })

  test('a read for chosen domains reads only the rows under their families', async () => {
    const { home, cleanup } = scratch()
    try {
      const path = join(home, 'Cookies')
      chromiumStore(path, [
        { domain: '.github.com', name: 'a', value: 'one' },
        { domain: 'api.github.com', name: 'b', value: 'two' },
        { domain: 'notgithub.com', name: 'c', value: 'three' },
        { domain: 'example.com', name: 'd', value: 'four' },
        { domain: 'git_hub.com', name: 'e', value: 'five' },
      ])
      const source = {
        id: 'chrome:Default',
        kind: 'chrome' as const,
        label: 'Chrome',
        storePath: path,
        availability: 'available' as const,
      }
      const read = await readCookieSource(source, { keychainSecret: () => 'test-secret' }, [
        'https://api.github.com/',
        'GitHub.com',
      ])
      expect(read.ok && read.cookies.map((cookie) => cookie.name).toSorted()).toEqual(['a', 'b'])
      // `_` is a LIKE wildcard: it matches only itself.
      const literal = await readCookieSource(source, { keychainSecret: () => 'test-secret' }, [
        'git_hub.com',
      ])
      expect(literal.ok && literal.cookies.map((cookie) => cookie.name)).toEqual(['e'])
      // A large profile is no longer refused for cookies outside the chosen domains.
      const capped = await readCookieSource(
        source,
        { keychainSecret: () => 'test-secret', maxCookies: 2 },
        ['example.com']
      )
      expect(capped.ok && capped.cookies.map((cookie) => cookie.name)).toEqual(['d'])
      const none = await readCookieSource(source, { keychainSecret: () => 'test-secret' }, [])
      expect(none.ok && none.cookies).toEqual([])
    } finally {
      cleanup()
    }
  })

  test('a Firefox store reads its plaintext cookies with fields mapped', async () => {
    const { home, cleanup } = scratch()
    try {
      const path = join(home, 'cookies.sqlite')
      firefoxStore(path, [{ domain: '.example.com', name: 'session', value: 'plain-value' }])
      const source = {
        id: 'firefox:test',
        kind: 'firefox' as const,
        label: 'Firefox',
        storePath: path,
        availability: 'available' as const,
      }
      const result = await readCookieSource(source)
      expect(result.ok).toBe(true)
      if (!result.ok) return
      expect(result.cookies).toEqual([
        {
          domain: '.example.com',
          name: 'session',
          value: 'plain-value',
          path: '/',
          secure: true,
          httpOnly: false,
          sameSite: 'lax',
          expiresAt: new Date(1_800_000_000 * 1000).toISOString(),
        },
      ])
    } finally {
      cleanup()
    }
  })

  test('a Chromium store decrypts with the Keychain secret and keeps partitions', async () => {
    const { home, cleanup } = scratch()
    try {
      const path = join(home, 'Cookies')
      chromiumStore(path, [
        {
          domain: '.example.com',
          name: 'session',
          value: 'decrypted-value',
          sameSite: 1,
          topFrameSiteKey: 'https://embed.example',
          crossSiteAncestor: 1,
        },
      ])
      const source = {
        id: 'chrome:Default',
        kind: 'chrome' as const,
        label: 'Chrome',
        storePath: path,
        availability: 'available' as const,
      }
      const result = await readCookieSource(source, {
        keychainSecret: () => 'test-secret',
      })
      expect(result.ok).toBe(true)
      if (!result.ok) return
      expect(result.cookies).toHaveLength(1)
      expect(result.cookies[0]).toMatchObject({
        domain: '.example.com',
        name: 'session',
        value: 'decrypted-value',
        sameSite: 'lax',
        secure: true,
        httpOnly: true,
        // top_frame_site_key + the partition flag travel as the partition key.
        partitionKey: {
          topLevelSite: 'https://embed.example',
          hasCrossSiteAncestor: true,
        },
      })
    } finally {
      cleanup()
    }
  })

  test('the samesite column keeps Chromium\u2019s own convention, never the API enum', async () => {
    const { home, cleanup } = scratch()
    try {
      const path = join(home, 'Cookies')
      // The column is net::CookieSameSite: -1 unspecified, 0 no_restriction,
      // 1 lax, 2 strict. Reading it as the extension API's 0/1/2/3 enum turns
      // every Lax cookie into None — a cross-site sendability upgrade — which
      // is why this is pinned against the real column values rather than a
      // synthetic store's.
      chromiumStore(path, [
        { domain: '.a.example', name: 'unset', value: 'v', sameSite: -1 },
        { domain: '.b.example', name: 'none', value: 'v', sameSite: 0 },
        { domain: '.c.example', name: 'lax', value: 'v', sameSite: 1 },
        { domain: '.d.example', name: 'strict', value: 'v', sameSite: 2 },
      ])
      const result = await readCookieSource(
        {
          id: 'chrome:Default',
          kind: 'chrome' as const,
          label: 'Chrome',
          storePath: path,
          availability: 'available' as const,
        },
        { keychainSecret: () => 'test-secret' }
      )
      expect(result.ok).toBe(true)
      if (!result.ok) return
      expect(
        Object.fromEntries(result.cookies.map((cookie) => [cookie.name, cookie.sameSite]))
      ).toEqual({
        unset: 'unspecified',
        none: 'no_restriction',
        lax: 'lax',
        strict: 'strict',
      })
    } finally {
      cleanup()
    }
  })

  test('only a stored partition key makes a cookie partitioned', async () => {
    const { home, cleanup } = scratch()
    try {
      const path = join(home, 'Cookies')
      // A real profile sets the flag column to 1 on nearly every row — it is
      // the column's migration default — so the flag alone cannot mean
      // "partitioned": the top-level site has to be there.
      chromiumStore(
        path,
        [
          {
            domain: '.plain.example',
            name: 'ordinary',
            value: 'v',
            crossSiteAncestor: 1,
          },
          {
            domain: '.part.example',
            name: 'partitioned',
            value: 'v',
            topFrameSiteKey: 'https://top.example',
            crossSiteAncestor: 1,
          },
        ],
        { flagDefault: 1 }
      )
      const result = await readCookieSource(
        {
          id: 'chrome:Default',
          kind: 'chrome' as const,
          label: 'Chrome',
          storePath: path,
          availability: 'available' as const,
        },
        { keychainSecret: () => 'test-secret' }
      )
      expect(result.ok).toBe(true)
      if (!result.ok) return
      const ordinary = result.cookies.find((cookie) => cookie.name === 'ordinary')
      const partitioned = result.cookies.find((cookie) => cookie.name === 'partitioned')
      expect(ordinary?.partitionKey).toBeUndefined()
      expect(partitioned?.partitionKey).toEqual({
        topLevelSite: 'https://top.example',
        hasCrossSiteAncestor: true,
      })
    } finally {
      cleanup()
    }
  })

  test('an older store naming the flag is_cross_site still reads', async () => {
    const { home, cleanup } = scratch()
    try {
      const path = join(home, 'Cookies')
      chromiumStore(
        path,
        [
          {
            domain: '.example.com',
            name: 'legacy',
            value: 'v',
            topFrameSiteKey: 'https://top.example',
          },
        ],
        { schema: 'legacy', flagDefault: 1 }
      )
      const result = await readCookieSource(
        {
          id: 'chromium:Default',
          kind: 'chromium' as const,
          label: 'Chromium',
          storePath: path,
          availability: 'available' as const,
        },
        { keychainSecret: () => 'test-secret' }
      )
      expect(result.ok).toBe(true)
      if (!result.ok) return
      expect(result.cookies[0]?.partitionKey).toEqual({
        topLevelSite: 'https://top.example',
        hasCrossSiteAncestor: true,
      })
    } finally {
      cleanup()
    }
  })

  test('a row that was never OS-encrypted reads its plaintext column', async () => {
    const { home, cleanup } = scratch()
    try {
      const path = join(home, 'Cookies')
      chromiumStore(path, [
        {
          domain: '.example.com',
          name: 'plain',
          value: 'plain-value',
          plaintext: true,
        },
      ])
      const result = await readCookieSource(
        {
          id: 'chromium:Default',
          kind: 'chromium' as const,
          label: 'Chromium',
          storePath: path,
          availability: 'available' as const,
        },
        { keychainSecret: () => 'test-secret' }
      )
      expect(result.ok).toBe(true)
      if (!result.ok) return
      expect(result.cookies[0]?.value).toBe('plain-value')
    } finally {
      cleanup()
    }
  })

  test('a SQLite database without the Chromium columns is a format answer, not an I/O failure', async () => {
    const { home, cleanup } = scratch()
    try {
      const path = join(home, 'Cookies')
      const database = new Database(path)
      database.exec('CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT)')
      database.close()
      const result = await readCookieSource(
        {
          id: 'chromium:Default',
          kind: 'chromium' as const,
          label: 'Chromium',
          storePath: path,
          availability: 'available' as const,
        },
        { keychainSecret: () => 'test-secret' }
      )
      expect(result.ok).toBe(false)
      if (result.ok) return
      expect(result.code).toBe('unsupported_format')
      expect(result.remediation?.action).toBe('cookieImport.chooseAnotherSource')
    } finally {
      cleanup()
    }
  })

  test('a refused Keychain item is typed with guidance, never a silent empty import', async () => {
    const { home, cleanup } = scratch()
    try {
      const path = join(home, 'Cookies')
      chromiumStore(path, [{ domain: '.example.com', name: 'session', value: 'decrypted-value' }])
      const source = {
        id: 'chrome:Default',
        kind: 'chrome' as const,
        label: 'Chrome',
        storePath: path,
        availability: 'available' as const,
      }
      const refused = await readCookieSource(source, {
        keychainSecret: () => null,
      })
      expect(refused).toMatchObject({
        ok: false,
        code: 'keychain_denied',
        remediation: { action: 'cookieImport.grantKeychainAccess' },
      })
    } finally {
      cleanup()
    }
  })

  test('values encrypted with another key are a typed decryption failure, not an empty profile', async () => {
    const { home, cleanup } = scratch()
    try {
      const path = join(home, 'Cookies')
      chromiumStore(path, [{ domain: '.example.com', name: 'session', value: 'secret-value' }], {
        secret: 'the-browser-key',
      })
      const source = {
        id: 'chrome:Default',
        kind: 'chrome' as const,
        label: 'Chrome',
        storePath: path,
        availability: 'available' as const,
      }
      const result = await readCookieSource(source, {
        keychainSecret: () => 'a-different-key',
      })
      expect(result).toMatchObject({ ok: false, code: 'decryption_failed' })
      // The refusal must not carry the value it could not decrypt.
      expect(JSON.stringify(result)).not.toContain('secret-value')
    } finally {
      cleanup()
    }
  })

  test('an unsupported format and an unreadable store are distinct typed states', async () => {
    const safari = await readCookieSource({
      id: 'safari:legacy',
      kind: 'safari',
      label: 'Safari',
      storePath: '/nonexistent/Cookies.binarycookies',
      availability: 'unsupported_format',
      detail: 'binary format',
    })
    expect(safari).toMatchObject({ ok: false, code: 'unsupported_format' })

    const missing = await readCookieSource({
      id: 'chrome:Default',
      kind: 'chrome',
      label: 'Chrome',
      storePath: '/nonexistent/Cookies',
      availability: 'locked',
    })
    expect(missing).toMatchObject({ ok: false, code: 'unreadable' })
  })

  test('the spec bounds are enforced as typed limits', async () => {
    const { home, cleanup } = scratch()
    try {
      const path = join(home, 'Cookies')
      chromiumStore(path, [
        { domain: '.a.example', name: 'one', value: 'v1' },
        { domain: '.b.example', name: 'two', value: 'v2' },
        { domain: '.c.example', name: 'three', value: 'v3' },
      ])
      const source = {
        id: 'chrome:Default',
        kind: 'chrome' as const,
        label: 'Chrome',
        storePath: path,
        availability: 'available' as const,
      }
      const result = await readCookieSource(source, {
        keychainSecret: () => 'test-secret',
        maxCookies: 2,
      })
      expect(result).toMatchObject({ ok: false, code: 'limit_exceeded' })
      // The production cap is the spec's 10,000, not a smaller default.
      expect(COOKIE_IMPORT_MAX_COOKIES).toBe(10_000)
    } finally {
      cleanup()
    }
  })

  test('serialized source limits count UTF-8 bytes and allow the exact boundary', async () => {
    const { home, cleanup } = scratch()
    try {
      const path = join(home, 'cookies.sqlite')
      const rows = [{ domain: '.example.com', name: 'session', value: 'é' }]
      firefoxStore(path, rows)
      const source = {
        id: 'firefox:multibyte',
        kind: 'firefox' as const,
        label: 'Firefox',
        storePath: path,
        availability: 'available' as const,
      }
      const serialized = JSON.stringify([
        {
          domain: '.example.com',
          name: 'session',
          value: 'é',
          path: '/',
          secure: true,
          httpOnly: false,
          sameSite: 'lax',
          expiresAt: new Date(1_800_000_000 * 1000).toISOString(),
        },
      ])
      const byteLength = new TextEncoder().encode(serialized).byteLength
      expect(byteLength).toBeGreaterThan(serialized.length)
      expect(await readCookieSource(source, { maxSerializedBytes: byteLength })).toMatchObject({
        ok: true,
      })
      expect(await readCookieSource(source, { maxSerializedBytes: byteLength - 1 })).toMatchObject({
        ok: false,
        code: 'limit_exceeded',
      })
      expect(COOKIE_IMPORT_MAX_SERIALIZED_BYTES).toBe(16 * 1024 * 1024)
      expect(createCookieImportService().static.MAX_SERIALIZED_BYTES).toBe(
        COOKIE_IMPORT_MAX_SERIALIZED_BYTES
      )
    } finally {
      cleanup()
    }
  })

  test('an undecryptable prefix is refused rather than returned as plaintext', async () => {
    const key = deriveChromiumKey('test-secret')
    expect(decryptChromiumValue(new TextEncoder().encode('v10xx'), key)).toBeNull()
    expect(decryptChromiumValue(Buffer.from('legacy-plaintext'), key)).toBeNull()
    expect(decryptChromiumValue(new Uint8Array(), key)).toBeNull()
    // A round-trip against the real scheme still works, so the refusal above is
    // about the prefix, not a broken decryptor.
    const cipher = createCipheriv('aes-128-cbc', key, Buffer.alloc(16, ' '))
    const body = Buffer.concat([randomBytes(32), Buffer.from('value', 'utf8')])
    const sealed = Buffer.concat([Buffer.from('v10'), cipher.update(body), cipher.final()])
    expect(decryptChromiumValue(sealed, key)).toBe('value')
    expect(SALT).toBe('saltysalt')
  })
})
