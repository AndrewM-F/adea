// SSH machines on Herdr Core.
//
// Core owns the remote half: it dials a machine over ssh, finds its own hc
// there, and then runs terminals, programs and file edits on it. What Core will
// not do is ask anything (it runs ssh in batch mode), so the questions that
// decide who is trusted are Adea's:
//
//   - which host a machine is: structured fields, validated here, never a
//     free-form command line that a renderer or a repository could shape;
//   - whether the machine's host key is the one the person approved: Adea scans
//     the key, shows its fingerprint, and only after approval writes it to a
//     known_hosts file Adea owns. Core's ssh runs with strict checking against
//     that file, so an unapproved or changed key is a refusal, never a prompt
//     and never a silent accept.
//
// Core's `--via` command is split on whitespace without quoting, so every path
// handed to ssh must be free of whitespace; that is checked, not assumed.
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { CoreError } from './connection'
import type { CoreHost } from './host'
import { ADEA_CORE_SESSION } from './transport'

export type SshTarget = Readonly<{
  /** What Adea and Core call the machine: `name/t7` addresses use it. */
  name: string
  host: string
  port?: number
  user: string
  /** An absolute private-key path. Without it ssh uses the person's agent and default keys. */
  identityFile?: string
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
const HOSTNAME = /^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,253}[A-Za-z0-9])?$/
const IPV6 = /^[0-9A-Fa-f:]{2,45}$/
export const HARNESS_FAMILIES = [
  'claude',
  'codex',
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

type MachineHarness = Readonly<{ family: HarnessFamily; path: string | null }>

// Prints "F <family> <absolute path>" for the first executable file of each
// known harness on the machine's PATH or in the places such tools install to.
// An ssh command's PATH is the non-interactive one, which often lacks them.
const HARNESS_SCRIPT = `
set -f
dirs="$PATH:$HOME/.local/bin:$HOME/.bun/bin:$HOME/.npm-global/bin:$HOME/.cargo/bin:$HOME/.opencode/bin:$HOME/.local/share/mise/shims:$HOME/.asdf/shims:$HOME/.volta/bin:$HOME/.deno/bin:$HOME/go/bin:$HOME/bin:/usr/local/bin:/opt/homebrew/bin:/home/linuxbrew/.linuxbrew/bin:/usr/bin"
# Every installed nvm or mise Node keeps its global npm CLIs in its own bin.
set +f
for d in "$HOME"/.nvm/versions/node/*/bin "$HOME"/.local/share/mise/installs/node/*/bin; do
  [ -d "$d" ] && dirs="$dirs:$d"
done
set -f
for fam in ${HARNESS_FAMILIES.join(' ')}; do
  IFS=:
  for d in $dirs; do
    case $d in /*) ;; *) continue;; esac
    if [ -f "$d/$fam" ] && [ -x "$d/$fam" ]; then printf 'F %s %s\\n' "$fam" "$d/$fam"; break; fi
  done
  IFS=' '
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
const KEY_TYPES = ['ssh-ed25519', 'ecdsa-sha2-nistp256', 'ecdsa-sha2-nistp384', 'ssh-rsa']

/** Whether a path can be handed to ssh through Core's whitespace-split `--via` command. */
function isSshSafePath(path: string): boolean {
  return SAFE_PATH.test(path)
}

/**
 * Where Adea's known hosts file lives. Core splits its ssh command on
 * whitespace, so the file must sit at a path with none: the data directory
 * when it qualifies, otherwise `~/.adea/ssh` (macOS "Application Support"
 * has a space). Undefined when neither qualifies; SSH machines are then off.
 */
export function chooseKnownHostsPath(dataDir: string, home: string): string | undefined {
  const inDataDir = join(dataDir, 'dev-runtime', 'ssh', 'known_hosts')
  if (isSshSafePath(inDataDir)) return inDataDir
  const fallback = join(home, '.adea', 'ssh', 'known_hosts')
  return isSshSafePath(fallback) ? fallback : undefined
}

function invalid(message: string): never {
  throw new MachineError('invalid_target', message)
}

/** A target that can only name a host, a user, a port and files: nothing else reaches ssh. */
function checkedTarget(
  target: SshTarget
): Required<Omit<SshTarget, 'identityFile'>> & Pick<SshTarget, 'identityFile'> {
  if (!NAME.test(target.name))
    invalid('a machine name is 1 to 32 lowercase letters, digits, "-" or "_"')
  if (!HOSTNAME.test(target.host) && !IPV6.test(target.host))
    invalid('the host must be a hostname or an IP address')
  if (!USER.test(target.user)) invalid('the user name has characters ssh does not accept')
  const port = target.port ?? 22
  if (!Number.isInteger(port) || port < 1 || port > 65_535) invalid('the port must be 1 to 65535')
  if (target.identityFile !== undefined && !SAFE_PATH.test(target.identityFile))
    invalid('the key path must be absolute and free of spaces and shell characters')
  return { ...target, port }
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
  scanHostKeys(target: Pick<SshTarget, 'host' | 'port'>): Promise<readonly HostKeyOffer[]>
  /** Records the key the person approved. Only a key that was just offered can be trusted. */
  trustHostKey(offer: HostKeyOffer): void
  isTrusted(target: Pick<SshTarget, 'host' | 'port'>): boolean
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
  /** Which of the known harnesses are installed on the machine, and where (found by Adea, never by a caller). */
  harnesses(name: string): Promise<readonly MachineHarness[]>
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
}

type CoreMachineView = Readonly<{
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
    state: view.state,
    ...(view.why ? { why: view.why } : {}),
    version: view.version,
    temporary: view.temporary ?? false,
    ...(view.since_ms != null ? { sinceMs: view.since_ms } : {}),
  }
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
    if (code) throw new MachineError(code, error.message)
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
  /** The Core binary and environment of this host, for the one step the API lacks: installing Core there. */
}): Machines {
  const { core } = input
  if (!SAFE_PATH.test(input.knownHostsPath))
    throw new MachineError(
      'invalid_target',
      'the known_hosts path must be absolute and free of spaces'
    )
  const scan = input.keyscan ?? runKeyScan

  function entries(): string[] {
    if (!existsSync(input.knownHostsPath)) return []
    return readFileSync(input.knownHostsPath, 'utf8')
      .split('\n')
      .filter((line) => line.trim() !== '')
  }

  function viaCommand(target: ReturnType<typeof checkedTarget>): string {
    return [
      'ssh',
      '-p',
      String(target.port),
      ...(target.identityFile ? ['-i', target.identityFile, '-o', 'IdentitiesOnly=yes'] : []),
      '-o',
      `UserKnownHostsFile=${input.knownHostsPath}`,
      '-o',
      'StrictHostKeyChecking=yes',
      '-o',
      'BatchMode=yes',
      '-o',
      'ConnectTimeout=10',
      '-o',
      'ServerAliveInterval=15',
      '-o',
      'ServerAliveCountMax=3',
      `${target.user}@${target.host}`,
    ].join(' ')
  }

  async function request<T>(method: string, params: Record<string, unknown>): Promise<T> {
    await core.ready
    try {
      return await core.connection().request<T>(method, params)
    } catch (error) {
      return mapped(error)
    }
  }

  const machines: Machines = {
    async scanHostKeys(target) {
      const host = target.host
      const port = target.port ?? 22
      if (!HOSTNAME.test(host) && !IPV6.test(host))
        invalid('the host must be a hostname or an IP address')
      const output = await scan({ host, port })
      const offers = parseKeyScan(output, host, port)
      if (offers.length === 0)
        throw new MachineError('host_key_scan_failed', `${host}:${port} presented no host key`)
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

    isTrusted(target) {
      const prefix = `${knownHostsHost(target.host, target.port ?? 22)} `
      return entries().some((line) => line.startsWith(prefix))
    },

    async add(target, options = {}) {
      const checked = checkedTarget(target)
      if (!machines.isTrusted(checked))
        throw new MachineError(
          'host_key_untrusted',
          `the host key of ${checked.host}:${checked.port} has not been approved`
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

    async harnesses(name) {
      const result = await machines.exec(name, {
        argv: ['/bin/sh', '-c', HARNESS_SCRIPT, 'sh'],
        timeoutSeconds: 20,
      })
      if (result.code !== 0)
        throw new MachineError(
          'unreachable',
          `could not look for harnesses on ${name} (${result.stderr.trim() || result.code})`
        )
      const found = new Map<string, string>()
      for (const line of result.stdout.split('\n')) {
        const match = /^F (\S+) (\/.*)$/.exec(line)
        // Only an absolute path of plain characters is ever run later.
        if (match && !found.has(match[1]!) && isPlainPath(match[2]!))
          found.set(match[1]!, match[2]!)
      }
      return HARNESS_FAMILIES.map((family) => ({ family, path: found.get(family) ?? null }))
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
  }
  return machines
}
