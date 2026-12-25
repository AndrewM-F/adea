// Native cookie source detection and reading (#610).
//
// `cookie-import.ts` is policy and transactional application over a
// host-injected reader; nothing in the repository ever found a browser profile
// or decrypted its store. This is that half, and it follows the discipline the
// #610 acceptance wrote down:
//
//   - detection reports every profile it can see as a TYPED source, including
//     the ones it cannot read (a locked store, a format this lane does not
//     parse yet) — never an empty list that reads as "this browser has no
//     cookies";
//   - decryption failures surface as typed states with guidance, never as a
//     silent empty import;
//   - no cookie VALUE is ever logged, formatted into an error, or written
//     anywhere but the returned array.
//
// The Chromium family follows the browser's own scheme on each platform:
//
//   - macOS: the Keychain item "<Vendor> Safe Storage" holds the passphrase;
//     PBKDF2-HMAC-SHA1 with the fixed "saltysalt" salt and 1003 iterations
//     derives a 16-byte AES-128-CBC key.
//   - Linux: a "v10" value uses the fixed password "peanuts", a "v11" value the
//     "<Vendor> Safe Storage" secret from the Secret Service (GNOME Keyring,
//     KWallet), both with one PBKDF2 iteration.
//   - Windows: Chrome and Edge use app-bound encryption, which only the browser
//     itself can undo, so those profiles are reported as unsupported.
//
// Every scheme uses a 16-space IV. A store whose meta version is 24 or later
// prepends a 32-byte SHA-256 of the host to each plaintext. Firefox stores
// plaintext SQLite. Safari's `Cookies.binarycookies` is detected and reported as
// unsupported rather than guessed at.
import { Database } from 'bun:sqlite'
import { createDecipheriv, createHash, pbkdf2Sync } from 'node:crypto'
import { accessSync, constants, existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'

import {
  cookieFamilyImportable,
  normalizeCookieDomain,
  registrableFamily,
  type ImportedCookie,
} from './cookie-import'
import {
  COOKIE_IMPORT_MAX_COOKIES,
  COOKIE_IMPORT_MAX_SERIALIZED_BYTES,
  serializedCookieByteLength,
} from './cookie-limits'

type CookieSourceKind = 'chrome' | 'chromium' | 'brave' | 'edge' | 'firefox' | 'safari'

/**
 * How a detected source can be used right now. `locked` means the store exists
 * and is not readable (a browser holding it, or file permissions);
 * `unsupported_format` means the store is one this lane does not parse yet;
 * `unsupported` means the store is readable but its values are sealed by a
 * scheme no other program can undo (Windows app-bound encryption).
 */
type CookieSourceAvailability =
  | 'available'
  | 'locked'
  | 'unsupported_format'
  | 'unsupported'
  | 'unreadable'

/** How a Chromium source's values are keyed: host-side only, never on the wire. */
type ChromiumKeyScheme =
  | Readonly<{ kind: 'mac_keychain'; service: string }>
  | Readonly<{ kind: 'linux_secret_service'; lookup: SecretLookup }>

export type DetectedCookieSource = Readonly<{
  /**
   * Stable identity: `<kind>:<profile directory>`. The absolute path stays
   * host-side — a client addresses a source by this id and never learns where
   * the user's browser keeps its data.
   */
  id: string
  kind: CookieSourceKind
  label: string
  /** Host-side absolute store path; never returned to a client. */
  storePath: string
  availability: CookieSourceAvailability
  detail?: string
  /** Chromium sources only: where the value key comes from. Host-side, never on the wire. */
  keyScheme?: ChromiumKeyScheme
}>

type CookieReadErrorCode =
  | 'keychain_denied'
  | 'secret_service_unavailable'
  | 'secret_not_found'
  | 'decryption_failed'
  | 'unsupported_format'
  | 'unreadable'
  | 'limit_exceeded'
  | 'unknown_source'

export type CookieReadResult =
  | Readonly<{ ok: true; cookies: readonly ImportedCookie[] }>
  | Readonly<{
      ok: false
      code: CookieReadErrorCode
      message: string
      remediation?: Readonly<{ action: string }>
    }>

export type CookieSourceDeps = Readonly<{
  /**
   * Reads a browser's Keychain item. The host owns this (it is the only place
   * the passphrase exists); tests script it. Returning null is a refusal.
   */
  keychainSecret?: KeychainSecretReader
  /** Reads a Linux browser's Safe Storage secret from the Secret Service; tests script it. */
  secretService?: SecretServiceReader
  /** Bounds from the spec's cookie-import row; defaults are the production caps. */
  maxCookies?: number
  maxSerializedBytes?: number
}>

/**
 * Reads a browser's Keychain item; null is a refusal. The production reader is asynchronous:
 * the first read raises a macOS prompt that waits on the person.
 */
export type KeychainSecretReader = (service: string) => string | null | Promise<string | null>

/** What a Linux browser's Safe Storage secret is filed under in the Secret Service. */
export type SecretLookup = Readonly<{
  /** The libsecret `application` attribute Chromium files the secret under. */
  applications: readonly string[]
  /** "<Vendor> Safe Storage": the KWallet entry name. */
  service: string
  /** "<Vendor> Keys": the KWallet folder. */
  kwalletFolder: string
}>

/**
 * A Secret Service answer. `not_found` is a service that answered without the item (or
 * refused to unlock it); `unavailable` is no service or no client to ask.
 */
export type SecretLookupResult =
  | Readonly<{ state: 'found'; secret: string }>
  | Readonly<{ state: 'not_found' }>
  | Readonly<{ state: 'unavailable'; reason: string }>

export type SecretServiceReader = (lookup: SecretLookup) => Promise<SecretLookupResult>

/** The shared spec bounds remain exported from this module for existing callers. */
export { COOKIE_IMPORT_MAX_COOKIES }

/**
 * Chromium-family vendors: the profile root on each platform, and where the key lives. A vendor
 * without a root on a platform is not looked for there.
 */
type ChromiumVendor = Readonly<{
  kind: CookieSourceKind
  label: string
  service: string
  /** Under `~/Library/Application Support`. */
  macDir: string
  /** Under `~/.config` (or `$XDG_CONFIG_HOME`). */
  linuxDir: string
  /** The libsecret `application` attribute values the vendor's builds use. */
  linuxApplications: readonly string[]
  /** Under `%LOCALAPPDATA%`, with the reason its values cannot be read there. */
  windowsDir: string
  windowsDetail: string
}>

const APP_BOUND = 'app-bound encryption'
const WINDOWS_DPAPI = 'Windows key storage is not read yet'

const CHROMIUM_VENDORS: readonly ChromiumVendor[] = [
  {
    kind: 'chrome',
    label: 'Chrome',
    service: 'Chrome Safe Storage',
    macDir: 'Google/Chrome',
    linuxDir: 'google-chrome',
    linuxApplications: ['chrome'],
    windowsDir: 'Google/Chrome/User Data',
    windowsDetail: APP_BOUND,
  },
  {
    kind: 'chromium',
    label: 'Chromium',
    service: 'Chromium Safe Storage',
    macDir: 'Chromium',
    linuxDir: 'chromium',
    linuxApplications: ['chromium'],
    windowsDir: 'Chromium/User Data',
    windowsDetail: WINDOWS_DPAPI,
  },
  {
    kind: 'brave',
    label: 'Brave',
    service: 'Brave Safe Storage',
    macDir: 'BraveSoftware/Brave-Browser',
    linuxDir: 'BraveSoftware/Brave-Browser',
    linuxApplications: ['brave'],
    windowsDir: 'BraveSoftware/Brave-Browser/User Data',
    windowsDetail: WINDOWS_DPAPI,
  },
  {
    kind: 'edge',
    label: 'Edge',
    service: 'Microsoft Edge Safe Storage',
    macDir: 'Microsoft Edge',
    linuxDir: 'microsoft-edge',
    linuxApplications: ['microsoft-edge', 'Microsoft Edge'],
    windowsDir: 'Microsoft/Edge/User Data',
    windowsDetail: APP_BOUND,
  },
]

const SAFARI_STORE_CANDIDATES = [
  'Library/Cookies/Cookies.binarycookies',
  'Library/Containers/com.apple.Safari/Data/Library/Cookies/Cookies.binarycookies',
] as const

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

/**
 * A Chromium profile's cookie store: `Network/Cookies` since Chrome 96, `Cookies` before it (a
 * profile can carry both after a migration; the current one wins).
 */
function chromiumStorePath(profileDir: string): string | undefined {
  for (const candidate of [join(profileDir, 'Network', 'Cookies'), join(profileDir, 'Cookies')])
    if (isFile(candidate)) return candidate
  return undefined
}

/**
 * Each profile directory's display name, from the browser's `Local State`
 * (`profile.info_cache.<dir>.name`). Unreadable or malformed, no names: the directory names stand.
 */
function chromiumProfileNames(root: string): ReadonlyMap<string, string> {
  const names = new Map<string, string>()
  try {
    const text = readFileSync(join(root, 'Local State'), 'utf8')
    if (text.length > 8 * 1024 * 1024) return names
    const cache = (JSON.parse(text) as { profile?: { info_cache?: unknown } }).profile?.info_cache
    if (!cache || typeof cache !== 'object') return names
    for (const [directory, info] of Object.entries(cache as Record<string, unknown>)) {
      const name = (info as { name?: unknown } | null)?.name
      if (typeof name !== 'string') continue
      // A display name is text the person typed: one line, bounded, no control characters.
      const clean = Array.from(name, (character) => {
        const code = character.codePointAt(0) ?? 0
        return code < 0x20 || code === 0x7f ? ' ' : character
      })
        .join('')
        .trim()
        .slice(0, 64)
      if (clean) names.set(directory, clean)
    }
  } catch {
    // No Local State, or not JSON: directory names.
  }
  return names
}

/** The profile directories under a Chromium root that hold a cookie store, sorted. */
function chromiumProfiles(root: string): string[] {
  try {
    return readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .filter((name) => chromiumStorePath(join(root, name)) !== undefined)
      .toSorted()
  } catch {
    return []
  }
}

/** Each profile under one vendor's root as a source, named as the browser names it. */
function chromiumSources(
  vendor: ChromiumVendor,
  root: string,
  state: (storePath: string) => Pick<DetectedCookieSource, 'availability' | 'detail' | 'keyScheme'>
): DetectedCookieSource[] {
  if (!isDirectory(root)) return []
  const profiles = chromiumProfiles(root)
  const names = chromiumProfileNames(root)
  return profiles.map((profile) => {
    const storePath = chromiumStorePath(join(root, profile))!
    const shown = names.get(profile) ?? profile
    return {
      id: `${vendor.kind}:${profile}`,
      kind: vendor.kind,
      label:
        profiles.length === 1 && profile === 'Default'
          ? vendor.label
          : `${vendor.label} · ${shown}`.slice(0, 128),
      storePath,
      ...state(storePath),
    }
  })
}

/** A store the browser holds open still stats as a file; one this user cannot open is locked. */
function readableState(storePath: string): Pick<DetectedCookieSource, 'availability' | 'detail'> {
  try {
    accessSync(storePath, constants.R_OK)
    return { availability: 'available' }
  } catch {
    return { availability: 'locked', detail: 'the store exists but is not readable right now' }
  }
}

/** Display names from a Firefox root's `profiles.ini`, keyed by the profile's directory name. */
function firefoxProfileNames(root: string): ReadonlyMap<string, string> {
  const names = new Map<string, string>()
  let text: string
  try {
    text = readFileSync(join(root, 'profiles.ini'), 'utf8')
  } catch {
    return names
  }
  if (text.length > 1024 * 1024) return names
  let section: { name?: string; path?: string } = {}
  const flush = () => {
    if (section.name && section.path) {
      const directory = section.path.split(/[\\/]/).pop()
      const clean = Array.from(section.name, (character) => {
        const code = character.codePointAt(0) ?? 0
        return code < 0x20 || code === 0x7f ? ' ' : character
      })
        .join('')
        .trim()
        .slice(0, 64)
      if (directory && clean) names.set(directory, clean)
    }
    section = {}
  }
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (line.startsWith('[')) {
      flush()
      continue
    }
    const equals = line.indexOf('=')
    if (equals < 0) continue
    const key = line.slice(0, equals)
    const value = line.slice(equals + 1)
    if (key === 'Name') section.name = value
    if (key === 'Path') section.path = value
  }
  flush()
  return names
}

