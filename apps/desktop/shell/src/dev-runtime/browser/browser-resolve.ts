// Which Chromium a browser lane runs. In order: an explicit `ADEA_BROWSER_PATH`, an installed Google
// Chrome, Chromium or Chrome for Testing in the platform's standard places, Microsoft Edge on
// Windows (Chromium, and on every Windows install), and otherwise the pinned Chrome for Testing
// headless shell, downloaded on first use into the app's data folder (headless-shell.ts).
//
// A snap Chromium on Linux is never used: its confinement keeps it out of the lane's profile
// folder, so a machine whose only Chromium is a snap gets the download instead.
//
// Linux launchers in /usr/bin are often shell scripts (Arch's chromium, Google's google-chrome)
// that add the person's own flags (`~/.config/chromium-flags.conf`, `CHROMIUM_FLAGS`): their
// extensions, password store and ozone choice would leak into every lane. The real binaries are
// listed first, and a script candidate is resolved to the binary it execs, or passed over.
import { forHost, hostFile } from '../../flatpak-host'
import { closeSync, existsSync, openSync, readSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, posix, win32 } from 'node:path'

type BrowserProduct = 'chrome' | 'chromium' | 'chrome-for-testing' | 'edge' | 'override'

export type BrowserCandidate = Readonly<{ path: string; product: BrowserProduct }>

export type BrowserResolution =
  | Readonly<{ kind: 'installed'; path: string; product: BrowserProduct }>
  | Readonly<{ kind: 'download'; reason: string }>

export type BrowserResolveDeps = Readonly<{
  platform: NodeJS.Platform
  env: Readonly<Record<string, string | undefined>>
  home: string
  /** True when `path` is an existing file. */
  exists: (path: string) => boolean
  /** The path with symlinks resolved, or the path itself when it cannot be resolved. */
  realpath: (path: string) => string
  /** The first bytes of a file as text (a wrapper script names what it runs), or undefined. */
  readHead: (path: string) => string | undefined
}>

function macApp(root: string, app: string, binary: string): string {
  return join(root, `${app}.app`, 'Contents', 'MacOS', binary)
}

/** Installed Chromium browsers by platform, most preferred first. Edge is listed separately. */
export function installedBrowserCandidates(
  platform: NodeJS.Platform,
  env: BrowserResolveDeps['env'],
  home: string
): BrowserCandidate[] {
  if (platform === 'darwin') {
    const roots = ['/Applications', join(home, 'Applications')]
    const apps: [string, string, BrowserProduct][] = [
      ['Google Chrome', 'Google Chrome', 'chrome'],
      ['Chromium', 'Chromium', 'chromium'],
      ['Google Chrome for Testing', 'Google Chrome for Testing', 'chrome-for-testing'],
      ['Google Chrome Beta', 'Google Chrome Beta', 'chrome'],
      ['Google Chrome Dev', 'Google Chrome Dev', 'chrome'],
      ['Google Chrome Canary', 'Google Chrome Canary', 'chrome'],
    ]
    return apps.flatMap(([app, binary, product]) =>
      roots.map((root) => ({ path: macApp(root, app, binary), product }))
    )
  }
  if (platform === 'win32') {
    const programFiles = env.ProgramFiles ?? env.PROGRAMFILES ?? 'C:\\Program Files'
    const programFilesX86 =
      env['ProgramFiles(x86)'] ?? env['PROGRAMFILES(X86)'] ?? 'C:\\Program Files (x86)'
    const localAppData = env.LOCALAPPDATA ?? win32.join(home, 'AppData', 'Local')
    const chrome = win32.join('Google', 'Chrome', 'Application', 'chrome.exe')
    return [
      { path: win32.join(programFiles, chrome), product: 'chrome' },
      { path: win32.join(programFilesX86, chrome), product: 'chrome' },
      { path: win32.join(localAppData, chrome), product: 'chrome' },
      {
        path: win32.join(localAppData, 'Chromium', 'Application', 'chrome.exe'),
        product: 'chromium',
      },
    ]
  }
  // The binaries themselves first, then the launchers that wrap them.
  return [
    { path: '/opt/google/chrome/chrome', product: 'chrome' },
    { path: '/usr/bin/google-chrome-stable', product: 'chrome' },
    { path: '/usr/bin/google-chrome', product: 'chrome' },
    { path: '/usr/lib/chromium/chromium', product: 'chromium' },
    { path: '/usr/lib64/chromium-browser/chromium-browser', product: 'chromium' },
    { path: '/usr/lib/chromium-browser/chromium-browser', product: 'chromium' },
    { path: '/usr/bin/chromium', product: 'chromium' },
    { path: '/usr/bin/chromium-browser', product: 'chromium' },
    { path: '/snap/bin/chromium', product: 'chromium' },
  ]
}

/** Whether a file starts with a shebang: a launcher script, not the browser. */
function isScript(path: string, deps: Pick<BrowserResolveDeps, 'readHead'>): boolean {
  return deps.readHead(path)?.startsWith('#!') === true
}

