// PATH, read and written the same way on every platform.
//
// Windows names the variable `Path`, and its environment is case-insensitive. `process.env` in the
// main thread hides that, but a plain copy of it does not: a Worker's `process.env`, `{ ...env }`,
// or an environment object handed over by a launcher keeps the key exactly as Windows spelled it,
// so `env.PATH` reads undefined there. Code that then fell back to `/usr/bin:/bin` handed git a
// POSIX PATH on Windows and every spawn failed with "Executable not found in $PATH". Windows also
// separates entries with `;`, not `:`, and finds `git` as `git.exe` (PATHEXT), not `git`.
//
// Every read of PATH in the shell goes through `envPath`, every split and join through
// `splitPathList` / `joinPathList`, and a child environment on Windows keeps one PATH key.
import { win32 } from 'node:path'

export type EnvironmentLike = Readonly<Record<string, string | undefined>>

/** The PATH a POSIX child gets when the shell has none (launchd's default). */
const POSIX_DEFAULT_PATH = '/usr/bin:/bin:/usr/sbin:/sbin'

/** Windows' executable extensions when PATHEXT is unset. */
const WINDOWS_DEFAULT_PATHEXT = ['.COM', '.EXE', '.BAT', '.CMD']

/** `env[name]`, matching the name case-insensitively on Windows. */
export function envValue(
  env: EnvironmentLike,
  name: string,
  platform: NodeJS.Platform = process.platform
): string | undefined {
  const exact = env[name]
  if (exact !== undefined || platform !== 'win32') return exact
  const lower = name.toLowerCase()
  for (const [key, value] of Object.entries(env))
    if (value !== undefined && key.toLowerCase() === lower) return value
  return undefined
}

/** The PATH in `env` (`Path` on Windows), or undefined when there is none. */
export function envPath(
  env: EnvironmentLike = process.env,
  platform: NodeJS.Platform = process.platform
): string | undefined {
  return envValue(env, 'PATH', platform)
}

/** The PATH list separator for `platform`. */
function pathListDelimiter(platform: NodeJS.Platform = process.platform): ';' | ':' {
  return platform === 'win32' ? ';' : ':'
}

/** The non-empty entries of a PATH list. */
export function splitPathList(
  value: string | undefined,
  platform: NodeJS.Platform = process.platform
): string[] {
  if (!value) return []
  return value
    .split(pathListDelimiter(platform))
    .map((part) => (platform === 'win32' ? part.trim().replace(/^"(.*)"$/, '$1') : part))
    .filter((part) => part.length > 0)
}

/** The non-empty entries joined as one PATH list. */
export function joinPathList(
  parts: readonly (string | undefined)[],
  platform: NodeJS.Platform = process.platform
): string {
  return parts
    .filter((part): part is string => typeof part === 'string' && part.length > 0)
    .join(pathListDelimiter(platform))
}

/**
 * The PATH a child should get: the shell's own, else the platform default. Windows never gets the
 * POSIX default; it gets the system folders under SystemRoot.
 */
export function childEnvPath(
  env: EnvironmentLike = process.env,
  platform: NodeJS.Platform = process.platform,
  posixFallback: string = POSIX_DEFAULT_PATH
): string {
  const inherited = envPath(env, platform)
  if (inherited !== undefined) return inherited
  if (platform !== 'win32') return posixFallback
  const systemRoot = envValue(env, 'SystemRoot', platform) ?? 'C:\\Windows'
  return joinPathList(
    [win32.join(systemRoot, 'System32'), systemRoot, win32.join(systemRoot, 'System32', 'Wbem')],
    platform
  )
}

/**
 * A copy of `env` with PATH set to `value` under exactly one key. On Windows any other spelling
 * (`Path`, `path`) is dropped and the first existing spelling is kept, so the child never sees two.
 */
export function withPath(
  env: EnvironmentLike,
  value: string,
  platform: NodeJS.Platform = process.platform
): Record<string, string> {
  const result: Record<string, string> = {}
  let key = 'PATH'
  let found = false
  for (const [name, entry] of Object.entries(env)) {
    const isPath = platform === 'win32' ? name.toUpperCase() === 'PATH' : name === 'PATH'
    if (isPath) {
      if (!found) key = name
      found = true
      continue
    }
    if (entry !== undefined) result[name] = entry
  }
  result[key] = value
  return result
}

/** The user's home folder: HOME, else USERPROFILE on Windows. */
export function envHome(
  env: EnvironmentLike = process.env,
  platform: NodeJS.Platform = process.platform
): string | undefined {
  const home = envValue(env, 'HOME', platform)
  if (home || platform !== 'win32') return home
  return envValue(env, 'USERPROFILE', platform)
}

/** Windows variables a child needs to start and find its own files (sockets, TLS, temp, profile). */
const WINDOWS_CHILD_KEYS = [
  'SystemRoot',
  'SystemDrive',
  'windir',
  'ComSpec',
  'PATHEXT',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'APPDATA',
  'LOCALAPPDATA',
  'ProgramData',
  'ProgramFiles',
  'ProgramFiles(x86)',
  'ProgramW6432',
  'TEMP',
  'TMP',
] as const

/** The Windows system variables from `env` (an empty object elsewhere), each under its usual name. */
export function windowsSystemEnv(
  env: EnvironmentLike = process.env,
  platform: NodeJS.Platform = process.platform
): Record<string, string> {
  const result: Record<string, string> = {}
  if (platform !== 'win32') return result
  for (const name of WINDOWS_CHILD_KEYS) {
    const value = envValue(env, name, platform)
    if (value) result[name] = value
  }
  return result
}

/**
 * The files `name` may be in `directory`: `directory/name` on POSIX; on Windows the name as given
 * when it has an extension, else the name with each PATHEXT extension.
 */
export function executableCandidates(
  directory: string,
  name: string,
  env: EnvironmentLike = process.env,
  platform: NodeJS.Platform = process.platform
): string[] {
  if (platform !== 'win32') return [`${directory}/${name}`]
  const extensions = splitPathList(envValue(env, 'PATHEXT', platform), platform)
  const list = extensions.length > 0 ? extensions : WINDOWS_DEFAULT_PATHEXT
  if (list.some((extension) => name.toLowerCase().endsWith(extension.toLowerCase())))
    return [win32.join(directory, name)]
  return list.map((extension) => win32.join(directory, `${name}${extension.toLowerCase()}`))
}
