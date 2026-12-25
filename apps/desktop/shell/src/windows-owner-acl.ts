// Owner-only access on Windows. POSIX mode bits mean nothing there: a file's access list (its
// DACL) decides who may read it. A folder under the user profile (%LOCALAPPDATA%) inherits a list
// that names only the user, SYSTEM and Administrators, but one made anywhere else (C:\work\...)
// inherits the drive's grants, such as BUILTIN\Users read and Authenticated Users modify.
//
// So on Windows the CLI sets an explicit owner-only list on a folder it creates for secrets or
// Pi host data (inheritance off; full control for this user, SYSTEM and Administrators, passed to
// everything inside), and checks the list of a folder or file it opens, refusing any grant to
// another principal rather than reading it or repairing it.
//
// The list is read with `icacls /save`, which writes it as SDDL: SIDs and SDDL aliases, the same in
// every display language, so nothing here depends on localized account names.
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, win32 } from 'node:path'

const WINDOWS_SYSTEM_SID = 'S-1-5-18'
const WINDOWS_ADMINISTRATORS_SID = 'S-1-5-32-544'

/** The SDDL aliases a DACL can name a principal by, with the account each stands for. */
const SDDL_ALIASES: Readonly<Record<string, readonly [sid: string, name: string]>> = {
  SY: [WINDOWS_SYSTEM_SID, 'SYSTEM'],
  BA: [WINDOWS_ADMINISTRATORS_SID, 'Administrators'],
  WD: ['S-1-1-0', 'Everyone'],
  AU: ['S-1-5-11', 'Authenticated Users'],
  BU: ['S-1-5-32-545', 'Users'],
  BG: ['S-1-5-32-546', 'Guests'],
  IU: ['S-1-5-4', 'Interactive'],
  NU: ['S-1-5-2', 'Network'],
  AN: ['S-1-5-7', 'Anonymous Logon'],
  CO: ['S-1-3-0', 'Creator Owner'],
  CG: ['S-1-3-1', 'Creator Group'],
  OW: ['S-1-3-4', 'Owner Rights'],
  PU: ['S-1-5-32-547', 'Power Users'],
  RD: ['S-1-5-32-555', 'Remote Desktop Users'],
  LS: ['S-1-5-19', 'Local Service'],
  NS: ['S-1-5-20', 'Network Service'],
  AC: ['S-1-15-2-1', 'All Application Packages'],
}

const WELL_KNOWN_NAMES: Readonly<Record<string, string>> = Object.fromEntries(
  Object.values(SDDL_ALIASES).map(([sid, name]) => [sid, name])
)

/** The ACE types that grant access (plain, object, callback and callback-object allows). */
const ALLOW_TYPES = new Set(['A', 'OA', 'XA', 'ZA'])

export type DaclEntry = Readonly<{
  type: string
  flags: string
  rights: string
  trustee: string
}>

/** A path whose access list is open to someone else, or that cannot be checked. */
export class OwnerOnlyAclError extends Error {
  constructor(
    message: string,
    /** The principals besides this user, SYSTEM and Administrators that have a grant. */
    readonly principals: readonly string[] = []
  ) {
    super(message)
  }
}

/** The DACL entries of an SDDL string, or `null` for a null DACL (which grants everyone all). */
export function parseSddlDacl(sddl: string): DaclEntry[] | null {
  const start = sddl.indexOf('D:')
  if (start === -1) throw new OwnerOnlyAclError('the access list has no DACL')
  let rest = sddl.slice(start + 2)
  // The SACL, when present, follows the DACL. No ACE field holds "S:" (a SID reads "S-1-...").
  const sacl = rest.indexOf('S:')
  if (sacl !== -1) rest = rest.slice(0, sacl)
  if (rest.startsWith('NO_ACCESS_CONTROL')) return null
  const entries: DaclEntry[] = []
  for (const match of rest.matchAll(/\(([^)]*)\)/g)) {
    const fields = match[1]!.split(';')
    if (fields.length < 6) throw new OwnerOnlyAclError('the access list is malformed')
    entries.push({
      type: fields[0]!.toUpperCase(),
      flags: fields[1]!.toUpperCase(),
      rights: fields[2]!.toUpperCase(),
      trustee: canonicalTrustee(fields[5]!),
    })
  }
  return entries
}

/** A trustee as a SID where SDDL gave a known alias; an unknown alias is kept as written. */
function canonicalTrustee(trustee: string): string {
  const value = trustee.trim()
  return SDDL_ALIASES[value.toUpperCase()]?.[0] ?? value.toUpperCase()
}

