// Setting Adea up on an SSH machine, and managing it, over the SSH connection Adea already has
// (adea#331): no agent runs there for this. Each step is one `machine.exec` through Core, with a
// fixed argv. Nothing a renderer sends becomes part of a command line: the install kind and the
// listen scope are picked from fixed tables, the machine is named by its Core name, and the one
// value the person types (the sign-in return link) goes to `adea login --finish` on stdin.
//
// The machine's SSH entry is never removed: once Adea runs there, it is the same machine's
// management link (start, stop, restart, update, logs), and the directory shows both routes on
// one row.
import {
  MACHINE_ADEA_ACTIONS,
  type MachineAdeaAction,
  type MachineAdeaConnect,
  type MachineAdeaInstall,
  type MachineAdeaService,
  type MachineAdeaStep,
  type MachineAdeaStepName,
} from '../../../../../packages/types/src/dev-runtime'
import { parseDirectPairInvite } from '../../../../../packages/types/src/direct-pair'
import type { DirectMachine } from '../../../../../packages/types/src/dev-runtime'
import { CoreError } from './connection'
import type { Machines } from './machines'

export type MachineAdeaErrorCode =
  | 'unsupported'
  | 'not_installed'
  | 'needs_update'
  | 'failed'
  | 'busy'
  | 'invalid'

export class MachineAdeaError extends Error {
  readonly code: MachineAdeaErrorCode
  constructor(code: MachineAdeaErrorCode, message: string) {
    super(message)
    this.name = 'MachineAdeaError'
    this.code = code
  }
}

// Built, not written out: the official installer, the same one the install page gives.
const INSTALLER_URL = ['https', '//adea.dev/install.sh'].join(':')
const WINDOWS_INSTALLER_URL = ['https', '//adea.dev/install.ps1'].join(':')
const INSTALL_TIMEOUT_SECONDS = 600

/** Prints platform information and the installed Adea version, when available. */
export const CHECK_SCRIPT = `
os=$(uname -s 2>/dev/null || echo unknown)
printf 'OS %s\\n' "$os"
printf 'ARCH %s\\n' "$(uname -m 2>/dev/null || true)"
a=$(command -v adea 2>/dev/null || true)
if [ -z "$a" ] && [ -x "$HOME/.local/bin/adea" ]; then a="$HOME/.local/bin/adea"; fi
if [ -n "$a" ]; then
  printf 'ADEA %s\\n' "$a"
  printf 'VERSION %s\\n' "$("$a" --version 2>/dev/null | head -n 1)"
fi
`

/**
 * Downloads the official installer to a temporary file and runs it for \`$1\` (server or desktop),
 * so a cut download never runs half a script. The kind is checked here too.
 */
export const INSTALL_SCRIPT = `
set -eu
case "$1" in server|desktop) ;; *) echo "unknown install kind" >&2; exit 2 ;; esac
f=$(mktemp "\${TMPDIR:-/tmp}/adea-install.XXXXXX")
trap 'rm -f "$f"' EXIT
if command -v curl >/dev/null 2>&1; then curl -fsSL ${INSTALLER_URL} -o "$f"
elif command -v wget >/dev/null 2>&1; then wget -qO "$f" ${INSTALLER_URL}
else echo "curl or wget is needed to install Adea" >&2; exit 3; fi
ADEA_INSTALL="$1" ADEA_NO_LAUNCH=1 sh "$f"
`

/** Runs the installed \`adea\` with the arguments after the script, wherever the installer put it. */
export const RUN_ADEA_SCRIPT = `
a=$(command -v adea 2>/dev/null || true)
if [ -z "$a" ] && [ -x "$HOME/.local/bin/adea" ]; then a="$HOME/.local/bin/adea"; fi
if [ -z "$a" ]; then echo "adea is not installed" >&2; exit 127; fi
exec "$a" "$@"
`

/** The argv that runs \`adea <args>\` there; each argument is its own word, never parsed by a shell. */
function adeaArgv(args: readonly string[]): readonly string[] {
  return ['/bin/sh', '-c', RUN_ADEA_SCRIPT, 'sh', ...args]
}

const WINDOWS_ADEA = String.raw`
$cliHome = if ($env:ADEA_CLI_HOME) { $env:ADEA_CLI_HOME } else {
  Join-Path $env:LOCALAPPDATA 'Programs\adea-cli'
}
$launcher = Join-Path $cliHome 'bin\adea.cmd'
if (-not (Test-Path -LiteralPath $launcher -PathType Leaf)) {
  $launcher = (Get-Command adea.cmd -CommandType Application -ErrorAction SilentlyContinue).Source
}
`

