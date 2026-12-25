// SSH machines on Herdr Core.
//
// Core owns the remote half: it dials a machine over ssh, finds its own hc
// there, and then runs terminals, programs and file edits on it. What Core will
// not do is ask anything (it has no terminal for ssh), so the questions that
// decide who is trusted are Adea's, and a password or passphrase ssh needs is
// asked in Adea through an askpass helper (askpass.ts), never on a terminal:
//
//   - which host a machine is: structured fields, validated here, never a
//     free-form command line that a renderer or a repository could shape. The
//     host may be an alias from the person's `~/.ssh/config`: ssh applies that
//     config (user, port, key, jump host), and Adea asks ssh what the alias
//     resolves to (ssh-config.ts) so the key it checks is the one ssh checks;
//   - whether the machine's host key is the one the person approved: Adea scans
//     the key, shows its fingerprint, and only after approval writes it to a
//     known_hosts file Adea owns. Core's ssh runs with strict checking against
//     that file, so an unapproved or changed key is a refusal, never a prompt
//     and never a silent accept. A key the person's own known_hosts already
//     holds for that host was approved by them before, so it can be copied
//     over instead of approved again; nothing a caller sends carries key
//     material.
//
// Core's `--via` command is split on whitespace without quoting, so every path
// handed to ssh must be free of whitespace; that is checked, not assumed.
import { isHerdrCoreId } from '../../../../../packages/types/src/machine-host'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { createConnection } from 'node:net'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

import type { SshAskpass } from './askpass'
import { CoreError } from './connection'
import type { CoreHost } from './host'
import {
  discoverSshHosts,
  knownHostsLookup,
  listConfigAliases,
  parseKnownKeys,
  parseResolvedHost,
  personalKnownHostsFiles,
  type DiscoveredSshHost,
  type ResolvedSshHost,
} from './ssh-config'
import { ADEA_CORE_SESSION } from './transport'
import { parseTailnetPeers, tailscaleCommand, type TailnetPeer } from './tailscale'

export type SshTarget = Readonly<{
  /** What Adea and Core call the machine: `name/t7` addresses use it. */
  name: string
  /** A host name, an IP address, or an alias from the person's `~/.ssh/config`. */
  host: string
  /** Only when the person typed one; otherwise ssh's config (or 22) decides. */
  port?: number
  /** Only when the person typed one; otherwise ssh's config (or the local user) decides. */
  user?: string
  /** An absolute private-key path. Without it ssh uses the config, the agent and default keys. */
  identityFile?: string
}>

/** A machine the person's `~/.ssh/config`, known_hosts or tailnet names, as ssh resolves it. */
type SshConfigHost = Readonly<{
  /** What the person picks and ssh is given: the config alias, the known_hosts name, or the tailnet name. */
  alias: string
  hostname: string
  port: number
  user?: string
  /** Whether Adea or the person's own known_hosts already trusts its host key. */
  known: boolean
  /** Where it came from. */
  source: 'ssh-config' | 'known-hosts' | 'tailscale'
  /** A tailnet machine's short name to show. */
  label?: string
  /** ssh reaches it through another host (`ProxyJump` / `ProxyCommand`). */
  proxied?: boolean
}>

/** The programs that read the person's SSH setup; replaced in tests. */
export type SshTools = Readonly<{
  /** The config's `Host` aliases. */
  aliases(): readonly string[]
  /**
   * The config's aliases and then the known_hosts names they do not cover (ssh-config.ts). Without
   * it only `aliases()` is suggested.
   */
  discover?(): readonly DiscoveredSshHost[]
  /** `ssh -G` output for a host with the person's overrides, or undefined when ssh cannot say. */
  resolve(
    target: Readonly<{ host: string; port?: number; user?: string }>
  ): Promise<string | undefined>
  /** `ssh-keygen -F` output for a known_hosts lookup name across the person's own files. */
  findKnown(lookup: string): Promise<string>
  /** `tailscale status --json`, or undefined without Tailscale. */
  tailnet?(): Promise<string | undefined>
}>

export type HostKeyOffer = Readonly<{
  host: string
  port: number
  keyType: string
  /** `SHA256:` + unpadded base64, as `ssh-keygen -lf` prints it. */
  fingerprint: string
  /** The known_hosts line that approving this key would add. */
  entry: string
}>

type MachineState = 'connecting' | 'connected' | 'needs_login' | 'unreachable'

type MachineInfo = Readonly<{
  name: string
  coreId?: string
  /** What the machine calls itself. */
  hostname: string
  state: MachineState
  /** Why it is not connected, in Core's words. */
  why?: string
  version: string
  temporary: boolean
  /** Since when it has not been connected (ms since the epoch). */
  sinceMs?: number
}>

export type MachineErrorCode =
  | 'invalid_target'
  | 'host_key_untrusted'
  | 'host_key_scan_failed'
  | 'unreachable'
  | 'hc_missing'
  | 'incompatible'
  | 'name_taken'
  | 'already_added'
  | 'unknown_machine'
  | 'needs_update'

export class MachineError extends Error {
  readonly code: MachineErrorCode
  constructor(code: MachineErrorCode, message: string) {
    super(message)
    this.name = 'MachineError'
    this.code = code
  }
}