/**
 * The Firefox profiles under one root. A profile sits directly under the root on Linux and under
 * its `Profiles` directory on macOS and Windows; both are looked at. `variant` keeps the ids of a
 * snap or Flatpak install apart from a native one.
 */
function firefoxSources(root: string, variant?: string): DetectedCookieSource[] {
  if (!isDirectory(root)) return []
  const names = firefoxProfileNames(root)
  const sources: DetectedCookieSource[] = []
  const seen = new Set<string>()
  for (const parent of [join(root, 'Profiles'), root]) {
    let entries: string[]
    try {
      entries = readdirSync(parent).toSorted()
    } catch {
      continue
    }
    for (const profile of entries) {
      const storePath = join(parent, profile, 'cookies.sqlite')
      if (seen.has(profile) || !isFile(storePath)) continue
      seen.add(profile)
      const shown = names.get(profile) ?? profile
      const tag = variant ? (FIREFOX_VARIANT_LABEL[variant] ?? '') : ''
      sources.push({
        id: `firefox:${variant ? `${variant}:` : ''}${profile}`.slice(0, 128),
        kind: 'firefox',
        label: `Firefox${tag ? ` ${tag}` : ''} · ${shown}`.slice(0, 128),
        storePath,
        ...readableState(storePath),
      })
    }
  }
  return sources
}