const WINDOWS_CHECK = `
Write-Output 'OS Windows'
$arch = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else {
  $env:PROCESSOR_ARCHITECTURE
}
Write-Output "ARCH $arch"
${WINDOWS_ADEA}
if ($launcher) {
  Write-Output "ADEA $launcher"
  $version = & $launcher --version
  if ($LASTEXITCODE -eq 0) { Write-Output "VERSION $version" }
}
exit 0
`

const WINDOWS_INSTALL = `
$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$env:ADEA_INSTALL = 'server'
if (-not (Test-Path (Join-Path $env:SystemRoot 'System32/tar.exe'))) {
  throw 'Adea Server requires Windows tar.exe (Windows 10 version 1803 or later).'
}
$installer = (Invoke-WebRequest -UseBasicParsing -Uri '${WINDOWS_INSTALLER_URL}').Content
& ([ScriptBlock]::Create($installer))
`

function powershellArgv(script: string): readonly string[] {
  return [
    'powershell.exe',
    '-NoProfile',
    '-NonInteractive',
    '-EncodedCommand',
    Buffer.from(script, 'utf16le').toString('base64'),
  ]
}

function windowsAdeaArgv(args: readonly string[], hasInput: boolean): readonly string[] {
  // Only command words, options and a validated workspace UUID reach the Windows command shim.
  if (!args.every((arg) => /^[a-z0-9=-]+$/i.test(arg)))
    throw new MachineAdeaError('invalid', 'unsupported Windows Adea command argument')
  return powershellArgv(`
${WINDOWS_ADEA}
if (-not $launcher) { exit 127 }
$cliArgs = @(${args.map((arg) => `'${arg}'`).join(', ')})
${hasInput ? '[Console]::In.ReadToEnd() | ' : ''}& $launcher @cliArgs
exit $LASTEXITCODE
`)
}

export type MachineCheck = Readonly<{
  os: 'linux' | 'macos' | 'windows' | 'other'
  arch?: string
  adea?: string
  version?: string
}>

export function parseCheck(stdout: string): MachineCheck {
  let os: MachineCheck['os'] = 'other'
  let arch: string | undefined
  let adea: string | undefined
  let version: string | undefined
  for (const line of stdout.split('\n')) {
    if (line.startsWith('OS ')) {
      const name = line.slice(3).trim()
      if (name === 'Linux') os = 'linux'
      if (name === 'Darwin') os = 'macos'
      if (name === 'Windows') os = 'windows'
    } else if (line.startsWith('ARCH ')) {
      const name = line.slice(5).trim().toLowerCase()
      if (/^[a-z0-9_]{1,32}$/.test(name)) arch = name
    } else if (line.startsWith('ADEA ')) adea = line.slice(5).trim() || undefined
    else if (line.startsWith('VERSION ')) {
      const found = /\d+\.\d+\.\d+[0-9A-Za-z.+-]*/.exec(line.slice(8))
      version = found?.[0]
    }
  }
  return {
    os,
    ...(arch ? { arch } : {}),
    ...(adea ? { adea } : {}),
    ...(version ? { version } : {}),
  }
}

/** The first line of `adea pair`'s output that is a pairing invite. */
export function pairInviteFrom(stdout: string): string | undefined {
  return stdout
    .split('\n')
    .map((line) => line.trim())
    .find((line) => parseDirectPairInvite(line) !== null)
}

/** The return link the person copies from the sign-in page; one line, nothing else. */
const RETURN_LINK = /^adea(?:-dev)?:\/\/auth\/callback\?[!-~]{1,4000}$/

export function isReturnLink(value: string): boolean {
  return RETURN_LINK.test(value)
}

/** The sign-in page `adea login --begin` names; only an authorize URL is passed on. */
export function authorizeUrlFrom(stdout: string): string | undefined {
  for (const line of stdout.split('\n')) {
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      continue
    }
    const url = (parsed as { authorizeUrl?: unknown } | null)?.authorizeUrl
    if (typeof url !== 'string') continue
    try {
      const target = new URL(url)
      const local = target.hostname === 'localhost' || target.hostname === '127.0.0.1'
      if (target.protocol !== 'https:' && !(local && target.protocol === 'http:')) continue
      if (target.pathname !== '/api/auth/desktop/authorize') continue
      return target.toString()
    } catch {
      continue
    }
  }
  return undefined
}

type Status = Readonly<{ version?: string; running: boolean }>