type ExecOutcome = Readonly<{
  code: number | null
  signal: number | null
  timedOut: boolean
  truncated: boolean
  stdout: string
  stderr: string
  ms: number
}>

export type KeyScanner = (target: Pick<SshTarget, 'host' | 'port'>) => Promise<string>

const NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/
const USER = /^[A-Za-z_][A-Za-z0-9_.-]{0,31}$/
const HOSTNAME = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,253}[A-Za-z0-9])?$/
const IPV6 = /^[0-9A-Fa-f:]{2,45}$/
export const HARNESS_FAMILIES = [
  'claude',
  'codex',
  'agy',
  'pi',
  'opencode',
  'cursor-agent',
  'kiro-cli',
  'devin',
  'hermes',
  'kilo',
  'gemini',
  'qwen',
  'goose',
  'copilot',
  'auggie',
] as const
type HarnessFamily = (typeof HARNESS_FAMILIES)[number]

type MachineHarness = Readonly<{ family: HarnessFamily; path: string | null; problem?: string }>

/**
 * The families whose `--version` is known to answer without starting the program, so a failing one
 * means the install itself is broken (adea#349: a Codex launcher whose package is missing). The
 * others are only found, never run, by a scan.
 */
export const VERSION_PROBED_FAMILIES: readonly HarnessFamily[] = [
  'claude',
  'codex',
  'agy',
  'opencode',
  'gemini',
  'qwen',
  'copilot',
]

// Prints "F <family> <absolute path>" for the first executable file of each
// known harness on the machine's PATH or in the places such tools install to.
// An ssh command's PATH is the non-interactive one, which often lacks them.
// Each family named as an argument is also asked for its version, bounded by
// `timeout` where the machine has it; one that fails prints
// "X <family> <its last line>". A probe that only runs out of time is no
// verdict: a slow start is not a broken install.
export const HARNESS_SCRIPT = `
set -f
probe=" $* "
dirs="$PATH:$HOME/.local/bin:$HOME/.bun/bin:$HOME/.npm-global/bin:$HOME/.cargo/bin:$HOME/.opencode/bin:$HOME/.local/share/mise/shims:$HOME/.asdf/shims:$HOME/.volta/bin:$HOME/.deno/bin:$HOME/go/bin:$HOME/bin:/usr/local/bin:/opt/homebrew/bin:/home/linuxbrew/.linuxbrew/bin:/usr/bin"
# Every installed nvm or mise Node keeps its global npm CLIs in its own bin.
set +f
for d in "$HOME"/.nvm/versions/node/*/bin "$HOME"/.local/share/mise/installs/node/*/bin; do
  [ -d "$d" ] && dirs="$dirs:$d"
done
set -f
for fam in ${HARNESS_FAMILIES.join(' ')}; do
  found=
  IFS=:
  for d in $dirs; do
    case $d in /*) ;; *) continue;; esac
    if [ -f "$d/$fam" ] && [ -x "$d/$fam" ]; then found="$d/$fam"; break; fi
  done
  IFS=' '
  [ -n "$found" ] || continue
  printf 'F %s %s\\n' "$fam" "$found"
  case $probe in *" $fam "*) ;; *) continue;; esac
  command -v timeout >/dev/null 2>&1 || continue
  out=$(timeout 5 "$found" --version </dev/null 2>&1)
  status=$?
  [ "$status" -eq 0 ] || [ "$status" -eq 124 ] || [ "$status" -eq 137 ] ||
    printf 'X %s %s\\n' "$fam" "$(printf '%s\\n' "$out" | tr -d '\\r' | grep -v '^[[:space:]]*$' | tail -n 1 | cut -c1-200)"
done
`