const FIREFOX_VARIANT_LABEL: Readonly<Record<string, string>> = {
  snap: 'Snap',
  flatpak: 'Flatpak',
  xdg: '',
}

export type CookieSourceDetection = Readonly<{
  /** Defaults to this host's platform. */
  platform?: NodeJS.Platform
  /** `XDG_CONFIG_HOME`, `LOCALAPPDATA` and `APPDATA`, when set; defaults are under the home. */
  env?: Readonly<Record<string, string | undefined>>
}>

/** An environment directory only when it is absolute: a relative one would resolve against cwd. */
function envDir(value: string | undefined, fallback: string): string {
  return value && isAbsolute(value) ? value : fallback
}

function macSources(homeDir: string): DetectedCookieSource[] {
  const support = join(homeDir, 'Library', 'Application Support')
  const sources = CHROMIUM_VENDORS.flatMap((vendor) =>
    chromiumSources(vendor, join(support, vendor.macDir), (storePath) => ({
      ...readableState(storePath),
      keyScheme: { kind: 'mac_keychain', service: vendor.service },
    }))
  )
  sources.push(...firefoxSources(join(support, 'Firefox')))

  // Safari is detected, not parsed: reporting it as unsupported is a typed
  // state, which is what stops "we found nothing" from being ambiguous.
  for (const candidate of SAFARI_STORE_CANDIDATES) {
    const storePath = join(homeDir, candidate)
    if (!isFile(storePath)) continue
    sources.push({
      id: `safari:${candidate.includes('/Containers/') ? 'container' : 'legacy'}`,
      kind: 'safari',
      label: 'Safari',
      storePath,
      availability: 'unsupported_format',
      detail: 'Safari stores cookies in a binary format this lane does not parse yet',
    })
    break
  }
  return sources
}

function linuxSources(
  homeDir: string,
  env: Readonly<Record<string, string | undefined>>
): DetectedCookieSource[] {
  const config = envDir(env.XDG_CONFIG_HOME, join(homeDir, '.config'))
  const sources = CHROMIUM_VENDORS.flatMap((vendor) =>
    chromiumSources(vendor, join(config, vendor.linuxDir), (storePath) => ({
      ...readableState(storePath),
      keyScheme: {
        kind: 'linux_secret_service',
        lookup: {
          applications: vendor.linuxApplications,
          service: vendor.service,
          kwalletFolder: `${vendor.service.replace(/ Safe Storage$/, '')} Keys`,
        },
      },
    }))
  )
  sources.push(
    ...firefoxSources(join(homeDir, '.mozilla', 'firefox')),
    ...firefoxSources(join(config, 'mozilla', 'firefox'), 'xdg'),
    ...firefoxSources(join(homeDir, 'snap', 'firefox', 'common', '.mozilla', 'firefox'), 'snap'),
    ...firefoxSources(
      join(homeDir, '.var', 'app', 'org.mozilla.firefox', '.mozilla', 'firefox'),
      'flatpak'
    )
  )
  return sources
}

function windowsSources(
  homeDir: string,
  env: Readonly<Record<string, string | undefined>>
): DetectedCookieSource[] {
  const local = envDir(env.LOCALAPPDATA, join(homeDir, 'AppData', 'Local'))
  const roaming = envDir(env.APPDATA, join(homeDir, 'AppData', 'Roaming'))
  // The profiles are listed so the person sees why they cannot be imported, never hidden.
  const sources = CHROMIUM_VENDORS.flatMap((vendor) =>
    chromiumSources(vendor, join(local, ...vendor.windowsDir.split('/')), () => ({
      availability: 'unsupported',
      detail: vendor.windowsDetail,
    }))
  )
  sources.push(...firefoxSources(join(roaming, 'Mozilla', 'Firefox')))
  return sources
}

