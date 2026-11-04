// The Windows counterpart of launch-credential.ts: a harness account's credential reaches one
// PTY child without touching Herdr Core's argv, environment or state (Core persists a terminal's
// launch environment in its state directory, so a secret in `env` would be written to disk).
//
// Windows has no mkfifo. The handoff is a single-use named pipe whose DACL grants only the current
// user, served by a short-lived PowerShell helper that Adea starts and feeds over its own anonymous
// stdin pipe. The terminal's child is a PowerShell launcher that connects to the pipe, reads the
// secret, sets it in its own process environment, drops it, and runs the harness. The secret
// travels only through the helper's stdin, the pipe and the launcher's process memory; both scripts
// reach PowerShell as -EncodedCommand text that contains no secret.
//
// What the cloud tests prove is the construction: the scripts carry no secret, every interpolated
// value is validated or quoted, the secret goes to the helper once and only over stdin, and every
// failure path ends the helper and refuses. The ACL itself only exists on Windows, so a real
// Windows run is a release check (docs/specs/dev-runtime.md "Windows credential handoff").
import { spawn as nodeSpawn, type ChildProcessByStdio } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import type { Readable, Writable } from 'node:stream'

import type { CredentialLaunch } from './launch-credential'

const ENV_KEY = /^[A-Z][A-Z0-9_]{0,63}$/
const PIPE_NAME = /^adea-launch-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const DEFAULT_TIMEOUT_MS = 10_000