/** One printable line of what a broken harness said, or a plain fallback when it said nothing. */
function problemLine(text: string): string {
  let line = ''
  for (const char of text) {
    const code = char.codePointAt(0)!
    line += code < 0x20 || code === 0x7f ? ' ' : char
  }
  // Escape sequences leave their brackets behind; keep the words.
  line = line
    .replace(/\[[0-9;]*[A-Za-z]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  return line.length > 0 ? line.slice(0, 200) : 'it exited with an error when asked for its version'
}

/** The scan's output as harnesses, every known family listed once, in catalog order. */
export function parseHarnessScan(stdout: string): readonly MachineHarness[] {
  const found = new Map<string, string>()
  const problems = new Map<string, string>()
  for (const line of stdout.split('\n')) {
    const match = /^F (\S+) (\/.*)$/.exec(line)
    // Only an absolute path of plain characters is ever run later.
    if (match && !found.has(match[1]!) && isPlainPath(match[2]!)) {
      found.set(match[1]!, match[2]!)
      continue
    }
    const broken = /^X (\S+) ?(.*)$/.exec(line)
    if (broken && !problems.has(broken[1]!)) problems.set(broken[1]!, problemLine(broken[2]!))
  }
  return HARNESS_FAMILIES.map((family) => {
    const path = found.get(family) ?? null
    const problem = path ? problems.get(family) : undefined
    return problem ? { family, path, problem } : { family, path }
  })
}

// Ends OpenCode servers that an earlier ADEA terminal left behind on a Linux machine (adea#349).
// OpenCode's TUI starts a background `opencode serve --service` and leaves it running; one left
// by an earlier instance holds its port, and every new OpenCode tab then exits at once. A server
// is ended only when all of these hold: it is the person's own, it was started from an ADEA
// terminal (ADEA_PROFILE in its environment), the terminal that started it is gone (it was handed
// to init or the user's systemd), and no OpenCode client of the person's is running, so nothing
// still uses it. Prints "K <pid>" for each server it ended. Elsewhere (no /proc) it ends nothing.
// The first argument names the proc directory, for tests.
export const STALE_OPENCODE_SCRIPT = `
proc=\${1:-/proc}
[ -d "$proc" ] || exit 0
me=$(id -u)
clients=0
stale=
for d in "$proc"/[0-9]*; do
  [ -r "$d/environ" ] || continue
  uid=$(sed -n 's/^Uid:[[:space:]]*\\([0-9]*\\).*/\\1/p' "$d/status" 2>/dev/null)
  [ "$uid" = "$me" ] || continue
  set -f
  set -- $(tr '\\000' ' ' < "$d/cmdline" 2>/dev/null)
  set +f
  [ $# -gt 0 ] || continue
  case \${1##*/} in opencode|.opencode) ;; *) continue;; esac
  case " $* " in
    *" serve "*"--service"*)
      ppid=$(sed -n 's/^PPid:[[:space:]]*\\([0-9]*\\).*/\\1/p' "$d/status" 2>/dev/null)
      if [ "$ppid" != 1 ]; then
        parent=$(cat "$proc/$ppid/comm" 2>/dev/null)
        case $parent in systemd|init) ;; *) continue;; esac
      fi
      tr '\\000' '\\n' < "$d/environ" 2>/dev/null | grep -q '^ADEA_PROFILE=' || continue
      stale="$stale \${d##*/}";;
    *) clients=1;;
  esac
done
[ "$clients" = 0 ] || exit 0
ended=
for pid in $stale; do
  kill -TERM "$pid" 2>/dev/null || continue
  ended="$ended $pid"
  printf 'K %s\\n' "$pid"
done
# Its port is free once it has gone: wait for that, up to about two seconds.
for _ in 1 2 3 4 5 6 7 8 9 10; do
  alive=
  for pid in $ended; do kill -0 "$pid" 2>/dev/null && alive=1; done
  [ -n "$alive" ] || break
  sleep 0.2
done
`

/** An absolute path with no control characters: the only kind that is ever run later. */
function isPlainPath(path: string): boolean {
  if (path.length === 0 || path.length > 4096 || !path.startsWith('/')) return false
  for (const char of path) {
    const code = char.codePointAt(0)!
    if (code < 0x20 || code === 0x7f) return false
  }
  return true
}

const SAFE_PATH = /^\/[A-Za-z0-9_./@+-]*$/
/** The same on Windows: a drive path with no spaces (OpenSSH for Windows takes either slash). */
const WINDOWS_SAFE_PATH = /^[A-Za-z]:[\\/][A-Za-z0-9_.\\/@+-]*$/
const KEY_TYPES = ['ssh-ed25519', 'ecdsa-sha2-nistp256', 'ecdsa-sha2-nistp384', 'ssh-rsa']

/** Whether a path can be handed to ssh through Core's whitespace-split `--via` command. */
function isSshSafePath(path: string): boolean {
  return SAFE_PATH.test(path) || WINDOWS_SAFE_PATH.test(path)
}

/**
 * Where Adea's known hosts file lives. Core splits its ssh command on
 * whitespace, so the file must sit at a path with none: the data directory
 * when it qualifies, otherwise `~/.adea/ssh` (macOS "Application Support"
 * has a space). Undefined when neither qualifies; SSH machines are then off.
 * `paths` is the host's path module; tests pass `win32` or `posix`.
 */
export function chooseKnownHostsPath(
  dataDir: string,
  home: string,
  paths: Readonly<{ join(...parts: string[]): string }> = { join }
): string | undefined {
  const inDataDir = paths.join(dataDir, 'dev-runtime', 'ssh', 'known_hosts')
  if (isSshSafePath(inDataDir)) return inDataDir
  const fallback = paths.join(home, '.adea', 'ssh', 'known_hosts')
  return isSshSafePath(fallback) ? fallback : undefined
}

function invalid(message: string): never {
  throw new MachineError('invalid_target', message)
}

/** Whether a host is a host name, an alias or an IP address: never an option or a command. */
function isPlainHost(host: string): boolean {
  return HOSTNAME.test(host) || IPV6.test(host)
}

/** The host part of a target, checked the same way for every call that names one. */
function checkedHost(
  target: Pick<SshTarget, 'host' | 'port' | 'user'>
): Pick<SshTarget, 'host' | 'port' | 'user'> {
  if (!isPlainHost(target.host))
    invalid('the host must be a hostname, an SSH alias or an IP address')
  if (target.user !== undefined && !USER.test(target.user))
    invalid('the user name has characters ssh does not accept')
  const port = target.port
  if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65_535))
    invalid('the port must be 1 to 65535')
  return {
    host: target.host,
    ...(port !== undefined ? { port } : {}),
    ...(target.user !== undefined ? { user: target.user } : {}),
  }
}