/**
 * Detects the browser cookie sources installed for one home directory. Ordered
 * by vendor then profile so two runs on the same machine agree.
 */
export function detectCookieSources(
  homeDir: string,
  options: CookieSourceDetection = {}
): readonly DetectedCookieSource[] {
  const platform = options.platform ?? process.platform
  const env = options.env ?? {}
  if (platform === 'darwin') return macSources(homeDir)
  if (platform === 'linux') return linuxSources(homeDir, env)
  if (platform === 'win32') return windowsSources(homeDir, env)
  return []
}

/** How long a Keychain prompt may wait on the person before the read counts as refused. */
const KEYCHAIN_READ_TIMEOUT_MS = 120_000

/**
 * The Keychain read this host performs: fixed argv, no shell, stdio captured. It runs off the
 * event loop: the first read of a browser's item shows a macOS prompt, and a synchronous read held
 * the whole shell until the person answered it.
 */
export async function readKeychainSecretWithSecurity(
  service: string,
  command: readonly string[] = ['/usr/bin/security', 'find-generic-password', '-w', '-s', service]
): Promise<string | null> {
  try {
    const proc = Bun.spawn([...command], {
      stdout: 'pipe',
      stderr: 'ignore',
      stdin: 'ignore',
      timeout: KEYCHAIN_READ_TIMEOUT_MS,
    })
    const [text, exitCode] = await Promise.all([new Response(proc.stdout).text(), proc.exited])
    if (exitCode !== 0 || proc.signalCode) return null
    const secret = text.trim()
    return secret.length > 0 ? secret : null
  } catch {
    return null
  }
}

/** How long one Secret Service client may run, a keyring unlock prompt included. */
const SECRET_SERVICE_TIMEOUT_MS = 120_000
/** A Safe Storage secret is a short token; anything longer is not one. */
const MAX_SECRET_BYTES = 4096

type BoundedRun =
  | Readonly<{ kind: 'missing' }>
  | Readonly<{ kind: 'exited'; code: number; stdout: string; stderrSeen: boolean }>

/** One run of a fixed argv, no shell: stdout bounded, stderr only noticed, never kept or logged. */
export type BoundedRunner = (argv: readonly string[]) => Promise<BoundedRun>

async function boundedText(stream: ReadableStream<Uint8Array>, limit: number): Promise<string> {
  const chunks: Uint8Array[] = []
  let length = 0
  for await (const chunk of stream) {
    if (length < limit) chunks.push(chunk.subarray(0, limit - length))
    length += chunk.byteLength
  }
  return length > limit ? '' : Buffer.concat(chunks).toString('utf8')
}

const runBounded: BoundedRunner = async (argv) => {
  let proc: ReturnType<typeof Bun.spawn>
  try {
    proc = Bun.spawn([...argv], {
      stdout: 'pipe',
      stderr: 'pipe',
      stdin: 'ignore',
      timeout: SECRET_SERVICE_TIMEOUT_MS,
    })
  } catch {
    // Not installed (ENOENT) or not runnable: no client to ask.
    return { kind: 'missing' }
  }
  const [stdout, stderr, code] = await Promise.all([
    boundedText(proc.stdout as ReadableStream<Uint8Array>, MAX_SECRET_BYTES),
    boundedText(proc.stderr as ReadableStream<Uint8Array>, MAX_SECRET_BYTES),
    proc.exited,
  ])
  return {
    kind: 'exited',
    code: proc.signalCode ? -1 : code,
    stdout,
    stderrSeen: stderr.trim().length > 0,
  }
}

/**
 * Reads a Linux browser's Safe Storage secret: `secret-tool` (libsecret, which GNOME Keyring and
 * KWallet's Secret Service bridge both answer) for each application attribute, then
 * `kwallet-query` for a KWallet that keeps the secret in its own folder. A found secret wins; a
 * client that answered without one means not found; no client, or none that answered, is
 * unavailable.
 */
export async function readSecretServiceSecret(
  lookup: SecretLookup,
  run: BoundedRunner = runBounded
): Promise<SecretLookupResult> {
  const attempts = [
    ...lookup.applications.map((application) => [
      'secret-tool',
      'lookup',
      'application',
      application,
    ]),
    [
      'kwallet-query',
      '--read-password',
      lookup.service,
      '--folder',
      lookup.kwalletFolder,
      'kdewallet',
    ],
  ]
  let answered = false
  let failed = false
  for (const argv of attempts) {
    let result: BoundedRun
    try {
      result = await run(argv)
    } catch {
      result = { kind: 'missing' }
    }
    if (result.kind === 'missing') continue
    // Only the trailing newline a client prints is trimmed: a secret is used as stored.
    const secret = result.stdout.replace(/\r?\n$/, '')
    if (result.code === 0 && secret.length > 0) return { state: 'found', secret }
    // A client that complains is a service that could not be reached (no D-Bus session, no
    // keyring daemon, no wallet); a silent non-zero exit is a lookup without a match.
    if (result.stderrSeen) failed = true
    else answered = true
  }
  if (answered) return { state: 'not_found' }
  return {
    state: 'unavailable',
    reason: failed
      ? 'the Secret Service did not answer'
      : 'no Secret Service client (secret-tool) is installed',
  }
}

/**
 * PBKDF2-HMAC-SHA1 with the fixed "saltysalt" salt: 1003 iterations on macOS, 1 on Linux.
 */
export function deriveChromiumKey(secret: string, iterations = 1003): Buffer {
  return pbkdf2Sync(secret, 'saltysalt', iterations, 16, 'sha1')
}

/** The fixed password a Linux Chromium encrypts "v10" values with when it has no keyring. */
export const CHROMIUM_LINUX_V10_PASSWORD = 'peanuts'

