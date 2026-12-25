// Which browser a lane runs, hermetic: an installed Chrome, Chromium or Chrome for Testing, Edge
// on Windows, else the pinned headless shell, downloaded, verified and installed in one step.
import { afterEach, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deflateRawSync } from 'node:zlib'

import {
  installedBrowserCandidates,
  isSnapBrowser,
  wrappedBrowserBinary,
  resolveLaneBrowser,
  type BrowserResolveDeps,
} from '../shell/src/dev-runtime/browser/browser-resolve'
import {
  cftPlatform,
  ensureHeadlessShell,
  HEADLESS_SHELL_PIN,
  headlessShellDownloadUrl,
  headlessShellRoot,
  readZipDirectory,
  safeEntryPath,
  verifiedHeadlessShell,
  zipEndRecord,
  type HeadlessShellFetch,
  type HeadlessShellPin,
} from '../shell/src/dev-runtime/browser/headless-shell'

function deps(
  files: readonly string[],
  overrides: Partial<BrowserResolveDeps> = {}
): BrowserResolveDeps {
  const present = new Set(files)
  return {
    platform: 'darwin',
    env: {},
    home: '/Users/a',
    exists: (path) => present.has(path),
    realpath: (path) => path,
    readHead: () => undefined,
    ...overrides,
  }
}

