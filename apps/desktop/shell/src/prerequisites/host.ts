// What a prerequisite check needs to know about the machine it runs on: OS, CPU, OS version, the
// Linux distribution, and where its tools live. Read on this machine only, so a controller asking
// through the peer route always gets the answering machine's facts, never its own.
import { hostFile } from '../flatpak-host'
import { envPath } from '../env-path'
import { accessSync, constants, existsSync, readFileSync, statSync } from 'node:fs'
import { arch as osArch, homedir, release as osRelease } from 'node:os'
import { delimiter, join } from 'node:path'

import type { PrerequisiteHostPlatform } from '../../../../../packages/types/src/dev-runtime-prerequisites'

export type LinuxRelease = Readonly<{ id: string; idLike: readonly string[]; versionId?: string }>

export type HostFacts = Readonly<{
  platform: NodeJS.Platform
  arch: string
  /** macOS major version (14 = Sonoma), from the Darwin kernel release. */
  macosMajor?: number
  /** Windows build number (22000 and later is Windows 11). */
  windowsBuild?: number
  linux?: LinuxRelease
  env: Readonly<Record<string, string | undefined>>
  home: string
}>

/** `/etc/os-release` fields, or undefined when it cannot be read. */
export function parseOsRelease(text: string): LinuxRelease | undefined {
  const fields = new Map<string, string>()
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/^([A-Z_]+)=(.*)$/)
    if (match) fields.set(match[1]!, match[2]!.replace(/^["']|["']$/g, ''))
  }
  const id = fields.get('ID')
  if (!id) return undefined
  const versionId = fields.get('VERSION_ID')
  return {
    id: id.toLowerCase(),
    idLike: (fields.get('ID_LIKE') ?? '').toLowerCase().split(/\s+/).filter(Boolean),
    ...(versionId ? { versionId } : {}),
  }
}

/** Darwin 20 to 24 are macOS 11 to 15. Apple then named macOS by year: Darwin 25 is macOS 26. */
export function macosMajorFromKernel(release: string): number | undefined {
  const major = Number.parseInt(release.split('.')[0] ?? '', 10)
  if (!Number.isFinite(major) || major < 20) return undefined
  return major >= 25 ? major + 1 : major - 9
}

/** `10.0.22631` → 22631. */
export function windowsBuildFromRelease(release: string): number | undefined {
  const build = Number.parseInt(release.split('.')[2] ?? '', 10)
  return Number.isFinite(build) ? build : undefined
}

export function readHostFacts(): HostFacts {
  const platform = process.platform
  const release = osRelease()
  let linux: LinuxRelease | undefined
  if (platform === 'linux') {
    try {
      linux = parseOsRelease(readFileSync(hostFile('/etc/os-release'), 'utf8'))
    } catch {
      linux = undefined
    }
  }
  const macosMajor = platform === 'darwin' ? macosMajorFromKernel(release) : undefined
  const windowsBuild = platform === 'win32' ? windowsBuildFromRelease(release) : undefined
  return {
    platform,
    arch: osArch(),
    ...(macosMajor !== undefined ? { macosMajor } : {}),
    ...(windowsBuild !== undefined ? { windowsBuild } : {}),
    ...(linux ? { linux } : {}),
    env: process.env,
    home: homedir(),
  }
}

export function reportPlatform(platform: NodeJS.Platform): PrerequisiteHostPlatform {
  return platform === 'darwin' || platform === 'linux' || platform === 'win32' ? platform : 'other'
}

export function osVersionLabel(facts: HostFacts): string | undefined {
  if (facts.macosMajor !== undefined) return `macOS ${facts.macosMajor}`
  if (facts.windowsBuild !== undefined) return `Windows build ${facts.windowsBuild}`
  if (facts.linux) return [facts.linux.id, facts.linux.versionId].filter(Boolean).join(' ')
  return undefined
}

/** Where a GUI launch finds tools it did not inherit on PATH. */
const POSIX_TOOL_DIRS = ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin']

/** The PATH a probe or installer runs with: the inherited one, then the usual tool folders. */
function toolPath(facts: HostFacts): string {
  const inherited = envPath(facts.env, facts.platform) ?? ''
  if (facts.platform === 'win32') return inherited
  return [...new Set([...inherited.split(delimiter).filter(Boolean), ...POSIX_TOOL_DIRS])].join(
    delimiter
  )
}

/** The child environment for a probe or installer: PATH, HOME and the locale only. */
export function toolEnv(
  facts: HostFacts,
  extra: Readonly<Record<string, string>> = {}
): Record<string, string> {
  const env: Record<string, string> = { PATH: toolPath(facts), HOME: facts.home, LANG: 'C' }
  if (facts.platform === 'win32')
    for (const name of [
      'SystemRoot',
      'USERPROFILE',
      'LOCALAPPDATA',
      'APPDATA',
      'ProgramFiles',
      'TEMP',
      'TMP',
    ] as const) {
      const value = facts.env[name]
      if (value) env[name] = value
    }
  return { ...env, ...extra }
}

export type FileProbe = Readonly<{
  exists: (path: string) => boolean
  /**
   * Whether the path is a file this process may run. A shell skips a `git` that lost its execute
   * bit (a broken Homebrew keg) and runs the next one on PATH; a probe has to do the same, or it
   * picks the broken one and every spawn fails with EACCES. Absent: `exists` decides.
   */
  executable?: (path: string) => boolean
  /** Whether this process may read and write the path (KVM's device node). */
  readWrite: (path: string) => boolean
}>

/** A regular file this process may execute (on Windows, any regular file: no execute bit). */
function isExecutableFile(path: string, platform: NodeJS.Platform = process.platform) {
  try {
    const file = hostFile(path)
    if (!statSync(file, { throwIfNoEntry: false })?.isFile()) return false
    if (platform !== 'win32') accessSync(file, constants.X_OK)
    return true
  } catch {
    return false
  }
}

export const fileProbe: FileProbe = {
  exists: (path) => existsSync(hostFile(path)),
  executable: (path) => isExecutableFile(path),
  readWrite: (path) => {
    try {
      accessSync(path, constants.R_OK | constants.W_OK)
      return true
    } catch {
      return false
    }
  },
}

/** The first `names` entry found on the tool PATH or in `extraDirs`, as an absolute path. */
export function findExecutable(
  facts: HostFacts,
  names: readonly string[],
  files: FileProbe,
  extraDirs: readonly string[] = [],
  skipDirs: readonly string[] = []
): string | undefined {
  const dirs = [...toolPath(facts).split(delimiter).filter(Boolean), ...extraDirs].filter(
    (dir) => !skipDirs.includes(dir)
  )
  const executables =
    facts.platform === 'win32' ? names.flatMap((name) => [`${name}.exe`, `${name}.cmd`]) : names
  for (const dir of dirs)
    for (const name of executables) {
      const candidate = join(dir, name)
      if ((files.executable ?? files.exists)(candidate)) return candidate
    }
  return undefined
}