/** A Linux key: one PBKDF2 iteration. */
export function deriveLinuxChromiumKey(secret: string): Buffer {
  return deriveChromiumKey(secret, 1)
}

/**
 * Whether a store's plaintexts start with the 32-byte SHA-256 of the host: true from meta version
 * 24, false before it, undefined when the store has no readable meta table.
 */
function chromiumHashPrefixed(database: Database): boolean | undefined {
  try {
    const row = database.query("SELECT value FROM meta WHERE key = 'version'").get() as {
      value?: unknown
    } | null
    const version = Number(row?.value)
    return Number.isInteger(version) ? version >= 24 : undefined
  } catch {
    return undefined
  }
}

export type ChromiumDecryptOptions = Readonly<{
  /** The row's `host_key`: the domain hash is checked against it. */
  hostKey?: string
  /** From the store's meta version; undefined decides by the hash itself. */
  hashPrefixed?: boolean
}>

/**
 * Decrypts one Chromium cookie value. Returns null when the bytes are not a
 * value this scheme produced (a legacy plaintext row, a short read, a wrong
 * key) so the caller can report a typed failure instead of inventing a value.
 *
 * With a host key, a hash-prefixed plaintext must carry that host's hash: a
 * wrong key that happens to unpad cleanly is refused rather than returned.
 */
export function decryptChromiumValue(
  encrypted: Uint8Array,
  key: Buffer,
  options: ChromiumDecryptOptions = {}
): string | null {
  const bytes = Buffer.from(encrypted)
  if (bytes.length <= 3) return null
  const prefix = bytes.subarray(0, 3).toString('utf8')
  if (prefix !== 'v10' && prefix !== 'v11') return null
  let plaintext: Buffer
  try {
    const decipher = createDecipheriv('aes-128-cbc', key, Buffer.alloc(16, ' '))
    plaintext = Buffer.concat([decipher.update(bytes.subarray(3)), decipher.final()])
  } catch {
    return null
  }
  const hash =
    options.hostKey === undefined
      ? undefined
      : createHash('sha256').update(options.hostKey).digest()
  const carriesHash =
    hash !== undefined && plaintext.length >= 32 && plaintext.subarray(0, 32).equals(hash)
  if (options.hashPrefixed === true) {
    if (plaintext.length < 32 || (hash !== undefined && !carriesHash)) return null
    return plaintext.subarray(32).toString('utf8')
  }
  if (options.hashPrefixed === false) return plaintext.toString('utf8')
  if (hash !== undefined) return (carriesHash ? plaintext.subarray(32) : plaintext).toString('utf8')
  // No meta and no host: a value longer than a hash is taken to carry one (Chrome 24+).
  return (plaintext.length > 32 ? plaintext.subarray(32) : plaintext).toString('utf8')
}

/**
 * The `cookies.samesite` column is Chromium's own `net::CookieSameSite` enum:
 * -1 unspecified, 0 no_restriction, 1 lax, 2 strict. A real store never holds
 * 3, so treating 1 as no_restriction (the shape of the extension API's enum
 * instead of the column's) silently promotes Lax to None — a cross-site
 * sendability upgrade — on the majority of rows. Verified against a real
 * Chrome profile: the column's observed values are exactly -1/0/1/2.
 */
export function chromiumSameSiteFromColumn(value: unknown): ImportedCookie['sameSite'] {
  switch (value) {
    case 0:
      return 'no_restriction'
    case 1:
      return 'lax'
    case 2:
      return 'strict'
    default:
      return 'unspecified'
  }
}

/** The inverse, for writing a value back into the same column. */
export function chromiumSameSiteToColumn(sameSite: ImportedCookie['sameSite']): number {
  switch (sameSite) {
    case 'no_restriction':
      return 0
    case 'lax':
      return 1
    case 'strict':
      return 2
    default:
      return -1
  }
}

/**
 * The columns of an existing store. A real Chromium-family profile carries
 * `has_cross_site_ancestor`; older builds and hand-built fixtures use
 * `is_cross_site`. Reading the schema first keeps one column-name difference
 * from turning a readable store into a typed `unreadable`.
 */
function cookieColumns(database: Database): ReadonlySet<string> {
  try {
    const rows = database.query('PRAGMA table_info(cookies)').all() as Array<{
      name?: unknown
    }>
    return new Set(rows.map((row) => String(row.name ?? '')))
  } catch {
    return new Set<string>()
  }
}

/** Chromium's epoch: microseconds since 1601-01-01. */
const CHROMIUM_EPOCH_OFFSET_MS = 11_644_473_600_000

function firefoxSameSite(value: unknown): ImportedCookie['sameSite'] {
  switch (value) {
    case 'None':
    case 0:
      return 'no_restriction'
    case 'Lax':
    case 1:
      return 'lax'
    case 'Strict':
    case 2:
      return 'strict'
    default:
      return 'unspecified'
  }
}

function chromiumExpiry(expiresUtc: unknown): string | undefined {
  // Chromium counts microseconds since 1601-01-01; 0 means a session cookie.
  if (typeof expiresUtc !== 'number' || expiresUtc <= 0) return undefined
  const epochMs = Math.round(expiresUtc / 1000 - CHROMIUM_EPOCH_OFFSET_MS)
  if (epochMs <= 0) return undefined
  return new Date(epochMs).toISOString()
}

/** Firefox counts seconds, and from store version 16 (Firefox 142) milliseconds. */
function firefoxExpiry(expiry: unknown, unitMs: number): string | undefined {
  if (typeof expiry !== 'number' || expiry <= 0) return undefined
  // The last date there is: old stores hold cookies that expire long after it.
  return new Date(Math.min(expiry * unitMs, 8.64e15)).toISOString()
}

/**
 * The cookies a site set as itself. Firefox also keeps one jar per site that embeds it, named by
 * a partition key: those cookies are the embedded page's, often of a signed-out visitor.
 */