describe('browser resolution order', () => {
  const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  const chromium = '/Applications/Chromium.app/Contents/MacOS/Chromium'
  const userCft =
    '/Users/a/Applications/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing'

  test('macOS: Chrome before Chromium before Chrome for Testing, in either Applications', () => {
    expect(resolveLaneBrowser(deps([chromium, chrome]))).toEqual({
      kind: 'installed',
      path: chrome,
      product: 'chrome',
    })
    expect(resolveLaneBrowser(deps([chromium, userCft]))).toMatchObject({ path: chromium })
    expect(resolveLaneBrowser(deps([userCft]))).toMatchObject({
      path: userCft,
      product: 'chrome-for-testing',
    })
  })

  test('nothing installed: the pinned download', () => {
    expect(resolveLaneBrowser(deps([]))).toEqual({
      kind: 'download',
      reason: 'no Chrome, Chromium or Edge is installed',
    })
  })

  test('ADEA_BROWSER_PATH wins when it names a file', () => {
    expect(
      resolveLaneBrowser(deps(['/opt/b', chrome], { env: { ADEA_BROWSER_PATH: '/opt/b' } }))
    ).toEqual({ kind: 'installed', path: '/opt/b', product: 'override' })
    expect(
      resolveLaneBrowser(deps([chrome], { env: { ADEA_BROWSER_PATH: '/missing' } })).kind
    ).toBe('download')
  })

  test('Windows: Chrome, then Edge, then the download', () => {
    const env = { ProgramFiles: 'C:\\PF', 'ProgramFiles(x86)': 'C:\\PF86', LOCALAPPDATA: 'C:\\L' }
    const edge = 'C:\\PF86\\Microsoft\\Edge\\Application\\msedge.exe'
    const winChrome = 'C:\\L\\Google\\Chrome\\Application\\chrome.exe'
    expect(
      resolveLaneBrowser(deps([edge, winChrome], { platform: 'win32', env, home: 'C:\\U' }))
    ).toMatchObject({ path: winChrome, product: 'chrome' })
    expect(resolveLaneBrowser(deps([edge], { platform: 'win32', env, home: 'C:\\U' }))).toEqual({
      kind: 'installed',
      path: edge,
      product: 'edge',
    })
    // Edge is a Windows fallback only.
    expect(resolveLaneBrowser(deps([edge], { platform: 'linux', env })).kind).toBe('download')
  })

  test('Linux: a snap Chromium is passed over for the download', () => {
    const snapWrapper = '/usr/bin/chromium-browser'
    const result = resolveLaneBrowser(
      deps([snapWrapper, '/snap/bin/chromium'], {
        platform: 'linux',
        readHead: (path) =>
          path === snapWrapper ? '#!/bin/sh\nexec /snap/bin/chromium "$@"' : undefined,
      })
    )
    expect(result).toEqual({
      kind: 'download',
      reason: 'the only Chromium installed is a snap, which cannot open the lane profile',
    })
    // A symlink into /snap is a snap too; a real Chrome next to it is used.
    expect(
      isSnapBrowser('/usr/bin/chromium', {
        realpath: () => '/snap/chromium/1/usr/lib/chromium',
        readHead: () => undefined,
      })
    ).toBe(true)
    expect(
      resolveLaneBrowser(
        deps(['/usr/bin/google-chrome', '/snap/bin/chromium'], { platform: 'linux' })
      )
    ).toMatchObject({ path: '/usr/bin/google-chrome' })
  })

  test("Linux: a launcher script is replaced by the binary it runs, so the person's flags never apply", () => {
    // Arch's /usr/bin/chromium: reads ~/.config/chromium-flags.conf, then execs the binary.
    const arch = `#!/bin/bash
XDG_CONFIG_HOME=\${XDG_CONFIG_HOME:-~/.config}
CHROMIUM_FLAGS=$(cat "$XDG_CONFIG_HOME/chromium-flags.conf")
exec /opt/chromium-build/chromium $CHROMIUM_FLAGS "$@"`
    const elf = '\x7fELF\x02\x01'
    const heads: Record<string, string> = {
      '/usr/bin/chromium': arch,
      '/opt/chromium-build/chromium': elf,
    }
    expect(
      resolveLaneBrowser(
        deps(['/usr/bin/chromium', '/opt/chromium-build/chromium'], {
          platform: 'linux',
          readHead: (path) => heads[path],
        })
      )
    ).toEqual({ kind: 'installed', path: '/opt/chromium-build/chromium', product: 'chromium' })

    // Google's wrapper runs "$HERE/chrome" from its own (symlink-resolved) directory.
    const google =
      '#!/bin/bash\nHERE="$(dirname "$(readlink -f "$0")")"\nexec -a "$0" "$HERE/chrome" "$@"'
    expect(
      wrappedBrowserBinary('/usr/bin/google-chrome', {
        exists: (path) => path === '/opt/google/chrome-beta/chrome',
        realpath: () => '/opt/google/chrome-beta/google-chrome',
        readHead: (path) => (path === '/usr/bin/google-chrome' ? google : elf),
      })
    ).toBe('/opt/google/chrome-beta/chrome')

    // The real binaries are listed before their launchers.
    const linux = installedBrowserCandidates('linux', {}, '/h').map((candidate) => candidate.path)
    expect(linux.indexOf('/opt/google/chrome/chrome')).toBeLessThan(
      linux.indexOf('/usr/bin/google-chrome')
    )
    expect(linux.indexOf('/usr/lib/chromium/chromium')).toBeLessThan(
      linux.indexOf('/usr/bin/chromium')
    )
    expect(
      resolveLaneBrowser(
        deps(['/usr/bin/chromium', '/usr/lib/chromium/chromium'], {
          platform: 'linux',
          readHead: (path) => (path === '/usr/bin/chromium' ? arch : elf),
        })
      )
    ).toMatchObject({ path: '/usr/lib/chromium/chromium' })
  })

  test('Linux: a launcher whose binary cannot be found is passed over, never run', () => {
    const script = '#!/bin/sh\nexec "$BROWSER_BIN" $CHROMIUM_FLAGS "$@"'
    expect(
      resolveLaneBrowser(deps(['/usr/bin/chromium'], { platform: 'linux', readHead: () => script }))
    ).toEqual({
      kind: 'download',
      reason: 'the installed Chromium is a launcher script whose browser binary was not found',
    })
    // A launcher that execs another launcher is not a binary either.
    expect(
      wrappedBrowserBinary('/usr/bin/chromium', {
        exists: () => true,
        realpath: (path) => path,
        readHead: () => '#!/bin/sh\nexec /usr/local/bin/chromium "$@"',
      })
    ).toBeUndefined()
    // macOS and Windows candidates are never read as scripts.
    expect(
      resolveLaneBrowser(
        deps(['/Applications/Chromium.app/Contents/MacOS/Chromium'], { readHead: () => script })
      )
    ).toMatchObject({ kind: 'installed', product: 'chromium' })
  })

  test('every platform lists its candidates', () => {
    expect(installedBrowserCandidates('linux', {}, '/h').length).toBeGreaterThan(3)
    expect(installedBrowserCandidates('darwin', {}, '/h')[1]?.path).toBe(
      '/h/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
    )
  })
})