/** Binary names a Chromium launcher execs. */
const WRAPPED_BINARY =
  /(?:^|[\s"'=])((?:\/(?:[^\s"'$;|&()]*\/)?|\$\{?HERE\}?\/)(?:chrome|chromium|chromium-browser))(?=["'\s;]|$)/gm

/**
 * The browser binary a launcher script runs: an absolute path, or one relative to the script's
 * own directory (`$HERE/chrome`, as Google's wrapper writes it), that exists and is not itself a
 * script. Undefined when the script names none.
 */
export function wrappedBrowserBinary(
  path: string,
  deps: Pick<BrowserResolveDeps, 'exists' | 'realpath' | 'readHead'>
): string | undefined {
  const text = deps.readHead(path)
  if (!text?.startsWith('#!')) return undefined
  const here = posix.dirname(deps.realpath(path))
  for (const match of text.matchAll(WRAPPED_BINARY)) {
    const named = match[1]!
    const candidate = named.startsWith('/')
      ? named
      : posix.join(here, named.replace(/^\$\{?HERE\}?\//, ''))
    if (!posix.isAbsolute(candidate) || candidate === path) continue
    if (deps.exists(candidate) && !isScript(candidate, deps)) return candidate
  }
  return undefined
}

/** Microsoft Edge on Windows: Chromium, and present on every Windows 10 and 11 install. */
function edgeCandidates(env: BrowserResolveDeps['env']): BrowserCandidate[] {
  const programFiles = env.ProgramFiles ?? env.PROGRAMFILES ?? 'C:\\Program Files'
  const programFilesX86 =
    env['ProgramFiles(x86)'] ?? env['PROGRAMFILES(X86)'] ?? 'C:\\Program Files (x86)'
  const edge = win32.join('Microsoft', 'Edge', 'Application', 'msedge.exe')
  return [
    { path: win32.join(programFilesX86, edge), product: 'edge' },
    { path: win32.join(programFiles, edge), product: 'edge' },
  ]
}

/** Whether a Linux candidate is (or only wraps) a snap, which cannot read the lane's profile. */
export function isSnapBrowser(
  path: string,
  deps: Pick<BrowserResolveDeps, 'realpath' | 'readHead'>
) {
  if (path.startsWith('/snap/')) return true
  if (deps.realpath(path).startsWith('/snap/')) return true
  // Ubuntu's /usr/bin/chromium-browser is a shell script that execs /snap/bin/chromium.
  const head = deps.readHead(path)
  return head !== undefined && head.startsWith('#!') && head.includes('/snap/')
}

export function resolveLaneBrowser(deps: BrowserResolveDeps): BrowserResolution {
  const override = deps.env.ADEA_BROWSER_PATH
  if (override) {
    if (deps.exists(override)) return { kind: 'installed', path: override, product: 'override' }
    return { kind: 'download', reason: 'ADEA_BROWSER_PATH does not name a file' }
  }
  let skippedSnap = false
  let skippedWrapper = false
  const usable = (candidate: BrowserCandidate) => {
    if (!deps.exists(candidate.path)) return false
    if (deps.platform === 'linux' && isSnapBrowser(candidate.path, deps)) {
      skippedSnap = true
      return false
    }
    return true
  }
  // On Linux a launcher script is replaced by the binary it runs, so its flags never apply.
  const unwrapped = (candidate: BrowserCandidate): BrowserCandidate | undefined => {
    if (!usable(candidate)) return undefined
    if (deps.platform !== 'linux' || !isScript(candidate.path, deps)) return candidate
    const binary = wrappedBrowserBinary(candidate.path, deps)
    if (!binary) {
      skippedWrapper = true
      return undefined
    }
    const resolved = { path: binary, product: candidate.product }
    return usable(resolved) ? resolved : undefined
  }
  for (const candidate of installedBrowserCandidates(deps.platform, deps.env, deps.home)) {
    const installed = unwrapped(candidate)
    if (installed) return { kind: 'installed', ...installed }
  }
  if (deps.platform === 'win32') {
    const edge = edgeCandidates(deps.env).find(usable)
    if (edge) return { kind: 'installed', ...edge }
  }
  return {
    kind: 'download',
    reason: skippedSnap
      ? 'the only Chromium installed is a snap, which cannot open the lane profile'
      : skippedWrapper
        ? 'the installed Chromium is a launcher script whose browser binary was not found'
        : 'no Chrome, Chromium or Edge is installed',
  }
}

function readHead(path: string): string | undefined {
  let fd: number | undefined
  try {
    fd = openSync(hostFile(path), 'r')
    // Enough for a launcher script to name the binary it runs.
    const buffer = Buffer.alloc(16 * 1024)
    const read = readSync(fd, buffer, 0, buffer.byteLength, 0)
    return buffer.subarray(0, read).toString('latin1')
  } catch {
    return undefined
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

/** The resolver's host dependencies. */
export function hostBrowserResolveDeps(): BrowserResolveDeps {
  return {
    platform: process.platform,
    env: process.env,
    home: homedir(),
    exists: (path) => existsSync(hostFile(path)),
    realpath: (path) => {
      try {
        return forHost(realpathSync(hostFile(path)))
      } catch {
        return path
      }
    },
    readHead,
  }
}