function firefoxTable(database: Database): string {
  const columns = database.query('PRAGMA table_info(moz_cookies)').all() as { name?: unknown }[]
  return columns.some((column) => column.name === 'originAttributes')
    ? "(SELECT * FROM moz_cookies WHERE originAttributes NOT LIKE '%partitionKey=%' ORDER BY originAttributes)"
    : 'moz_cookies'
}

function oversize(
  cookies: readonly ImportedCookie[],
  maxCookies: number,
  maxBytes: number
): CookieReadResult | null {
  if (cookies.length > maxCookies) {
    return {
      ok: false,
      code: 'limit_exceeded',
      message: `the source holds more than ${maxCookies} cookies`,
      remediation: { action: 'cookieImport.narrowDomains' },
    }
  }
  if (serializedCookieByteLength(cookies) > maxBytes) {
    return {
      ok: false,
      code: 'limit_exceeded',
      message: `the source serializes beyond ${maxBytes} bytes`,
      remediation: { action: 'cookieImport.narrowDomains' },
    }
  }
  return null
}

/** One domain family a source holds cookies under, and how many: never a name or a value. */
type CookieDomainCount = Readonly<{
  domain: string
  cookies: number
  importable: boolean
}>

export type CookieDomainsResult =
  | Readonly<{ ok: true; domains: readonly CookieDomainCount[] }>
  | Readonly<{ ok: false; code: CookieReadErrorCode; message: string }>

/** The most domain families one listing reports, the busiest first. */
const MAX_DOMAIN_FAMILIES = 5000
/** Distinct hosts read from one store before they are folded into families. */
const MAX_DOMAIN_HOSTS = 100_000

/**
 * The domain families a source holds cookies under, with counts, for the import panel to choose
 * from. It reads the host column alone: no value, no name, and no Keychain prompt.
 */
export function countCookieDomains(source: DetectedCookieSource): CookieDomainsResult {
  if (source.availability === 'unsupported')
    return {
      ok: false,
      code: 'unsupported_format',
      message: `this profile cannot be imported: ${source.detail ?? 'unsupported'}`,
    }
  if (source.availability === 'unsupported_format' || source.kind === 'safari')
    return {
      ok: false,
      code: 'unsupported_format',
      message: source.detail ?? 'this store format is not supported yet',
    }
  if (source.availability === 'locked' || !existsSync(source.storePath))
    return {
      ok: false,
      code: 'unreadable',
      message: 'the cookie store is not readable right now',
    }
  let database: Database
  try {
    database = new Database(source.storePath, { readonly: true })
  } catch {
    return {
      ok: false,
      code: 'unreadable',
      message: 'the cookie store could not be opened',
    }
  }
  try {
    const [table, column] =
      source.kind === 'firefox' ? [firefoxTable(database), 'host'] : ['cookies', 'host_key']
    const rows = database
      .query(`SELECT ${column} AS host, COUNT(*) AS count FROM ${table} GROUP BY ${column} LIMIT ?`)
      .all(MAX_DOMAIN_HOSTS) as Array<{ host?: unknown; count?: unknown }>
    const families = new Map<string, number>()
    for (const row of rows) {
      if (typeof row.host !== 'string' || typeof row.count !== 'number') continue
      const family = registrableFamily(row.host)
      if (family) families.set(family, (families.get(family) ?? 0) + row.count)
    }
    const domains = [...families]
      .map(([domain, cookies]) => ({
        domain,
        cookies,
        importable: cookieFamilyImportable(domain),
      }))
      .toSorted(
        (left, right) => right.cookies - left.cookies || left.domain.localeCompare(right.domain)
      )
      .slice(0, MAX_DOMAIN_FAMILIES)
    return { ok: true, domains }
  } catch {
    return {
      ok: false,
      code: 'unreadable',
      message: 'the cookie store could not be read',
    }
  } finally {
    database.close()
  }
}

/**
 * A SQL filter keeping the rows whose host is under one of `domains`' families, with its
 * parameters: the plan imports by family, so a source read for a plan reads only those rows and
 * a large profile is not refused for cookies the plan would skip.
 */
function hostFilter(
  column: string,
  domains: readonly string[] | undefined
): { where: string; params: string[] } {
  if (domains === undefined) return { where: '', params: [] }
  const families = [
    ...new Set(
      domains
        .map((domain) => normalizeCookieDomain(domain))
        .map((domain) => (domain ? registrableFamily(domain) : null))
        .filter((family): family is string => family !== null)
    ),
  ].slice(0, 128)
  if (families.length === 0) return { where: ' WHERE 0', params: [] }
  const escape = (value: string) => value.replace(/[\\%_]/g, (match) => `\\${match}`)
  const clauses = families.map(
    () => `lower(${column}) = ? OR lower(${column}) = ? OR lower(${column}) LIKE ? ESCAPE '\\'`
  )
  return {
    where: ` WHERE ${clauses.join(' OR ')}`,
    params: families.flatMap((family) => [family, `.${family}`, `%.${escape(family)}`]),
  }
}

/** Reads one detected source. The store read is synchronous SQLite; the Keychain read waits on
 *  the person, so the whole read is a promise. With `domains`, only the rows under those domains'
 *  families are read. */