describe('the checked-in pin', () => {
  test('names a version, the CfT host and a digest and size for every platform it serves', () => {
    expect(HEADLESS_SHELL_PIN.version).toMatch(/^\d+\.\d+\.\d+\.\d+$/)
    expect(HEADLESS_SHELL_PIN.host).toBe('storage.googleapis.com')
    for (const name of ['mac-arm64', 'mac-x64', 'linux64', 'win64', 'win32']) {
      const entry = HEADLESS_SHELL_PIN.platforms[name]
      expect(entry?.sha256).toMatch(/^[0-9a-f]{64}$/)
      expect(entry?.bytes).toBeGreaterThan(50_000_000)
      expect(new URL(headlessShellDownloadUrl(HEADLESS_SHELL_PIN, name)).hostname).toBe(
        HEADLESS_SHELL_PIN.host
      )
    }
    expect(headlessShellDownloadUrl(HEADLESS_SHELL_PIN, 'mac-arm64')).toBe(
      `https://storage.googleapis.com/chrome-for-testing-public/${HEADLESS_SHELL_PIN.version}/mac-arm64/chrome-headless-shell-mac-arm64.zip`
    )
  })

  test('host platforms map to CfT names', () => {
    expect(cftPlatform('darwin', 'arm64')).toBe('mac-arm64')
    expect(cftPlatform('darwin', 'x64')).toBe('mac-x64')
    expect(cftPlatform('linux', 'x64')).toBe('linux64')
    expect(cftPlatform('win32', 'arm64')).toBe('win64')
    expect(cftPlatform('freebsd', 'x64')).toBeUndefined()
  })
})

type ZipFile = { name: string; data: Uint8Array; mode?: number; store?: boolean }

/** A small zip, as CfT's are: deflate or stored entries, Unix modes in the external attributes. */
function makeZip(files: readonly ZipFile[]): Uint8Array {
  const locals: Buffer[] = []
  const centrals: Buffer[] = []
  let offset = 0
  for (const file of files) {
    const name = Buffer.from(file.name)
    const body = file.store ? Buffer.from(file.data) : deflateRawSync(file.data)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(file.store ? 0 : 8, 8)
    local.writeUInt32LE(body.length, 18)
    local.writeUInt32LE(file.data.length, 22)
    local.writeUInt16LE(name.length, 26)
    locals.push(local, name, body)
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(0x031e, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(file.store ? 0 : 8, 10)
    central.writeUInt32LE(body.length, 20)
    central.writeUInt32LE(file.data.length, 24)
    central.writeUInt16LE(name.length, 28)
    central.writeUInt32LE(((file.mode ?? 0o100644) << 16) >>> 0, 38)
    central.writeUInt32LE(offset, 42)
    centrals.push(central, name)
    offset += 30 + name.length + body.length
  }
  const directory = Buffer.concat(centrals)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(files.length, 8)
  end.writeUInt16LE(files.length, 10)
  end.writeUInt32LE(directory.length, 12)
  end.writeUInt32LE(offset, 16)
  return new Uint8Array(Buffer.concat([...locals, directory, end]))
}

const executable = new TextEncoder().encode('#!/bin/sh\necho headless shell\n'.repeat(200))
const shellZip = makeZip([
  { name: 'chrome-headless-shell-linux64/', data: new Uint8Array(), mode: 0o040755, store: true },
  { name: 'chrome-headless-shell-linux64/chrome-headless-shell', data: executable, mode: 0o100755 },
  {
    name: 'chrome-headless-shell-linux64/LICENSE',
    data: new TextEncoder().encode('license'),
    store: true,
  },
])
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')

function testPin(archive: Uint8Array, digest = sha256(archive)): HeadlessShellPin {
  return {
    version: '1.2.3.4',
    host: 'storage.googleapis.com',
    url: 'https://storage.googleapis.com/cft/{version}/{platform}/chrome-headless-shell-{platform}.zip',
    platforms: { linux64: { sha256: digest, bytes: archive.byteLength } },
  }
}

/** Serves `archive`, honouring a range; `cutAt` ends the first response early, as a dropped link. */
function servingFetch(archive: Uint8Array, options: { cutAt?: number; url?: string } = {}) {
  const requests: Record<string, string>[] = []
  let cut = options.cutAt
  const fetch: HeadlessShellFetch = async (url, init) => {
    requests.push(init.headers)
    const range = /^bytes=(\d+)-$/.exec(init.headers.range ?? '')
    const start = range ? Number(range[1]) : 0
    const end = cut ?? archive.byteLength
    const cutNow = cut !== undefined
    cut = undefined
    let sent = false
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (!sent) {
          sent = true
          controller.enqueue(archive.slice(start, end))
        } else if (cutNow) controller.error(new Error('connection reset'))
        else controller.close()
      },
    })
    return { ok: true, status: range ? 206 : 200, url: options.url ?? url, body }
  }
  return { fetch, requests }
}