/** The five characters PowerShell treats as a single quote inside a single-quoted string. */
const POWERSHELL_QUOTES = /['\u2018\u2019\u201A\u201B]/g

/** Windows PowerShell 5.1 ships with every supported Windows; the full path avoids a PATH search. */
export function defaultPowerShell(env: Readonly<Record<string, string | undefined>>): string {
  const root = env.SystemRoot ?? env.windir ?? 'C:\\Windows'
  return `${root}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`
}

/** A PowerShell single-quoted literal for `value`; control characters have no honest spelling. */
export function powershellLiteral(value: string): string {
  // oxlint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(value)) throw new Error('the value has a control character')
  return `'${value.replace(POWERSHELL_QUOTES, (quote) => quote + quote)}'`
}

/** The text of `-EncodedCommand`: the script as base64 of UTF-16LE. */
export function encodePowerShell(script: string): string {
  return Buffer.from(script, 'utf16le').toString('base64')
}

export function newPipeName(): string {
  return `adea-launch-${randomUUID()}`
}

/**
 * Runs in the helper Adea starts. Creates the pipe first (a name already taken, or any ACL error,
 * ends it before the secret is sent), says `ready`, then takes the secret from stdin as one base64
 * line and hands it to the first client, once.
 */
export function serverScript(pipeName: string): string {
  if (!PIPE_NAME.test(pipeName)) throw new Error('the pipe name is not valid')
  return [
    `$ErrorActionPreference = 'Stop'`,
    `$name = ${powershellLiteral(pipeName)}`,
    `$windows = ($PSVersionTable.PSEdition -ne 'Core') -or [bool]$IsWindows`,
    `if ($windows) {`,
    `  $me = [System.Security.Principal.WindowsIdentity]::GetCurrent().User`,
    `  $acl = New-Object System.IO.Pipes.PipeSecurity`,
    `  $acl.AddAccessRule((New-Object System.IO.Pipes.PipeAccessRule($me, 'FullControl', 'Allow')))`,
    `  if ('System.IO.Pipes.NamedPipeServerStreamAcl' -as [type]) {`,
    `    $pipe = [System.IO.Pipes.NamedPipeServerStreamAcl]::Create($name, 'Out', 1, 'Byte', 'None', 0, 0, $acl)`,
    `  } else {`,
    `    $pipe = New-Object System.IO.Pipes.NamedPipeServerStream($name, 'Out', 1, 'Byte', 'None', 0, 0, $acl)`,
    `  }`,
    `} else {`,
    `  $pipe = New-Object System.IO.Pipes.NamedPipeServerStream($name, 'Out', 1, 'Byte', 'CurrentUserOnly')`,
    `}`,
    `[Console]::Out.WriteLine('ready')`,
    `[Console]::Out.Flush()`,
    `try {`,
    `  $line = [Console]::In.ReadLine()`,
    `  if ([string]::IsNullOrEmpty($line)) { exit 1 }`,
    `  $pipe.WaitForConnection()`,
    '  $bytes = [System.Text.Encoding]::ASCII.GetBytes($line + "`n")',
    `  $pipe.Write($bytes, 0, $bytes.Length)`,
    `  $pipe.Flush()`,
    `  if ($windows) { $pipe.WaitForPipeDrain() }`,
    `} finally {`,
    `  $pipe.Dispose()`,
    `}`,
  ].join('\n')
}

/**
 * Runs as the terminal's child: reads the secret from the pipe, sets it in this process only,
 * drops it, and runs the harness with the PTY's console. Exits 1 without running the harness when
 * the secret does not arrive.
 */
export function launcherScript(input: {
  pipeName: string
  envKey: string
  executable: string
  args?: readonly string[]
}): string {
  if (!PIPE_NAME.test(input.pipeName)) throw new Error('the pipe name is not valid')
  if (!ENV_KEY.test(input.envKey)) throw new Error('the credential environment key is not valid')
  return [
    `$ErrorActionPreference = 'Stop'`,
    `$client = New-Object System.IO.Pipes.NamedPipeClientStream('.', ${powershellLiteral(input.pipeName)}, 'In')`,
    `try {`,
    `  $client.Connect(${DEFAULT_TIMEOUT_MS})`,
    `  $reader = New-Object System.IO.StreamReader($client, [System.Text.Encoding]::ASCII)`,
    `  $line = $reader.ReadLine()`,
    `} catch {`,
    `  exit 1`,
    `} finally {`,
    `  $client.Dispose()`,
    `}`,
    `if ([string]::IsNullOrEmpty($line)) { exit 1 }`,
    `$value = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($line))`,
    `$line = $null`,
    `[Environment]::SetEnvironmentVariable(${powershellLiteral(input.envKey)}, $value, 'Process')`,
    `$value = $null`,
    `$ErrorActionPreference = 'Continue'`,
    `& ${[input.executable, ...(input.args ?? [])].map(powershellLiteral).join(' ')}`,
    `exit $LASTEXITCODE`,
  ].join('\n')
}

type HelperProcess = ChildProcessByStdio<Writable, Readable, null>
type SpawnHelper = (command: string, args: readonly string[]) => HelperProcess

const POWERSHELL_FLAGS = ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand'] as const

export async function prepareWindowsCredentialLaunch(input: {
  envKey: string
  executable: string
  args?: readonly string[]
  /** PowerShell to run both scripts with; Windows PowerShell 5.1 by default. */
  powershell?: string
  timeoutMs?: number
  spawnHelper?: SpawnHelper
}): Promise<CredentialLaunch> {
  const powershell = input.powershell ?? defaultPowerShell(process.env)
  const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const pipeName = newPipeName()
  const launcher = encodePowerShell(
    launcherScript({
      pipeName,
      envKey: input.envKey,
      executable: input.executable,
      ...(input.args ? { args: input.args } : {}),
    })
  )
  const server = encodePowerShell(serverScript(pipeName))
  const spawnHelper: SpawnHelper =
    input.spawnHelper ??
    ((command, args) =>
      nodeSpawn(command, [...args], {
        stdio: ['pipe', 'pipe', 'ignore'],
        windowsHide: true,
      }) as HelperProcess)

  const helper = spawnHelper(powershell, [...POWERSHELL_FLAGS, server])
  let exited: number | null | undefined
  const waiters = new Set<() => void>()
  helper.once('exit', (code) => {
    exited = code
    for (const wake of waiters) wake()
  })
  // An error event (the shell is missing) must not become an uncaught exception.
  helper.on('error', () => {
    exited = exited ?? -1
    for (const wake of waiters) wake()
  })
  helper.stdin.on('error', () => undefined)
  const stop = () => {
    if (exited === undefined) helper.kill()
  }

  // The pipe exists, with its ACL, once the helper has said so.
  try {
    await new Promise<void>((resolve, reject) => {
      let buffered = ''
      const fail = () => reject(new Error('could not create the credential pipe'))
      const timer = setTimeout(fail, timeoutMs)
      const finish = (settle: () => void) => {
        clearTimeout(timer)
        waiters.delete(onExit)
        helper.stdout.off('data', onData)
        settle()
      }
      const onData = (chunk: Buffer | string) => {
        buffered += chunk.toString()
        if (buffered.includes('ready')) finish(resolve)
      }
      const onExit = () => finish(fail)
      waiters.add(onExit)
      helper.stdout.on('data', onData)
      if (exited !== undefined) onExit()
    })
  } catch (error) {
    stop()
    throw error
  }

  return {
    argv: [powershell, ...POWERSHELL_FLAGS, launcher],
    async deliver(secret) {
      // One base64 line: no encoding of the console or the pipe can alter it.
      const line = `${Buffer.from(secret, 'utf8').toString('base64')}\n`
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        await new Promise<void>((resolve, reject) => {
          timer = setTimeout(() => {
            stop()
            reject(new Error('the harness launcher did not read its credential'))
          }, timeoutMs)
          const onExit = () => {
            waiters.delete(onExit)
            if (exited === 0) resolve()
            else reject(new Error('the harness launcher did not read its credential'))
          }
          waiters.add(onExit)
          helper.stdin.end(line)
          if (exited !== undefined) onExit()
        })
      } finally {
        if (timer) clearTimeout(timer)
        stop()
      }
    },
    discard: stop,
  }
}