export async function readCookieSource(
  source: DetectedCookieSource,
  deps: CookieSourceDeps = {},
  domains?: readonly string[]
): Promise<CookieReadResult> {
  const maxCookies = deps.maxCookies ?? COOKIE_IMPORT_MAX_COOKIES
  const maxBytes = deps.maxSerializedBytes ?? COOKIE_IMPORT_MAX_SERIALIZED_BYTES

  if (source.availability === 'unsupported') {
    return {
      ok: false,
      code: 'unsupported_format',
      message: `this profile cannot be imported: ${source.detail ?? 'unsupported'}`,
      remediation: { action: 'cookieImport.chooseAnotherSource' },
    }
  }
  if (source.availability === 'unsupported_format') {
    return {
      ok: false,
      code: 'unsupported_format',
      message: source.detail ?? 'this store format is not supported yet',
      remediation: { action: 'cookieImport.chooseAnotherSource' },
    }
  }
  if (source.availability === 'locked' || !existsSync(source.storePath)) {
    return {
      ok: false,
      code: 'unreadable',
      message: 'the cookie store is not readable right now',
      remediation: { action: 'cookieImport.closeBrowserAndRetry' },
    }
  }

  if (source.kind === 'safari') {
    return {
      ok: false,
      code: 'unsupported_format',
      message: 'Safari stores cookies in a binary format this lane does not parse yet',
      remediation: { action: 'cookieImport.chooseAnotherSource' },
    }
  }

  if (source.kind === 'firefox') return readFirefoxSource(source, maxCookies, maxBytes, domains)

  const vendor = CHROMIUM_VENDORS.find((entry) => entry.kind === source.kind)
  if (!vendor)
    return {
      ok: false,
      code: 'unknown_source',
      message: 'unknown source kind',
    }
  const scheme = source.keyScheme ?? { kind: 'mac_keychain', service: vendor.service }
  return readChromiumSource(source, chromiumKeys(scheme, deps), maxCookies, maxBytes, domains)
}

/**
 * A source's value keys by scheme prefix. `need` resolves the key for "v10" or "v11" only when a
 * row carries that prefix, so a store that needs no secret never prompts for one; a key that
 * cannot be had is the typed failure the read returns.
 */
type ChromiumKeys = (prefix: 'v10' | 'v11') => Promise<Buffer | CookieReadFailure>
type CookieReadFailure = Extract<CookieReadResult, { ok: false }>

function chromiumKeys(scheme: ChromiumKeyScheme, deps: CookieSourceDeps): ChromiumKeys {
  if (scheme.kind === 'mac_keychain') {
    let key: Promise<Buffer | CookieReadFailure> | undefined
    // macOS uses one Keychain key for both prefixes.
    return () =>
      (key ??= (async () => {
        const keychain = deps.keychainSecret ?? readKeychainSecretWithSecurity
        const secret = await keychain(scheme.service)
        if (secret === null)
          return {
            ok: false,
            code: 'keychain_denied',
            message: `the "${scheme.service}" Keychain item was not readable`,
            remediation: { action: 'cookieImport.grantKeychainAccess' },
          }
        return deriveChromiumKey(secret)
      })())
  }
  const v10 = deriveLinuxChromiumKey(CHROMIUM_LINUX_V10_PASSWORD)
  let v11: Promise<Buffer | CookieReadFailure> | undefined
  return async (prefix) => {
    if (prefix === 'v10') return v10
    return (v11 ??= (async (): Promise<Buffer | CookieReadFailure> => {
      const reader = deps.secretService ?? ((lookup) => readSecretServiceSecret(lookup))
      let answer: SecretLookupResult
      try {
        answer = await reader(scheme.lookup)
      } catch {
        answer = { state: 'unavailable', reason: 'the Secret Service did not answer' }
      }
      if (answer.state === 'found') return deriveLinuxChromiumKey(answer.secret)
      if (answer.state === 'not_found')
        return {
          ok: false,
          code: 'secret_not_found',
          message: `the "${scheme.lookup.service}" secret was not found or not unlocked in the Secret Service`,
          remediation: { action: 'cookieImport.unlockKeyringAndRetry' },
        }
      return {
        ok: false,
        code: 'secret_service_unavailable',
        message: `the "${scheme.lookup.service}" secret could not be read: ${answer.reason}`,
        remediation: { action: 'cookieImport.startSecretService' },
      }
    })())
  }
}

function readFirefoxSource(
  source: DetectedCookieSource,
  maxCookies: number,
  maxBytes: number,
  domains?: readonly string[]
): CookieReadResult {
  let database: Database
  try {
    database = new Database(source.storePath, { readonly: true })
  } catch {
    return {
      ok: false,
      code: 'unreadable',
      message: 'the cookie store could not be opened',
    }
  }
  try {
    const filter = hostFilter('host', domains)
    const rows = database
      .query(
        `SELECT host, name, value, path, expiry, isSecure, isHttpOnly, sameSite FROM ${firefoxTable(database)}${filter.where} LIMIT ?`
      )
      .all(...filter.params, maxCookies + 1) as Array<Record<string, unknown>>
    const { user_version: version } = database.query('PRAGMA user_version').get() as {
      user_version: number
    }
    const unitMs = version >= 16 ? 1 : 1000
    // One cookie per host, name and path: the one outside any container comes first and stays.
    const seen = new Set<string>()
    const own = rows.filter((row) => {
      const key = JSON.stringify([row.host, row.name, row.path])
      return !seen.has(key) && seen.add(key)
    })
    const cookies: ImportedCookie[] = own.map((row) => ({
      domain: String(row.host ?? ''),
      name: String(row.name ?? ''),
      value: String(row.value ?? ''),
      path: typeof row.path === 'string' && row.path.length > 0 ? row.path : '/',
      secure: row.isSecure === 1,
      httpOnly: row.isHttpOnly === 1,
      sameSite: firefoxSameSite(row.sameSite),
      ...(firefoxExpiry(row.expiry, unitMs)
        ? { expiresAt: firefoxExpiry(row.expiry, unitMs) }
        : {}),
    }))
    return oversize(cookies, maxCookies, maxBytes) ?? { ok: true, cookies }
  } catch {
    return {
      ok: false,
      code: 'unreadable',
      message: 'the cookie store could not be read',
    }
  } finally {
    database.close()
  }
}