const dirs: string[] = []
const dataDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'adea-shell-'))
  dirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('zip reading', () => {
  test('the end record and directory name every entry with its method and mode', () => {
    const end = zipEndRecord(shellZip.subarray(-200), shellZip.byteLength)
    expect(end.count).toBe(3)
    const entries = readZipDirectory(
      shellZip.subarray(end.offset, end.offset + end.size),
      end.count
    )
    expect(entries.map((entry) => [entry.name, entry.method, entry.mode.toString(8)])).toEqual([
      ['chrome-headless-shell-linux64/', 0, '40755'],
      ['chrome-headless-shell-linux64/chrome-headless-shell', 8, '100755'],
      ['chrome-headless-shell-linux64/LICENSE', 0, '100644'],
    ])
    expect(() => zipEndRecord(new Uint8Array(40), 40)).toThrow('no zip directory')
  })

  test('entries stay inside the install folder; links and escapes are refused', () => {
    expect(safeEntryPath('/r', { name: 'a/b', mode: 0o100644 })).toBe('/r/a/b')
    expect(safeEntryPath('/r', { name: 'a/', mode: 0o040755 })).toBeUndefined()
    expect(() => safeEntryPath('/r', { name: '../x', mode: 0o100644 })).toThrow('unsafe path')
    expect(() => safeEntryPath('/r', { name: '/etc/x', mode: 0o100644 })).toThrow('unsafe path')
    expect(() => safeEntryPath('/r', { name: 'C:/x', mode: 0o100644 })).toThrow('unsafe path')
    expect(() => safeEntryPath('/r', { name: 'link', mode: 0o120777 })).toThrow('non-file')
  })
})