/** A target that can only name a host, a user, a port and files: nothing else reaches ssh. */
function checkedTarget(target: SshTarget): SshTarget {
  if (!NAME.test(target.name))
    invalid('a machine name is 1 to 32 lowercase letters, digits, "-" or "_"')
  const host = checkedHost(target)
  if (target.identityFile !== undefined && !isSshSafePath(target.identityFile))
    invalid('the key path must be absolute and free of spaces and shell characters')
  return {
    name: target.name,
    ...host,
    ...(target.identityFile !== undefined ? { identityFile: target.identityFile } : {}),
  }
}

async function runTool(
  argv: readonly string[],
  timeoutMs?: number
): Promise<{ code: number; stdout: string }> {
  try {
    // Nothing reads stderr: a pipe left unread could stall the child once it fills.
    const child = Bun.spawn([...argv], { stdout: 'pipe', stderr: 'ignore', stdin: 'ignore' })
    const timer = timeoutMs === undefined ? undefined : setTimeout(() => child.kill(), timeoutMs)
    try {
      const [stdout, code] = await Promise.all([new Response(child.stdout).text(), child.exited])
      return { code, stdout }
    } finally {
      clearTimeout(timer)
    }
  } catch {
    return { code: -1, stdout: '' }
  }
}

/** `tailscale status` answers from the local daemon; a daemon that hangs is read as no tailnet. */
const TAILSCALE_STATUS_TIMEOUT_MS = 3_000

/** The system ssh and ssh-keygen, reading the person's files and connecting nowhere. */
function systemSshTools(home: string = homedir()): SshTools {
  return {
    aliases: () => listConfigAliases({ home }),
    discover: () => discoverSshHosts({ home }),
    async resolve(target) {
      const result = await runTool([
        'ssh',
        '-G',
        ...(target.port !== undefined ? ['-p', String(target.port)] : []),
        ...(target.user !== undefined ? ['-l', target.user] : []),
        '--',
        target.host,
      ])
      return result.code === 0 ? result.stdout : undefined
    },
    async findKnown(lookup) {
      let output = ''
      for (const file of personalKnownHostsFiles(home)) {
        const result = await runTool(['ssh-keygen', '-F', lookup, '-f', file])
        // 1 means "not found"; anything else that is not 0 is an unreadable file, read as nothing.
        if (result.code === 0) output += result.stdout
      }
      return output
    },
    async tailnet() {
      const command = tailscaleCommand()
      if (!command) return undefined
      const result = await runTool([command, 'status', '--json'], TAILSCALE_STATUS_TIMEOUT_MS)
      return result.code === 0 ? result.stdout : undefined
    },
  }
}

function knownHostsHost(host: string, port: number): string {
  return port === 22 ? host : `[${host}]:${port}`
}

function fingerprintOf(base64Key: string): string {
  const digest = createHash('sha256').update(Buffer.from(base64Key, 'base64')).digest('base64')
  return `SHA256:${digest.replace(/=+$/, '')}`
}

/** Parses `ssh-keyscan` output into offers; anything that is not a plain key line is ignored. */
export function parseKeyScan(output: string, host: string, port: number): HostKeyOffer[] {
  const offers: HostKeyOffer[] = []
  for (const line of output.split('\n')) {
    const fields = line.trim().split(/\s+/)
    if (fields.length < 3 || fields[0]!.startsWith('#')) continue
    const keyType = fields[1]!
    const key = fields[2]!
    if (!KEY_TYPES.includes(keyType) || !/^[A-Za-z0-9+/]+={0,2}$/.test(key)) continue
    offers.push({
      host,
      port,
      keyType,
      fingerprint: fingerprintOf(key),
      entry: `${knownHostsHost(host, port)} ${keyType} ${key}`,
    })
  }
  return offers
}

async function runKeyScan(target: Pick<SshTarget, 'host' | 'port'>): Promise<string> {
  const child = Bun.spawn(
    ['ssh-keyscan', '-T', '10', '-p', String(target.port ?? 22), '--', target.host],
    // Nothing reads stderr: a pipe left unread could stall the child once it fills.
    { stdout: 'pipe', stderr: 'ignore' }
  )
  const [stdout] = await Promise.all([new Response(child.stdout).text(), child.exited])
  return stdout
}