async function readChromiumSource(
  source: DetectedCookieSource,
  keys: ChromiumKeys,
  maxCookies: number,
  maxBytes: number,
  domains?: readonly string[]
): Promise<CookieReadResult> {
  // macOS reads the Keychain before the store, as it always has: the person answers one prompt
  // and a refusal is typed before any row is touched.
  if (source.keyScheme === undefined || source.keyScheme.kind === 'mac_keychain') {
    const key = await keys('v10')
    if (!Buffer.isBuffer(key)) return key
  }

  let database: Database
  try {
    database = new Database(source.storePath, { readonly: true })
  } catch {
    return {
      ok: false,
      code: 'unreadable',
      message: 'the cookie store could not be opened',
    }
  }
  try {
    const columns = cookieColumns(database)
    // Every column the mapping needs, whether or not this build of the store
    // has it. A missing optional column resolves to NULL and reads as absent;
    // a missing REQUIRED one means this is not a Chromium cookie store at all,
    // which is a format answer, not an I/O failure.
    const required = ['host_key', 'name', 'path', 'is_secure', 'is_httponly', 'samesite']
    if (!required.every((column) => columns.has(column))) {
      return {
        ok: false,
        code: 'unsupported_format',
        message: 'the store is a SQLite database without the Chromium cookie columns',
        remediation: { action: 'cookieImport.chooseAnotherSource' },
      }
    }
    const selection = [
      'host_key',
      'name',
      'path',
      'is_secure',
      'is_httponly',
      'samesite',
      'encrypted_value',
      'value',
      'expires_utc',
      'top_frame_site_key',
      // The partition flag is spelled `has_cross_site_ancestor` in current
      // Chromium and `is_cross_site` in older builds; either name is read and
      // a store carrying neither simply has no partition flag.
      'has_cross_site_ancestor',
      'is_cross_site',
    ]
      .map((column) => (columns.has(column) ? column : `NULL AS ${column}`))
      .join(', ')
    const filter = hostFilter('host_key', domains)
    const rows = database
      .query(`SELECT ${selection} FROM cookies${filter.where} LIMIT ?`)
      .all(...filter.params, maxCookies + 1) as Array<Record<string, unknown>>
    const hashPrefixed = chromiumHashPrefixed(database)

    // Each prefix's key, resolved once and only when a row needs it: a Linux store of "v10" rows
    // never asks the Secret Service.
    const resolved = new Map<'v10' | 'v11', Buffer>()
    for (const row of rows) {
      const encrypted = row.encrypted_value as Uint8Array | null
      if (!encrypted || encrypted.byteLength <= 3) continue
      const prefix = Buffer.from(encrypted.subarray(0, 3)).toString('utf8')
      if ((prefix !== 'v10' && prefix !== 'v11') || resolved.has(prefix)) continue
      const key = await keys(prefix)
      // A key that cannot be had fails the read: rows under it are not skipped in silence.
      if (!Buffer.isBuffer(key)) return key
      resolved.set(prefix, key)
    }

    const cookies: ImportedCookie[] = []
    let undecryptable = 0
    for (const row of rows) {
      const encrypted = row.encrypted_value as Uint8Array | null
      let value: string | null
      if (encrypted && encrypted.byteLength > 0) {
        const prefix = Buffer.from(encrypted.subarray(0, 3)).toString('utf8')
        const key = resolved.get(prefix === 'v11' ? 'v11' : 'v10')
        value = key
          ? decryptChromiumValue(encrypted, key, {
              hostKey: String(row.host_key ?? ''),
              ...(hashPrefixed !== undefined ? { hashPrefixed } : {}),
            })
          : null
        if (value === null) {
          undecryptable += 1
          continue
        }
      } else {
        // A row whose value never went through OS encryption (legacy installs,
        // a Linux-built store) keeps it in the plaintext column.
        value = typeof row.value === 'string' ? row.value : ''
      }
      // A cookie is partitioned only when it carries a partition key's
      // top-level site: the stored flag alone is 1 on nearly every row of a
      // real profile (it is the column's migration default) and would mark
      // ordinary cookies as partitioned.
      const partitionTopLevelSite =
        typeof row.top_frame_site_key === 'string' && row.top_frame_site_key.length > 0
          ? row.top_frame_site_key
          : undefined
      const hasCrossSiteAncestor = row.has_cross_site_ancestor === 1 || row.is_cross_site === 1
      cookies.push({
        domain: String(row.host_key ?? ''),
        name: String(row.name ?? ''),
        value,
        path: typeof row.path === 'string' && row.path.length > 0 ? row.path : '/',
        secure: row.is_secure === 1,
        httpOnly: row.is_httponly === 1,
        sameSite: chromiumSameSiteFromColumn(row.samesite),
        ...(partitionTopLevelSite
          ? {
              partitionKey: {
                topLevelSite: partitionTopLevelSite,
                hasCrossSiteAncestor,
              },
            }
          : {}),
        ...(chromiumExpiry(row.expires_utc) ? { expiresAt: chromiumExpiry(row.expires_utc) } : {}),
      })
    }

    // Every row failing decryption is a decryption failure, not an empty
    // browser: the caller must never read it as "this profile has no cookies".
    if (cookies.length === 0 && undecryptable > 0) {
      return {
        ok: false,
        code: 'decryption_failed',
        message: `${undecryptable} stored values could not be decrypted with this browser's key`,
        remediation: {
          action:
            source.keyScheme?.kind === 'linux_secret_service'
              ? 'cookieImport.unlockKeyringAndRetry'
              : 'cookieImport.lockKeychainAndRetry',
        },
      }
    }
    const limit = oversize(cookies, maxCookies, maxBytes)
    if (limit) return limit
    // Partially undecryptable sources still import what they can; the typed
    // failure is reserved for a source that yields nothing at all.
    return { ok: true, cookies }
  } catch {
    return {
      ok: false,
      code: 'unreadable',
      message: 'the cookie store could not be read',
    }
  } finally {
    database.close()
  }
}