describe('headless shell install', () => {
  test('downloads, verifies and installs; the next call reuses the verified install', async () => {
    const dir = dataDir()
    const { fetch, requests } = servingFetch(shellZip)
    const phases: string[] = []
    const path = await ensureHeadlessShell({
      dataDir: dir,
      platform: 'linux',
      arch: 'x64',
      pin: testPin(shellZip),
      fetch,
      onProgress: (progress) => phases.push(progress.phase),
    })
    expect(path).toBe(
      join(
        headlessShellRoot(dir),
        '1.2.3.4',
        'linux64',
        'chrome-headless-shell-linux64',
        'chrome-headless-shell'
      )
    )
    expect(statSync(path).mode & 0o777).toBe(0o700)
    expect(phases).toEqual(['downloading', 'verifying', 'unpacking'])
    // No part file or staging folder is left behind.
    expect(readdirSync(headlessShellRoot(dir)).toSorted()).toEqual(['1.2.3.4'])
    const again = await ensureHeadlessShell({
      dataDir: dir,
      platform: 'linux',
      arch: 'x64',
      pin: testPin(shellZip),
      fetch,
    })
    expect(again).toBe(path)
    expect(requests).toHaveLength(1)
  })

  test('versions this Adea does not run are removed', async () => {
    const dir = dataDir()
    const { fetch } = servingFetch(shellZip)
    const old = join(headlessShellRoot(dir), '1.0.0.0', 'linux64')
    mkdirSync(old, { recursive: true })
    const options = {
      dataDir: dir,
      platform: 'linux' as const,
      arch: 'x64',
      pin: testPin(shellZip),
      fetch,
    }
    await ensureHeadlessShell(options)
    expect(readdirSync(headlessShellRoot(dir))).toEqual(['1.2.3.4'])
    mkdirSync(old, { recursive: true })
    await ensureHeadlessShell(options)
    expect(readdirSync(headlessShellRoot(dir))).toEqual(['1.2.3.4'])
  })

  test('a dropped download resumes from where it stopped', async () => {
    const dir = dataDir()
    const half = Math.floor(shellZip.byteLength / 2)
    const { fetch, requests } = servingFetch(shellZip, { cutAt: half })
    const options = {
      dataDir: dir,
      platform: 'linux' as const,
      arch: 'x64',
      pin: testPin(shellZip),
      fetch,
    }
    await expect(ensureHeadlessShell(options)).rejects.toThrow('connection reset')
    const part = join(headlessShellRoot(dir), '1.2.3.4-linux64.zip.part')
    expect(statSync(part).size).toBe(half)
    const path = await ensureHeadlessShell(options)
    expect(existsSync(path)).toBe(true)
    expect(requests).toEqual([{}, { range: `bytes=${half}-` }])
    expect(existsSync(part)).toBe(false)
  })

  test('an archive that does not match the pinned digest is deleted, never unpacked', async () => {
    const dir = dataDir()
    const { fetch } = servingFetch(shellZip)
    await expect(
      ensureHeadlessShell({
        dataDir: dir,
        platform: 'linux',
        arch: 'x64',
        pin: testPin(shellZip, '0'.repeat(64)),
        fetch,
      })
    ).rejects.toThrow('does not match its pinned digest')
    expect(readdirSync(headlessShellRoot(dir))).toEqual([])
  })

  test('a redirect off the pinned host is refused', async () => {
    const dir = dataDir()
    const { fetch } = servingFetch(shellZip, { url: 'https://elsewhere.test/x.zip' })
    await expect(
      ensureHeadlessShell({
        dataDir: dir,
        platform: 'linux',
        arch: 'x64',
        pin: testPin(shellZip),
        fetch,
      })
    ).rejects.toThrow('redirected away')
  })

  test('an install whose executable changed no longer verifies', async () => {
    const dir = dataDir()
    const { fetch } = servingFetch(shellZip)
    const pin = testPin(shellZip)
    const path = await ensureHeadlessShell({
      dataDir: dir,
      platform: 'linux',
      arch: 'x64',
      pin,
      fetch,
    })
    expect(verifiedHeadlessShell(dir, 'linux64', pin)).toBe(path)
    writeFileSync(path, 'tampered')
    expect(verifiedHeadlessShell(dir, 'linux64', pin)).toBeUndefined()
    // A pin moved on (a new version) does not accept the old install.
    expect(verifiedHeadlessShell(dir, 'linux64', { ...pin, version: '9.9.9.9' })).toBeUndefined()
  })

  test('a platform CfT does not serve is refused up front', async () => {
    await expect(
      ensureHeadlessShell({ dataDir: dataDir(), platform: 'freebsd', arch: 'x64' })
    ).rejects.toThrow('no headless shell for this platform')
  })
})