function principalName(sid: string): string {
  return WELL_KNOWN_NAMES[sid] ?? sid
}

/**
 * The principals other than `userSid`, SYSTEM and Administrators that the DACL grants anything,
 * inherit-only grants included (they reach everything created inside). A deny entry grants nothing.
 */
export function broadGrants(sddl: string, userSid: string): string[] {
  const entries = parseSddlDacl(sddl)
  if (entries === null) return ['Everyone (no access list)']
  const allowed = new Set([userSid.toUpperCase(), WINDOWS_SYSTEM_SID, WINDOWS_ADMINISTRATORS_SID])
  const broad = new Set<string>()
  for (const entry of entries)
    if (ALLOW_TYPES.has(entry.type) && !allowed.has(entry.trustee))
      broad.add(principalName(entry.trustee))
  return [...broad]
}

/** Decodes what `icacls /save` wrote (UTF-16LE, with or without a byte-order mark) to its SDDL. */
export function sddlFromIcaclsSave(bytes: Uint8Array): string {
  const buffer = Buffer.from(bytes)
  const utf16 =
    (buffer[0] === 0xff && buffer[1] === 0xfe) || (buffer.length > 1 && buffer[1] === 0x00)
  let text = utf16 ? buffer.toString('utf16le') : buffer.toString('utf8')
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
  // The first line names the file; the next holds its descriptor. A file name cannot hold ':'.
  const line = text
    .split(/\r?\n/)
    .map((value) => value.trim())
    .find((value) => /^[OGD]:/.test(value))
  if (line === undefined) throw new OwnerOnlyAclError('icacls returned no access list')
  return line
}

type AclCommandRun = Readonly<{
  status: number | null
  stdout: string
  stderr: string
}>
export type AclCommandRunner = (
  command: string,
  args: readonly string[],
  env?: Readonly<Record<string, string>>
) => AclCommandRun

/**
 * The absolute path of a Windows system tool (whoami, icacls) under %SystemRoot%\System32. A bare
 * name resolves through PATH, and under Git Bash or MSYS that finds the GNU `whoami` first, which
 * has no `/user` and made `adea serve` stop with "cannot tell which Windows user this is".
 */
export function windowsSystemTool(name: string, systemRoot = process.env.SystemRoot): string {
  return win32.join(systemRoot || 'C:\\Windows', 'System32', `${name}.exe`)
}

/** Windows PowerShell 5.1, which every Windows 10 and 11 install has, by its absolute path. */
function windowsPowerShell(systemRoot = process.env.SystemRoot): string {
  return win32.join(
    systemRoot || 'C:\\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe'
  )
}

/**
 * The environment without PSModulePath. An app started from PowerShell 7 inherits its module folders,
 * and Windows PowerShell then finds a Get-Acl it cannot load; without them it uses its own.
 */
export function withoutModulePath(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(env).filter(([name]) => name.toLowerCase() !== 'psmodulepath')
  )
}

function runAclCommand(
  command: string,
  args: readonly string[],
  env?: Readonly<Record<string, string>>
): AclCommandRun {
  const executable = command === 'powershell' ? windowsPowerShell() : windowsSystemTool(command)
  const result = spawnSync(executable, args, {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 15_000,
    ...(env ? { env: { ...withoutModulePath(process.env), ...env } } : {}),
  })
  return {
    status: result.error ? null : result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  }
}

export type WindowsOwnerAcl = Readonly<{
  /** This process's user SID. */
  userSid(): string
  /** The path's access list as SDDL. */
  read(path: string): string
  /** The SID that owns the path (whoever owns it may rewrite its list). */
  owner(path: string): string
  /** Replaces the path's access list with an owner-only one, inheritance off. */
  restrict(path: string, kind: 'directory' | 'file'): void
  /** Throws `OwnerOnlyAclError` unless only this user, SYSTEM and Administrators have a grant. */
  assert(path: string, kind?: 'directory' | 'file'): void
  /**
   * Makes `path` (and its parents) when it is missing and gives the folder it made an owner-only
   * list; then checks the list. Optionally assigns ownership of a new folder to the current user.
   * A folder that already existed is checked, never changed.
   */
  ensureDirectory(path: string, options?: Readonly<{ setOwnerOnCreate?: boolean }>): void
}>