export function parseStatus(stdout: string): Status | undefined {
  for (const line of stdout.split('\n')) {
    try {
      const parsed = JSON.parse(line) as { version?: unknown; serve?: unknown }
      if (typeof parsed !== 'object' || parsed === null || typeof parsed.serve !== 'string')
        continue
      return {
        ...(typeof parsed.version === 'string' && parsed.version.length <= 64
          ? { version: parsed.version }
          : {}),
        running: parsed.serve !== 'not running',
      }
    } catch {
      continue
    }
  }
  return undefined
}

/** The last line a failed command wrote, short enough to show. */
function reasonOf(result: Readonly<{ stderr: string; stdout: string; code: number | null }>) {
  const lines = `${result.stderr}\n${result.stdout}`
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
  const last = lines.at(-1) ?? `exit ${result.code ?? 'signal'}`
  return last.length > 300 ? `${last.slice(0, 297)}...` : last
}

/** A CLI older than the subcommand answers with usage: Update Adea is the fix. */
function usageRefusal(result: Readonly<{ stderr: string; code: number | null }>) {
  return result.code === 2 && /has no --|unknown command|adea service install\|/.test(result.stderr)
}

type SetupInput = Readonly<{
  machine: string
  step: MachineAdeaStepName
  install?: MachineAdeaInstall
  connect?: MachineAdeaConnect
  listen?: 'tailscale' | 'lan'
  returnLink?: string
}>

export type MachineAdea = {
  setup(input: SetupInput): Promise<MachineAdeaStep>
  service(machine: string, action: MachineAdeaAction): Promise<MachineAdeaService>
}

const UNSUPPORTED =
  'SSH setup requires Linux, macOS, or Windows x64 with PowerShell. Install Adea on the machine manually.'

