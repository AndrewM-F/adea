// The shells this computer can start in an Adea terminal, and which one is the
// account's login shell.
//
// The login shell comes from the account record (getpwuid, which Node exposes
// as os.userInfo().shell), then from $SHELL. The other choices come from
// /etc/shells and the usual package-manager locations. Nothing here reads or
// writes a shell's startup files: detection only looks at paths.
//
// Windows has no account shell and no /etc/shells. There the shells are
// PowerShell 7 (pwsh.exe), Windows PowerShell (powershell.exe) and cmd.exe
// (%ComSpec%), found on PATH and in their standard install folders, in that
// order of preference; a shell named by $SHELL is honoured first.
import { forHost, fromHost, hostFile, inFlatpak } from '../../flatpak-host'
import { envValue } from '../../env-path'
import { createHash } from 'node:crypto'
import { accessSync, constants, lstatSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { userInfo } from 'node:os'
import { posix, win32 } from 'node:path'

export type ShellKind = 'zsh' | 'bash' | 'fish' | 'nu' | 'pwsh' | 'cmd' | 'other'

export type DetectedShell = Readonly<{
  id: string
  path: string
  kind: ShellKind
  label: string
  /** The account's login shell. At most one detected shell carries it. */
  login: boolean
}>

export type ShellDetectionDeps = Readonly<{
  /** The platform whose shells are looked for. Only 'win32' changes the rules; unset is POSIX. */
  platform?: NodeJS.Platform
  /** The account's shell from the user record; undefined when it cannot be read. */
  accountShell: () => string | undefined
  env: Readonly<Record<string, string | undefined>>
  readEtcShells: () => string | undefined
  isExecutable: (path: string) => boolean
  realpath: (path: string) => string
}>

/** Profile ids that existing saved preferences already point at. */
const LEGACY_IDS: Readonly<Record<string, string>> = {
  '/bin/zsh': '00000000-0000-4000-8000-00000000d001',
  '/bin/bash': '00000000-0000-4000-8000-00000000d002',
  '/usr/local/bin/fish': '00000000-0000-4000-8000-00000000d003',
}

/** Where package managers put shells that /etc/shells often leaves out. */
const KNOWN_SHELLS = [
  '/bin/zsh',
  '/bin/bash',
  '/opt/homebrew/bin/zsh',
  '/opt/homebrew/bin/bash',
  '/opt/homebrew/bin/fish',
  '/opt/homebrew/bin/nu',
  '/opt/homebrew/bin/pwsh',
  '/usr/local/bin/zsh',
  '/usr/local/bin/bash',
  '/usr/local/bin/fish',
  '/usr/local/bin/nu',
  '/usr/local/bin/pwsh',
  '/usr/bin/zsh',
  '/usr/bin/bash',
  '/usr/bin/fish',
  '/usr/bin/nu',
  '/usr/bin/pwsh',
] as const

/** Shells that only make sense as /bin/sh stand-ins; they stay out of the menu. */
const MINIMAL_SHELLS = new Set(['sh', 'dash', 'ash', 'rbash', 'csh', 'tcsh', 'ksh'])

/** A program path's file name, lowercased; Windows paths may use either separator. */
function baseName(path: string): string {
  return (path.split(/[\\/]/).pop() ?? '').toLowerCase()
}

export function shellKindOf(path: string): ShellKind {
  const name = baseName(path)
  if (name === 'cmd' || name === 'cmd.exe') return 'cmd'
  if (name.startsWith('zsh')) return 'zsh'
  if (name.startsWith('bash')) return 'bash'
  if (name.startsWith('fish')) return 'fish'
  if (name === 'nu' || name.startsWith('nushell')) return 'nu'
  if (name.startsWith('pwsh') || name.startsWith('powershell')) return 'pwsh'
  return 'other'
}

/** A stable profile id for a shell path: the same path always gets the same id. */
export function profileIdForShell(path: string): string {
  const legacy = LEGACY_IDS[path]
  if (legacy) return legacy
  const hex = createHash('sha256').update(`adea.shell:${path}`).digest('hex')
  // Shaped as an RFC 9562 version 8 UUID so every id parses as a UUID.
  const variant = ((Number.parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16)
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

function absolute(path: string | undefined): string | undefined {
  const trimmed = path?.trim()
  return trimmed && trimmed.startsWith('/') && !/[\0\n]/.test(trimmed) ? trimmed : undefined
}

/** The account's login shell, when it is an executable absolute path. */
export function loginShellPath(deps: ShellDetectionDeps): string | undefined {
  if (deps.platform === 'win32') return windowsLoginShell(deps)
  for (const candidate of [deps.accountShell(), deps.env.SHELL]) {
    const path = absolute(candidate)
    if (path && deps.isExecutable(path)) return path
  }
  return undefined
}

function etcShells(deps: ShellDetectionDeps): string[] {
  const text = deps.readEtcShells()
  if (!text) return []
  return text
    .split('\n')
    .map((line) => line.replace(/#.*/, '').trim())
    .filter((line) => line.startsWith('/'))
}

/**
 * Every usable shell: the login shell first, then the others in a stable
 * order. Two paths that resolve to the same file appear once, under the path
 * the login record names when it is one of them.
 */
export function detectShells(deps: ShellDetectionDeps = nodeShellDetectionDeps()): DetectedShell[] {
  if (deps.platform === 'win32') return detectWindowsShells(deps)
  const login = loginShellPath(deps)
  const ordered = [...(login ? [login] : []), ...etcShells(deps), ...KNOWN_SHELLS]
  const seenPaths = new Set<string>()
  const seenTargets = new Set<string>()
  const shells: DetectedShell[] = []
  for (const path of ordered) {
    if (seenPaths.has(path)) continue
    seenPaths.add(path)
    const name = (path.split('/').pop() ?? '').toLowerCase()
    if (path !== login && MINIMAL_SHELLS.has(name)) continue
    if (!deps.isExecutable(path)) continue
    let target = path
    try {
      target = deps.realpath(path)
    } catch {
      continue
    }
    if (seenTargets.has(target)) continue
    seenTargets.add(target)
    shells.push({
      id: profileIdForShell(path),
      path,
      kind: shellKindOf(path),
      label: name,
      login: path === login,
    })
  }
  return labelByPlace(shells, posix)
}

/**
 * The argv that starts a detected shell as an interactive terminal shell. POSIX shells start as
 * login shells (-l); Windows shells have no login mode (powershell.exe would read -l as a command).
 */
export function shellArgv(
  shell: Readonly<{ path: string; kind: ShellKind }>,
  platform: NodeJS.Platform | undefined
): string[] {
  if (platform !== 'win32') return [shell.path, '-l']
  return shell.kind === 'pwsh' ? [shell.path, '-NoLogo'] : [shell.path]
}

// ── Windows ──────────────────────────────────────────────────────────────────

/** An environment variable by name, ignoring case as Windows does. */
function windowsEnv(
  env: Readonly<Record<string, string | undefined>>,
  name: string
): string | undefined {
  return envValue(env, name, 'win32')
}

/** A drive-letter or UNC absolute path (never one relative to the current drive). */
function windowsAbsolute(path: string | undefined): string | undefined {
  const trimmed = path?.trim().replace(/^"(.*)"$/, '$1')
  if (!trimmed || /[\0\n\r]/.test(trimmed)) return undefined
  return /^(?:[A-Za-z]:[\\/]|\\\\[^\\/])/.test(trimmed) ? win32.normalize(trimmed) : undefined
}

/** The absolute folders on PATH, in order. */
function windowsPathDirs(deps: ShellDetectionDeps): string[] {
  return (windowsEnv(deps.env, 'PATH') ?? '')
    .split(';')
    .flatMap((entry) => windowsAbsolute(entry) ?? [])
}

/** `name` (with .exe) in the first PATH folder that has it. */
function onWindowsPath(deps: ShellDetectionDeps, name: string): string | undefined {
  const file = /\.exe$/i.test(name) ? name : `${name}.exe`
  for (const dir of windowsPathDirs(deps)) {
    const candidate = win32.join(dir, file)
    if (deps.isExecutable(candidate)) return candidate
  }
  return undefined
}

/** Every place each Windows shell is looked for, most preferred first. */
function windowsCandidates(deps: ShellDetectionDeps): string[] {
  const env = (name: string) => windowsAbsolute(windowsEnv(deps.env, name))
  const systemRoot = env('SystemRoot') ?? env('windir') ?? 'C:\\Windows'
  const programFiles = [env('ProgramW6432'), env('ProgramFiles'), 'C:\\Program Files']
  const localAppData = env('LOCALAPPDATA')
  const candidates: Array<string | undefined> = [
    // PowerShell 7: PATH, the MSI install folders, then the Microsoft Store alias.
    ...windowsPathDirs(deps).map((dir) => win32.join(dir, 'pwsh.exe')),
    ...programFiles.flatMap((root) =>
      root
        ? [
            win32.join(root, 'PowerShell', '7', 'pwsh.exe'),
            win32.join(root, 'PowerShell', '7-preview', 'pwsh.exe'),
          ]
        : []
    ),
    localAppData ? win32.join(localAppData, 'Microsoft', 'WindowsApps', 'pwsh.exe') : undefined,
    // Windows PowerShell 5.1, part of every Windows install.
    ...windowsPathDirs(deps).map((dir) => win32.join(dir, 'powershell.exe')),
    win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    // cmd.exe: %ComSpec% names it.
    env('ComSpec'),
    win32.join(systemRoot, 'System32', 'cmd.exe'),
  ]
  return candidates.filter((candidate): candidate is string => candidate !== undefined)
}

/** A shell configured by name or path ($SHELL), when it can be found and run. */
function configuredWindowsShell(deps: ShellDetectionDeps): string | undefined {
  for (const configured of [deps.accountShell(), windowsEnv(deps.env, 'SHELL')]) {
    const value = configured?.trim()
    if (!value || /[\0\n\r]/.test(value)) continue
    const fullPath = windowsAbsolute(value)
    if (fullPath) {
      if (deps.isExecutable(fullPath)) return fullPath
      continue
    }
    // A bare program name (pwsh, cmd.exe) is looked up on PATH; a POSIX path (/usr/bin/bash from
    // an MSYS environment) means nothing to Windows and is skipped.
    if (/^[A-Za-z0-9_.-]+$/.test(value)) {
      const found = onWindowsPath(deps, value)
      if (found) return found
    }
  }
  return undefined
}

function windowsLoginShell(deps: ShellDetectionDeps): string | undefined {
  return (
    configuredWindowsShell(deps) ?? windowsCandidates(deps).find((path) => deps.isExecutable(path))
  )
}

function detectWindowsShells(deps: ShellDetectionDeps): DetectedShell[] {
  const login = windowsLoginShell(deps)
  const ordered = [...(login ? [login] : []), ...windowsCandidates(deps)]
  const seenPaths = new Set<string>()
  const seenTargets = new Set<string>()
  const shells: DetectedShell[] = []
  for (const path of ordered) {
    // Windows paths compare without case.
    const key = path.toLowerCase()
    if (seenPaths.has(key)) continue
    seenPaths.add(key)
    if (!deps.isExecutable(path)) continue
    let target = path
    try {
      target = deps.realpath(path)
    } catch {
      // A Store app alias cannot be resolved but still starts.
    }
    if (seenTargets.has(target.toLowerCase())) continue
    seenTargets.add(target.toLowerCase())
    shells.push({
      id: profileIdForShell(path),
      path,
      kind: shellKindOf(path),
      label: baseName(path).replace(/\.exe$/, ''),
      login: path === login,
    })
  }
  return labelByPlace(shells, win32)
}

/** Two shells with the same name (system bash and Homebrew bash) say where each lives. */
function labelByPlace(shells: DetectedShell[], paths: typeof posix): DetectedShell[] {
  const counts = new Map<string, number>()
  for (const shell of shells) counts.set(shell.label, (counts.get(shell.label) ?? 0) + 1)
  return shells.map((shell) =>
    (counts.get(shell.label) ?? 0) > 1
      ? { ...shell, label: `${shell.label} (${paths.dirname(shell.path)})` }
      : shell
  )
}

export function nodeShellDetectionDeps(
  env: Readonly<Record<string, string | undefined>> = process.env,
  platform: NodeJS.Platform = process.platform
): ShellDetectionDeps {
  return {
    platform,
    accountShell: () => {
      try {
        // A Flatpak's own user list says /bin/sh; SHELL there is the computer's answer.
        return inFlatpak() ? undefined : (userInfo().shell ?? undefined)
      } catch {
        return undefined
      }
    },
    env,
    readEtcShells: () => {
      if (platform === 'win32') return undefined
      try {
        return readFileSync(fromHost('/etc/shells'), 'utf8')
      } catch {
        return undefined
      }
    },
    isExecutable: (path) => {
      try {
        const file = hostFile(path)
        if (!statSync(file).isFile()) return false
        // Windows has no execute bit: X_OK only checks that the file exists.
        accessSync(file, constants.X_OK)
        return true
      } catch {
        if (platform !== 'win32') return false
        // A Microsoft Store app alias (WindowsApps\pwsh.exe) cannot be followed by stat, but runs.
        try {
          return !lstatSync(path).isDirectory()
        } catch {
          return false
        }
      }
    },
    realpath: (path) => forHost(realpathSync(hostFile(path))),
  }
}