export type Machines = {
  /** The host's keys as it presents them now. Nothing is trusted by this call. */
  scanHostKeys(target: Pick<SshTarget, 'host' | 'port' | 'user'>): Promise<readonly HostKeyOffer[]>
  /** Records the key the person approved. Only a key that was just offered can be trusted. */
  trustHostKey(offer: HostKeyOffer): void
  /**
   * Copies the keys the person's own known_hosts holds for the host into Adea's. Refused with
   * `host_key_untrusted` when they hold none, so the caller falls back to scan and approve.
   */
  trustKnownHost(
    target: Pick<SshTarget, 'host' | 'port' | 'user'>
  ): Promise<readonly HostKeyOffer[]>
  isTrusted(target: Pick<SshTarget, 'host' | 'port' | 'user'>): Promise<boolean>
  /** The machines the person's `~/.ssh/config` names, resolved; nothing is connected to. */
  configHosts(): Promise<readonly SshConfigHost[]>
  /**
   * Adds the machine. `install` copies the pinned Core there when it has none (the person agreed to
   * that first: it changes the other machine), which only the Core command line can do.
   */
  add(target: SshTarget, options?: { temporary?: boolean; install?: boolean }): Promise<MachineInfo>
  list(): Promise<readonly MachineInfo[]>
  reconnect(name: string): Promise<MachineInfo>
  rename(name: string, newName: string): Promise<MachineInfo>
  remove(name: string): Promise<void>
  exec(
    name: string,
    request: {
      argv: readonly string[]
      cwd?: string
      timeoutSeconds?: number
      input?: string
      env?: Readonly<Record<string, string>>
    }
  ): Promise<ExecOutcome>
  /**
   * Which of the known harnesses are installed on the machine, and where (found by Adea, never by a
   * caller). `probe` names the families whose install is also checked by asking for their version.
   */
  harnesses(name: string, probe?: readonly string[]): Promise<readonly MachineHarness[]>
  /** Ends OpenCode servers an earlier ADEA terminal left behind there; the pids it ended. */
  clearStaleOpencode(name: string): Promise<readonly number[]>
  readFile(
    name: string,
    path: string,
    range?: { offset?: number; limit?: number }
  ): Promise<{ text: string; lines: number }>
  writeFile(name: string, path: string, data: string | Uint8Array): Promise<void>
  editFile(
    name: string,
    path: string,
    edits: readonly { old: string; new: string }[]
  ): Promise<void>
  /**
   * Whether a TCP connection to the host ssh dials for `host` (an alias or address the person
   * added) opens within `timeoutMs`: a cheap sign that a machine is back, without ssh or a login.
   * Undefined when it cannot be told this way (a host reached through another host, or one that
   * does not resolve to a plain address).
   */
  dialable?(host: string, timeoutMs: number): Promise<boolean | undefined>
}

type CoreMachineView = Readonly<{
  id?: string
  name: string
  host: string
  state: MachineState
  why?: string | null
  version: string
  temporary?: boolean
  since_ms?: number | null
}>

type CoreExec = Readonly<{
  code: number | null
  signal: number | null
  timed_out: boolean
  truncated: boolean
  stdout: string
  stderr: string
  ms: number
}>

function infoFrom(view: CoreMachineView): MachineInfo {
  return {
    name: view.name,
    hostname: view.host,
    ...(isHerdrCoreId(view.id) ? { coreId: view.id } : {}),
    state: view.state,
    ...(view.why ? { why: view.why } : {}),
    version: view.version,
    temporary: view.temporary ?? false,
    ...(view.since_ms != null ? { sinceMs: view.since_ms } : {}),
  }
}

function sanitizeCoreMessage(message: string): string {
  // Core echoes the full `--via` SSH wrapper command in errors like `hc is not installed on ...`.
  // Strip internal askpass/ControlPath flags so user-facing errors name only the target host.
  return message.replace(
    /\/usr\/bin\/env\s+SSH_ASKPASS=\S+.*?\bssh\b(?:\s+-[^\s]+(?:\s+[^\s]+)?)*\s+(\S+)/g,
    '$1'
  )
}

function mapped(error: unknown): never {
  if (error instanceof CoreError) {
    const known: Record<string, MachineErrorCode> = {
      unreachable: 'unreachable',
      hc_missing: 'hc_missing',
      incompatible: 'incompatible',
      name_taken: 'name_taken',
      already_added: 'already_added',
      machine_unknown: 'unknown_machine',
      needs_update: 'needs_update',
    }
    const code = known[error.kind]
    if (code) throw new MachineError(code, sanitizeCoreMessage(error.message))
  }
  throw error
}

async function installAndAdd(
  cli: Readonly<{ binary: string; env: Readonly<Record<string, string>> }>,
  name: string,
  via: string,
  temporary: boolean
): Promise<void> {
  const child = Bun.spawn(
    [
      cli.binary,
      'machine',
      'add',
      '--via',
      via,
      '--name',
      name,
      '--install',
      '--json',
      ...(temporary ? ['--temp'] : []),
    ],
    { env: { ...cli.env, HC_SESSION: ADEA_CORE_SESSION }, stdout: 'pipe', stderr: 'ignore' }
  )
  const [stdout, code] = await Promise.all([new Response(child.stdout).text(), child.exited])
  if (code === 0) return
  let failure: { error?: { kind?: string; message?: string } } = {}
  try {
    failure = JSON.parse(stdout) as typeof failure
  } catch {
    /* the message below says what is known */
  }
  if (
    failure.error?.kind === 'install_failed' &&
    failure.error.message?.endsWith(' runs Windows')
  ) {
    throw new MachineError(
      'hc_missing',
      'Install Herdr Core on the Windows machine with its PowerShell installer, then add the SSH machine again.'
    )
  }
  mapped(
    new CoreError(
      failure.error?.kind ?? 'unreachable',
      failure.error?.message ?? 'installing Core failed'
    )
  )
}

