// Finds the user's own GitButler CLI. Adea never bundles `but` (FSL licence); it uses whatever the
// user already has, or what Adea installed after the user consented: GitButler's official installer
// on macOS, its Flathub app on Linux. install.ts records that path, which is how the `adea` channel
// is told apart from the others.
import { hostFile } from '../flatpak-host'
import { envPath } from '../env-path'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, dirname, isAbsolute, join, sep } from 'node:path'

import compat from './compat.json'
import { compareVersions, createButCli, type ButRun } from './cli'

export type GitButlerChannel = 'adea' | 'app' | 'brew' | 'system'

export type GitButlerDetection =
  | Readonly<{
      state: 'installed'
      path: string
      realPath: string
      version: string
      channel: GitButlerChannel
      /** At least compat.json's minimum. Older installs show "Update GitButler". */
      supported: boolean
    }>
  | Readonly<{ state: 'missing' }>
  /** Windows: GitButler's CLI flow is not supported there, so worktrees stay on. */
  | Readonly<{ state: 'unavailable'; reason: 'unsupported_platform' }>

const GITBUTLER_APP_BINARY = '/Applications/GitButler.app/Contents/MacOS/gitbutler-tauri'
const BREW_PREFIXES = ['/opt/homebrew', '/usr/local', '/home/linuxbrew/.linuxbrew'] as const

export type DetectInput = Readonly<{
  platform?: NodeJS.Platform
  env?: Readonly<Record<string, string | undefined>>
  home?: string
  /** `<data>/tools/gitbutler/adea-install.json`, written by install.ts. */
  installRecordPath?: string
  exists?: (path: string) => boolean
  realpath?: (path: string) => string
  run?: ButRun
}>

/** Candidate paths in priority order: PATH first, then the well-known locations. */
export function gitButlerCandidates(input: DetectInput = {}): string[] {
  const env = input.env ?? process.env
  const home = input.home ?? homedir()
  const fromPath = (envPath(env) ?? '')
    .split(delimiter)
    .filter((dir) => isAbsolute(dir))
    .map((dir) => join(dir, 'but'))
  const known = [
    join(home, '.local', 'bin', 'but'),
    ...BREW_PREFIXES.map((prefix) => join(prefix, 'bin', 'but')),
    GITBUTLER_APP_BINARY,
    '/usr/bin/but',
    // Linux: the launcher install.ts writes for GitButler's Flathub app, beside the install record.
    ...(input.installRecordPath ? [join(dirname(input.installRecordPath), 'bin', 'but')] : []),
  ]
  return [...new Set([...fromPath, ...known])]
}

function readInstallRecordPath(recordPath: string | undefined): string | undefined {
  if (!recordPath) return undefined
  try {
    const record = JSON.parse(readFileSync(recordPath, 'utf8')) as { path?: unknown }
    return typeof record.path === 'string' ? record.path : undefined
  } catch {
    return undefined
  }
}

export function classifyChannel(
  path: string,
  realPath: string,
  adeaInstalled: string | undefined
): GitButlerChannel {
  if (adeaInstalled && (path === adeaInstalled || realPath === adeaInstalled)) return 'adea'
  if (
    realPath.startsWith(`/Applications/GitButler.app${sep}`) ||
    realPath.includes(`${sep}GitButler.app${sep}`)
  )
    return 'app'
  if (
    BREW_PREFIXES.some(
      (p) => realPath.startsWith(`${p}/Cellar/`) || realPath.startsWith(`${p}/Caskroom/`)
    )
  )
    return 'brew'
  return 'system'
}

/**
 * The first supported `but` in candidate order; when none is supported, the first one found, so
 * Settings can say it needs an update. A supported install (say, the one the official installer just
 * put in ~/.local/bin) is never hidden by an older `but` earlier on PATH.
 */
export async function detectGitButler(input: DetectInput = {}): Promise<GitButlerDetection> {
  const platform = input.platform ?? process.platform
  if (platform === 'win32') return { state: 'unavailable', reason: 'unsupported_platform' }
  const exists = input.exists ?? ((p: string) => existsSync(hostFile(p)))
  const realpath = input.realpath ?? ((p: string) => realpathSync(hostFile(p)))
  const adeaInstalled = readInstallRecordPath(input.installRecordPath)
  let outdated: GitButlerDetection | undefined
  for (const candidate of gitButlerCandidates(input)) {
    if (!exists(candidate)) continue
    let real: string
    try {
      real = realpath(candidate)
    } catch {
      continue
    }
    let version: string
    try {
      version = await createButCli({
        binary: candidate,
        run: input.run,
        timeoutMs: 10_000,
      }).version()
    } catch {
      continue // Not a GitButler `but` (or broken); keep looking.
    }
    const found = {
      state: 'installed',
      path: candidate,
      realPath: real,
      version,
      channel: classifyChannel(candidate, real, adeaInstalled),
      supported: compareVersions(version, compat.minimum) >= 0,
    } as const
    if (found.supported) return found
    outdated ??= found
  }
  return outdated ?? { state: 'missing' }
}