/** The fix an operator can run for a folder or file this check refused. */
export function ownerOnlyFixCommand(path: string, userSid: string, kind: 'directory' | 'file') {
  return `icacls "${path}" ${restrictArguments(userSid, kind).join(' ')}`
}

function restrictArguments(userSid: string, kind: 'directory' | 'file'): string[] {
  const inherit = kind === 'directory' ? '(OI)(CI)' : ''
  return [
    '/inheritance:r',
    '/grant:r',
    `*${userSid}:${inherit}F`,
    `*${WINDOWS_SYSTEM_SID}:${inherit}F`,
    `*${WINDOWS_ADMINISTRATORS_SID}:${inherit}F`,
  ]
}

export function createWindowsOwnerAcl(
  options: Readonly<{ run?: AclCommandRunner; scratchDir?: () => string }> = {}
): WindowsOwnerAcl {
  const run = options.run ?? runAclCommand
  const scratchDir = options.scratchDir ?? (() => mkdtempSync(join(tmpdir(), 'adea-acl-')))
  let sid: string | undefined
  const userSid = () => {
    if (sid) return sid
    const result = run('whoami', ['/user', '/fo', 'csv', '/nh'])
    const found = /"(S-1-[0-9-]+)"/i.exec(result.stdout)?.[1]
    if (result.status !== 0 || !found)
      throw new OwnerOnlyAclError('cannot tell which Windows user this is (whoami /user failed)')
    sid = found.toUpperCase()
    return sid
  }
  const read = (path: string) => {
    const directory = scratchDir()
    try {
      const saved = join(directory, 'acl')
      const result = run('icacls', [path, '/save', saved, '/Q'])
      if (result.status !== 0)
        throw new OwnerOnlyAclError(
          `${path}: icacls could not read its access list${result.stderr.trim() ? `: ${result.stderr.trim()}` : ''}`
        )
      return sddlFromIcaclsSave(readFileSync(saved))
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  }
  const owner = (path: string) => {
    // icacls has no owner in its saved list; Get-Acl names it as a SID, in any display language.
    // The path goes in the environment so nothing in it is ever read as PowerShell.
    const result = run(
      'powershell',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        '(Get-Acl -LiteralPath $env:ADEA_ACL_PATH).GetOwner([Security.Principal.SecurityIdentifier]).Value',
      ],
      { ADEA_ACL_PATH: path }
    )
    const found = /S-1-[0-9-]+/i.exec(result.stdout)?.[0]
    if (result.status !== 0 || !found)
      throw new OwnerOnlyAclError(`${path}: its owner cannot be read`)
    return found.toUpperCase()
  }
  const restrict = (path: string, kind: 'directory' | 'file') => {
    const result = run('icacls', [path, ...restrictArguments(userSid(), kind), '/Q'])
    if (result.status !== 0)
      throw new OwnerOnlyAclError(
        `${path}: icacls could not set an owner-only access list${result.stderr.trim() ? `: ${result.stderr.trim()}` : ''}`
      )
  }
  const assert = (path: string, kind: 'directory' | 'file' = 'directory') => {
    const broad = broadGrants(read(path), userSid())
    if (broad.length === 0) return
    throw new OwnerOnlyAclError(
      `${path} is open to ${broad.join(', ')}; only this user, SYSTEM and Administrators may have access. ` +
        `Remove it, or make it owner-only with: ${ownerOnlyFixCommand(path, userSid(), kind)}`,
      broad
    )
  }
  return {
    userSid,
    read,
    owner,
    restrict,
    assert,
    ensureDirectory(path, directoryOptions) {
      const created = mkdirSync(path, { recursive: true, mode: 0o700 }) !== undefined
      if (created) {
        try {
          restrict(path, 'directory')
          if (directoryOptions?.setOwnerOnCreate) {
            const result = run('icacls', [path, '/setowner', `*${userSid()}`, '/Q'])
            if (result.status !== 0)
              throw new OwnerOnlyAclError(
                `${path}: icacls could not assign ownership to this user${result.stderr.trim() ? `: ${result.stderr.trim()}` : ''}`
              )
          }
        } catch (error) {
          try {
            rmdirSync(path)
          } catch {
            // Keep the original ACL error and preserve anything concurrently written here.
          }
          throw error
        }
      }
      assert(path)
    },
  }
}

let shared: WindowsOwnerAcl | undefined
/** The process-wide checker, which asks `whoami` for the user SID once. */
export function windowsOwnerAcl(): WindowsOwnerAcl {
  shared ??= createWindowsOwnerAcl()
  return shared
}