export function createMachines(input: {
  core: CoreHost
  /** Adea's own known_hosts file; its path must be absolute and contain no whitespace. */
  knownHostsPath: string
  keyscan?: KeyScanner
  /** How the person's SSH config and known_hosts are read; the system's ssh by default. */
  ssh?: SshTools
  /** The Core binary and environment of this host, for the one step the API lacks: installing Core there. */
  /**
   * Password, passphrase and one-time code prompts for a dial (askpass.ts). Without it, or where it
   * offers no launcher, ssh runs in batch mode and a login that needs typing fails.
   */
  askpass?: Pick<SshAskpass, 'launcher' | 'sshOptions'>
}): Machines {
  const { core } = input
  if (!isSshSafePath(input.knownHostsPath))
    throw new MachineError(
      'invalid_target',
      'the known_hosts path must be absolute and free of spaces'
    )
  const scan = input.keyscan ?? runKeyScan
  const ssh = input.ssh ?? systemSshTools()

  /**
   * What ssh will connect to for this host. When ssh cannot say (no ssh, a config error), the
   * target is taken as written: ssh then fails the same way when it dials, with its own reason.
   */
  async function resolved(
    target: Pick<SshTarget, 'host' | 'port' | 'user'>
  ): Promise<ResolvedSshHost> {
    const output = await ssh.resolve(target).catch(() => undefined)
    const parsed = output === undefined ? undefined : parseResolvedHost(output)
    if (parsed && isPlainHost(parsed.hostname)) return parsed
    return {
      hostname: target.host,
      port: target.port ?? 22,
      ...(target.user !== undefined ? { user: target.user } : {}),
      proxied: false,
    }
  }

  /** The name ssh looks the host's key up by, checked like any host before it reaches a file. */
  function lookupOf(host: ResolvedSshHost): { host: string; port: number } {
    const lookup = knownHostsLookup(host)
    if (!isPlainHost(lookup.host))
      throw new MachineError(
        'host_key_scan_failed',
        `ssh resolves this host to ${lookup.host}, which ADEA cannot check`
      )
    return lookup
  }

  function trustedFor(lookup: { host: string; port: number }): boolean {
    const prefix = `${knownHostsHost(lookup.host, lookup.port)} `
    return entries().some((line) => line.startsWith(prefix))
  }

  /** The keys the person's own known_hosts holds for a lookup name, as offers for Adea's file. */
  async function personalOffers(lookup: { host: string; port: number }): Promise<HostKeyOffer[]> {
    const name = knownHostsHost(lookup.host, lookup.port)
    const keys = parseKnownKeys(await ssh.findKnown(name).catch(() => ''))
    return keys.map(({ keyType, key }) => ({
      host: lookup.host,
      port: lookup.port,
      keyType,
      fingerprint: fingerprintOf(key),
      entry: `${name} ${keyType} ${key}`,
    }))
  }

  function entries(): string[] {
    if (!existsSync(input.knownHostsPath)) return []
    return readFileSync(input.knownHostsPath, 'utf8')
      .split('\n')
      .filter((line) => line.trim() !== '')
  }

  /** One suggested host as ssh resolves it, and whether its key is already trusted. */
  async function describeHost(
    alias: string,
    source: SshConfigHost['source'],
    options: { port?: number; tailnet?: TailnetPeer } = {}
  ): Promise<SshConfigHost | undefined> {
    if (!isPlainHost(alias)) return undefined
    const { tailnet } = options
    const host = await resolved({
      host: alias,
      ...(options.port !== undefined ? { port: options.port } : {}),
    })
    const lookup = knownHostsLookup(host)
    const known =
      isPlainHost(lookup.host) && (trustedFor(lookup) || (await personalOffers(lookup)).length > 0)
    return {
      alias,
      hostname: host.hostname,
      port: host.port,
      ...(host.user !== undefined ? { user: host.user } : {}),
      known,
      source,
      ...(tailnet ? { label: tailnet.label } : {}),
      ...(host.proxied ? { proxied: true } : {}),
    }
  }

  function viaCommand(target: SshTarget): string {
    // Only what the person typed is passed: everything else comes from their config, for the alias
    // exactly as `ssh <alias>` would read it. With askpass, ssh starts under `env` with the helper
    // that asks this app; without it, batch mode, so nothing waits on a terminal Core lacks.
    const launcher = input.askpass?.launcher(target.name) ?? []
    return [
      ...launcher,
      'ssh',
      ...(target.port !== undefined ? ['-p', String(target.port)] : []),
      ...(target.identityFile ? ['-i', target.identityFile, '-o', 'IdentitiesOnly=yes'] : []),
      '-o',
      `UserKnownHostsFile=${input.knownHostsPath}`,
      '-o',
      'StrictHostKeyChecking=yes',
      ...(launcher.length > 0 ? (input.askpass?.sshOptions() ?? []) : ['-o', 'BatchMode=yes']),
      '-o',
      'ConnectTimeout=10',
      // The person's config may open tmux or a login shell on this host. ssh then refuses Core's own
      // command, and a terminal would garble what Core sends over it.
      '-o',
      'RemoteCommand=none',
      '-o',
      'RequestTTY=no',
      // A link that stops answering is given up after 15 s (5 s x 3), not 45 s, so Core redials
      // sooner. A slow link still answers keepalives; Adea's own liveness probe
      // (machine-liveness.ts) is what tells the person within seconds (adea#341).
      '-o',
      'ServerAliveInterval=5',
      '-o',
      'ServerAliveCountMax=3',
      target.user !== undefined ? `${target.user}@${target.host}` : target.host,
    ].join(' ')
  }

  async function request<T>(method: string, params: Record<string, unknown>): Promise<T> {
    try {
      // A Core that never comes up must not hold the machine list (and the sidebar reading it)
      // open forever: past the bound the request fails like an unreachable Core.
      await readyWithin(core, CORE_READY_BOUND_MS)
      return await core.connection().request<T>(method, params)
    } catch (error) {
      return mapped(error)
    }
  }

  const machines: Machines = {
    async scanHostKeys(target) {
      const host = await resolved(checkedHost(target))
      const lookup = lookupOf(host)
      if (host.proxied)
        throw new MachineError(
          'host_key_scan_failed',
          `${target.host} is reached through another host, so its key cannot be read directly. Connect to it once with ssh, then add it again`
        )
      const output = await scan({ host: host.hostname, port: host.port })
      const offers = parseKeyScan(output, lookup.host, lookup.port)
      if (offers.length === 0)
        throw new MachineError(
          'host_key_scan_failed',
          `${host.hostname}:${host.port} presented no host key`
        )
      return offers
    },

    trustHostKey(offer) {
      const line = offer.entry
      if (!line.startsWith(knownHostsHost(offer.host, offer.port) + ' '))
        invalid('the host key does not belong to this host')
      const current = entries()
      if (current.includes(line)) return
      mkdirSync(dirname(input.knownHostsPath), { recursive: true, mode: 0o700 })
      const temporary = `${input.knownHostsPath}.${process.pid}.tmp`
      writeFileSync(temporary, `${[...current, line].join('\n')}\n`, { mode: 0o600 })
      renameSync(temporary, input.knownHostsPath)
      chmodSync(input.knownHostsPath, 0o600)
    },

    async trustKnownHost(target) {
      const lookup = lookupOf(await resolved(checkedHost(target)))
      const offers = await personalOffers(lookup)
      if (offers.length === 0)
        throw new MachineError(
          'host_key_untrusted',
          `your known_hosts holds no key for ${knownHostsHost(lookup.host, lookup.port)}`
        )
      for (const offer of offers) machines.trustHostKey(offer)
      return offers
    },

    async isTrusted(target) {
      return trustedFor(lookupOf(await resolved(checkedHost(target))))
    },

    async configHosts() {
      const hosts: SshConfigHost[] = []
      // A handful at a time: each host is one `ssh -G` and one or two `ssh-keygen -F`.
      const describeAll = async (
        items: readonly {
          alias: string
          source: SshConfigHost['source']
          port?: number
          tailnet?: TailnetPeer
        }[]
      ) => {
        for (let start = 0; start < items.length; start += 8) {
          const batch = await Promise.all(
            items.slice(start, start + 8).map((item) =>
              describeHost(item.alias, item.source, {
                ...(item.port !== undefined ? { port: item.port } : {}),
                ...(item.tailnet ? { tailnet: item.tailnet } : {}),
              })
            )
          )
          for (const host of batch) {
            if (!host) continue
            // A known_hosts name ssh resolves to a config host's destination is that host already.
            if (
              host.source === 'known-hosts' &&
              hosts.some((other) => other.hostname === host.hostname && other.port === host.port)
            )
              continue
            hosts.push(host)
          }
        }
      }
      const discovered: readonly DiscoveredSshHost[] =
        ssh.discover?.() ??
        ssh.aliases().map((alias) => ({
          alias,
          hostname: alias,
          port: null,
          source: 'ssh-config' as const,
        }))
      await describeAll(
        discovered.map((item) => ({
          alias: item.alias,
          source: item.source,
          ...(item.port !== null ? { port: item.port } : {}),
        }))
      )
      // Tailnet machines the config already names (by alias or by what it resolves to) are listed
      // once, as the config has them.
      const peers = parseTailnetPeers((await ssh.tailnet?.()) ?? '')
      const named = new Set(hosts.flatMap((host) => [host.alias, host.hostname]))
      await describeAll(
        peers
          .filter((peer) => !named.has(peer.host) && !named.has(peer.label))
          .map((peer) => ({ alias: peer.host, source: 'tailscale' as const, tailnet: peer }))
      )
      return hosts
    },

    async add(target, options = {}) {
      const checked = checkedTarget(target)
      const lookup = lookupOf(await resolved(checked))
      if (!trustedFor(lookup))
        throw new MachineError(
          'host_key_untrusted',
          `the host key of ${knownHostsHost(lookup.host, lookup.port)} has not been approved`
        )
      const via = viaCommand(checked)
      if (options.install) {
        if (!core.cli)
          throw new MachineError(
            'invalid_target',
            'installing Core on a machine is not available here'
          )
        await installAndAdd(core.cli(), checked.name, via, options.temporary ?? false)
      } else {
        await request('machine.add', {
          name: checked.name,
          via,
          temporary: options.temporary ?? false,
        })
      }
      // Core dials in the background: give the first connection a moment to settle.
      const deadline = Date.now() + 15_000
      for (;;) {
        const added = (await machines.list()).find((machine) => machine.name === checked.name)
        if (!added)
          throw new MachineError('unreachable', `${checked.name} was added but is not listed`)
        if (added.state !== 'connecting' || Date.now() > deadline) return added
        await new Promise((resolve) => setTimeout(resolve, 100))
      }
    },

    async list() {
      const result = await request<{ machines: readonly CoreMachineView[] }>('machine.list', {})
      return result.machines.map(infoFrom)
    },

    async reconnect(name) {
      return infoFrom(await request<CoreMachineView>('machine.connect', { machine: name }))
    },

    async rename(name, newName) {
      if (!NAME.test(newName))
        invalid('a machine name is 1 to 32 lowercase letters, digits, "-" or "_"')
      const view = await request<CoreMachineView>('machine.rename', {
        machine: name,
        new_name: newName,
      })
      return infoFrom(view)
    },

    async remove(name) {
      await request('machine.rm', { machine: name })
    },

    async exec(name, run) {
      const result = await request<CoreExec>('machine.exec', {
        on: name,
        argv: run.argv,
        ...(run.cwd !== undefined ? { cwd: run.cwd } : {}),
        ...(run.env !== undefined ? { env: run.env } : {}),
        ...(run.timeoutSeconds !== undefined ? { timeout: run.timeoutSeconds } : {}),
        ...(run.input !== undefined
          ? { input: Buffer.from(run.input, 'utf8').toString('base64') }
          : {}),
      })
      return {
        code: result.code,
        signal: result.signal,
        timedOut: result.timed_out,
        truncated: result.truncated,
        stdout: Buffer.from(result.stdout, 'base64').toString('utf8'),
        stderr: Buffer.from(result.stderr, 'base64').toString('utf8'),
        ms: result.ms,
      }
    },

    async harnesses(name, probe = []) {
      const families = probe.filter((family) =>
        (VERSION_PROBED_FAMILIES as readonly string[]).includes(family)
      )
      const result = await machines.exec(name, {
        argv: ['/bin/sh', '-c', HARNESS_SCRIPT, 'sh', ...families],
        timeoutSeconds: families.length > 0 ? 45 : 20,
      })
      if (result.code !== 0)
        throw new MachineError(
          'unreachable',
          `could not look for harnesses on ${name} (${result.stderr.trim() || result.code})`
        )
      return parseHarnessScan(result.stdout)
    },

    async clearStaleOpencode(name) {
      const result = await machines.exec(name, {
        argv: ['/bin/sh', '-c', STALE_OPENCODE_SCRIPT, 'sh'],
        timeoutSeconds: 15,
      })
      return result.stdout
        .split('\n')
        .flatMap((line) => (/^K (\d+)$/.exec(line) ? [Number(line.slice(2))] : []))
    },

    async readFile(name, path, range = {}) {
      const result = await request<{ text: string; lines: number }>('file.read', {
        on: name,
        path,
        ...(range.offset !== undefined ? { offset: range.offset } : {}),
        ...(range.limit !== undefined ? { limit: range.limit } : {}),
      })
      return { text: result.text, lines: result.lines }
    },

    async writeFile(name, path, data) {
      await request('file.write', {
        on: name,
        path,
        data: Buffer.from(typeof data === 'string' ? Buffer.from(data, 'utf8') : data).toString(
          'base64'
        ),
      })
    },

    async editFile(name, path, edits) {
      await request('file.edit', { on: name, path, edits })
    },

    async dialable(host, timeoutMs) {
      if (!isPlainHost(host)) return undefined
      const cached = dialTargets.get(host)
      let target = cached && Date.now() - cached.at < DIAL_TARGET_TTL_MS ? cached.target : undefined
      if (!target) {
        target = await resolved({ host })
        dialTargets.set(host, { target, at: Date.now() })
      }
      if (target.proxied || !isPlainHost(target.hostname)) return undefined
      return tcpOpens(target.hostname, target.port, timeoutMs)
    },
  }
  /** What ssh dials for a host, kept for a minute: `ssh -G` is a process per call. */
  const dialTargets = new Map<string, { target: ResolvedSshHost; at: number }>()
  return machines
}

const CORE_READY_BOUND_MS = 15_000
const DIAL_TARGET_TTL_MS = 60_000

/** Whether a TCP connection to host:port opens within `timeoutMs`; it is closed at once. */
function tcpOpens(host: string, port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ host, port })
    const done = (opened: boolean) => {
      clearTimeout(timer)
      socket.destroy()
      resolve(opened)
    }
    const timer = setTimeout(() => done(false), timeoutMs)
    socket.once('connect', () => done(true))
    socket.once('error', () => done(false))
  })
}

function readyWithin(core: CoreHost, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  return Promise.race([
    core.ready,
    new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new CoreError('unavailable', 'Herdr Core is not ready yet')),
        ms
      )
    }),
  ]).finally(() => clearTimeout(timer))
}
