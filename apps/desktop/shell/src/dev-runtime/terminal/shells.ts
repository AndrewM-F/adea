// The shells this computer can start in an Adea terminal, and which one is the
// account's login shell.
//
// The login shell comes from the account record (getpwuid, which Node exposes
// as os.userInfo().shell), then from $SHELL. The other choices come from
// /etc/shells and the usual package-manager locations. Nothing here reads or
// writes a shell's startup files: detection only looks at paths.
import { createHash } from 'node:crypto'
import { accessSync, constants, readFileSync, realpathSync, statSync } from 'node:fs'
import { userInfo } from 'node:os'

export type ShellKind = 'zsh' | 'bash' | 'fish' | 'nu' | 'pwsh' | 'other'

export type DetectedShell = Readonly<{
  id: string
  path: string
  kind: ShellKind
  label: string
  /** The account's login shell. At most one detected shell carries it. */
  login: boolean
}>

export type ShellDetectionDeps = Readonly<{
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

export function shellKindOf(path: string): ShellKind {
  const name = (path.split('/').pop() ?? '').toLowerCase()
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
  // Two shells with the same name (system bash and Homebrew bash) say where each lives.
  const counts = new Map<string, number>()
  for (const shell of shells) counts.set(shell.label, (counts.get(shell.label) ?? 0) + 1)
  return shells.map((shell) =>
    (counts.get(shell.label) ?? 0) > 1
      ? {
          ...shell,
          label: `${shell.label} (${shell.path.slice(0, shell.path.lastIndexOf('/')) || '/'})`,
        }
      : shell
  )
}

export function nodeShellDetectionDeps(
  env: Readonly<Record<string, string | undefined>> = process.env
): ShellDetectionDeps {
  return {
    accountShell: () => {
      try {
        return userInfo().shell ?? undefined
      } catch {
        return undefined
      }
    },
    env,
    readEtcShells: () => {
      try {
        return readFileSync('/etc/shells', 'utf8')
      } catch {
        return undefined
      }
    },
    isExecutable: (path) => {
      try {
        if (!statSync(path).isFile()) return false
        accessSync(path, constants.X_OK)
        return true
      } catch {
        return false
      }
    },
    realpath: (path) => realpathSync(path),
  }
}