function cannotStart(error: unknown, program: string) {
  return (
    error instanceof CoreError &&
    error.kind === 'spawn_failed' &&
    error.message.startsWith(`cannot start ${program}:`)
  )
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

export function createMachineAdea(input: {
  machines: Pick<Machines, 'exec' | 'list'>
  /** Completes a direct pairing from this computer; without it Direct pair is unavailable. */
  pair?: (invite: string, name: string) => Promise<DirectMachine>
  linkHostKey?: (coreId: string, hostKeySha256: string) => void
  /** The workspace this computer serves: a machine signed in through Adea Connect serves it too. */
  workspaceId?: string
  sleep?: (ms: number) => Promise<void>
}): MachineAdea {
  const sleep = input.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  const busy = new Set<string>()
  const checkByMachine = new Map<string, MachineCheck>()

  const exec = (machine: string, argv: readonly string[], timeoutSeconds: number, stdin?: string) =>
    input.machines.exec(machine, {
      argv,
      timeoutSeconds,
      ...(stdin !== undefined ? { input: stdin } : {}),
    })

  const checkedCoreIds = new Map<string, string>()
  const known = async (machine: string) => {
    const entry = (await input.machines.list()).find((candidate) => candidate.name === machine)
    if (!entry) {
      checkedCoreIds.delete(machine)
      checkByMachine.delete(machine)
      throw new MachineAdeaError('invalid', `no SSH machine named ${machine}`)
    }
    const checkedCoreId = checkedCoreIds.get(machine)
    if (entry.coreId && checkedCoreId && entry.coreId !== checkedCoreId) {
      checkedCoreIds.delete(machine)
      checkByMachine.delete(machine)
      throw new MachineAdeaError('invalid', 'The SSH host changed. Verify it and reopen setup.')
    }
    if (entry.coreId) checkedCoreIds.set(machine, entry.coreId)
  }

  const connectedCoreId = async (machine: string): Promise<string | undefined> =>
    (await input.machines.list().catch(() => [])).find(
      (entry) => entry.name === machine && entry.state === 'connected'
    )?.coreId

  const check = async (machine: string): Promise<MachineCheck> => {
    const posix = await exec(machine, ['/bin/sh', '-c', CHECK_SCRIPT, 'sh'], 20).catch(
      (error: unknown) => {
        if (cannotStart(error, '/bin/sh')) return undefined
        throw error
      }
    )
    const probeWindows = !posix || posix.code === 126 || posix.code === 127
    const result = probeWindows
      ? await exec(machine, powershellArgv(WINDOWS_CHECK), 20).catch((error: unknown) => {
          if (cannotStart(error, 'powershell.exe'))
            throw new MachineAdeaError('unsupported', UNSUPPORTED)
          throw error
        })
      : posix
    if (result.code === 126 || result.code === 127)
      throw new MachineAdeaError('unsupported', UNSUPPORTED)
    if (result.code !== 0) throw new MachineAdeaError('failed', reasonOf(result))
    const found = parseCheck(result.stdout)
    if (found.os === 'other' || (found.os === 'windows' && found.arch !== 'amd64'))
      throw new MachineAdeaError('unsupported', UNSUPPORTED)
    checkByMachine.set(machine, found)
    return found
  }

  const platform = async (machine: string) => checkByMachine.get(machine) ?? (await check(machine))

  /** On Linux a headless machine has no keychain to answer a service: the file store is used. */
  const storeArgs = async (machine: string): Promise<string[]> =>
    (await platform(machine)).os === 'linux' ? ['--secret-store', 'file'] : []

  const adea = async (
    machine: string,
    args: readonly string[],
    timeoutSeconds = 60,
    stdin?: string
  ) => {
    const { os } = await platform(machine)
    const argv = os === 'windows' ? windowsAdeaArgv(args, stdin !== undefined) : adeaArgv(args)
    const result = await exec(machine, argv, timeoutSeconds, stdin)
    if (result.code === 127)
      throw new MachineAdeaError('not_installed', `Adea is not installed on ${machine}`)
    if (usageRefusal(result))
      throw new MachineAdeaError('needs_update', `Update Adea on ${machine} first`)
    return result
  }

  const must = async (
    machine: string,
    args: readonly string[],
    timeoutSeconds = 60,
    stdin?: string
  ) => {
    const result = await adea(machine, args, timeoutSeconds, stdin)
    if (result.code !== 0)
      throw new MachineAdeaError(
        'failed',
        stdin === undefined ? reasonOf(result) : 'Adea sign-in did not finish. Start sign-in again.'
      )
    return result
  }

  const status = async (machine: string): Promise<Status & { installed: boolean }> => {
    try {
      const result = await adea(machine, [...(await storeArgs(machine)), 'status', '--json'], 30)
      const parsed = result.code === 0 ? parseStatus(result.stdout) : undefined
      if (!parsed) throw new MachineAdeaError('failed', reasonOf(result))
      return { ...parsed, installed: true }
    } catch (error) {
      if (error instanceof MachineAdeaError && error.code === 'not_installed')
        return { installed: false, running: false }
      throw error
    }
  }

  const steps: Record<
    MachineAdeaStepName,
    (setup: SetupInput) => Promise<Omit<MachineAdeaStep, 'machine' | 'step'>>
  > = {
    async check({ machine }) {
      const found = await check(machine)
      return {
        os: found.os,
        ...(found.arch ? { arch: found.arch } : {}),
        ...(found.version ? { version: found.version } : {}),
      }
    },

    async install({ machine, install }) {
      if (install !== 'server' && install !== 'desktop')
        throw new MachineAdeaError('invalid', 'choose Adea Server or Adea Desktop')
      const { os } = await platform(machine)
      if (os === 'windows' && install === 'desktop')
        throw new MachineAdeaError(
          'unsupported',
          'SSH can install Adea Server on Windows. Open the Adea Desktop installer on the machine to install the app.'
        )
      const argv =
        os === 'windows'
          ? powershellArgv(WINDOWS_INSTALL)
          : ['/bin/sh', '-c', INSTALL_SCRIPT, 'sh', install]
      const result = await exec(machine, argv, INSTALL_TIMEOUT_SECONDS)
      if (result.timedOut) throw new MachineAdeaError('failed', 'the installer took too long')
      if (result.code !== 0) throw new MachineAdeaError('failed', reasonOf(result))
      const found = await check(machine)
      if (install === 'desktop')
        return {
          ...(found.version ? { version: found.version } : {}),
          note: `Open Adea on ${machine} to finish.`,
        }
      if (!found.adea) throw new MachineAdeaError('failed', 'the installer did not install adea')
      return found.version ? { version: found.version } : {}
    },

    async signIn({ machine }) {
      const result = await must(machine, [...(await storeArgs(machine)), 'login', '--begin'])
      const authorizeUrl = authorizeUrlFrom(result.stdout)
      if (!authorizeUrl)
        throw new MachineAdeaError('failed', 'adea login did not name a sign-in page')
      return { authorizeUrl }
    },

    async signInFinish({ machine, returnLink }) {
      if (returnLink === undefined || !isReturnLink(returnLink.trim()))
        throw new MachineAdeaError('invalid', 'paste the link the sign-in page shows')
      const store = await storeArgs(machine)
      await must(machine, [...store, 'login', '--finish'], 60, `${returnLink.trim()}\n`)
      if (input.workspaceId && UUID.test(input.workspaceId))
        await must(machine, [...store, 'workspace', 'use', input.workspaceId])
      return {}
    },

    async service({ machine, connect, listen, install }) {
      if (connect !== 'account' && connect !== 'direct')
        throw new MachineAdeaError('invalid', 'choose Adea Connect or Direct pair')
      const directFlags =
        connect === 'direct'
          ? [
              listen === 'lan' ? '--listen=lan' : '--listen',
              ...(install === 'server' ? ['--dev-runtime'] : []),
            ]
          : []
      await must(
        machine,
        [...(await storeArgs(machine)), 'service', 'install', ...directFlags],
        120
      )
      // A Linux user unit starts at boot only while the user lingers; a refusal only adds a note.
      const { os } = await platform(machine)
      if (os === 'linux') {
        const linger = await exec(machine, ['loginctl', 'enable-linger'], 30).catch(() => undefined)
        if (!linger || linger.code !== 0)
          return { note: `To start at boot, run sudo loginctl enable-linger on ${machine}.` }
      }
      const approval =
        connect === 'account' ? `Approve ${machine} in Your machines when it asks.` : ''
      const logon =
        os === 'windows' ? 'The Windows service runs while your Windows user is signed in.' : ''
      const note = [approval, logon].filter(Boolean).join(' ')
      return note ? { note } : {}
    },

    async pair({ machine }) {
      if (!input.pair)
        throw new MachineAdeaError('unsupported', 'Direct pair is not available here')
      // The service may still be starting its listener: ask again for up to half a minute.
      let invite: string | undefined
      let pairedCoreId: string | undefined
      let reason = 'adea pair did not give a code'
      for (let attempt = 0; attempt < 10 && !invite; attempt += 1) {
        if (attempt > 0) await sleep(3_000)
        const before = input.linkHostKey ? await connectedCoreId(machine) : undefined
        const result = await adea(machine, [...(await storeArgs(machine)), 'pair'], 30)
        invite = result.code === 0 && !result.truncated ? pairInviteFrom(result.stdout) : undefined
        if (!invite) reason = reasonOf(result)
        else if (before !== undefined) {
          if (before !== (await connectedCoreId(machine)))
            throw new MachineAdeaError(
              'failed',
              'The SSH host changed during pairing. Reconnect before pairing again.'
            )
          pairedCoreId = before
        }
      }
      if (!invite) throw new MachineAdeaError('failed', reason)
      // The code goes from that machine's output straight to the pairing here, never to a window.
      const paired = await input.pair(invite, machine)
      if (pairedCoreId && paired.adeaHostKeySha256)
        input.linkHostKey?.(pairedCoreId, paired.adeaHostKeySha256)
      return { directId: paired.id }
    },
  }

  async function changeMachine<T>(machine: string, run: () => Promise<T>): Promise<T> {
    if (busy.has(machine))
      throw new MachineAdeaError(
        'busy',
        `Another Adea setup or service change is running on ${machine}`
      )
    busy.add(machine)
    try {
      return await run()
    } finally {
      busy.delete(machine)
    }
  }

  return {
    setup(setup) {
      return changeMachine(setup.machine, async () => {
        await known(setup.machine)
        const done = await steps[setup.step](setup)
        return { machine: setup.machine, step: setup.step, ...done }
      })
    },

    async service(machine, action) {
      if (!(MACHINE_ADEA_ACTIONS as readonly string[]).includes(action))
        throw new MachineAdeaError('invalid', 'unknown action')
      const operate = async () => {
        await known(machine)
        const store = await storeArgs(machine)
        let lines: readonly string[] | undefined
        if (action === 'start' || action === 'stop' || action === 'restart')
          await must(machine, [...store, 'service', action])
        else if (action === 'update') {
          await must(machine, [...store, 'update'], 300)
          // The unit runs the new release from its next start.
          const restarted = await adea(machine, [...store, 'service', 'restart'])
          if (restarted.code !== 0 && !/not installed/.test(restarted.stderr))
            throw new MachineAdeaError('failed', reasonOf(restarted))
        } else if (action === 'logs') {
          const result = await must(machine, [...store, 'service', 'logs', '--lines', '200'])
          lines = result.stdout
            .split('\n')
            .slice(0, 5000)
            .map((line) => (line.length > 4096 ? line.slice(0, 4096) : line))
          if (lines.at(-1) === '') lines = lines.slice(0, -1)
        }
        const now = await status(machine)
        return {
          machine,
          action,
          installed: now.installed,
          running: now.running,
          ...(now.version ? { version: now.version } : {}),
          ...(lines ? { lines } : {}),
        }
      }
      return action === 'status' || action === 'logs' ? operate() : changeMachine(machine, operate)
    },
  }
}
