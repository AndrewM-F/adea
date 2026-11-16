// Windows has no POSIX ps or observable process group. Query one Win32_Process
// row for PID, creation time and executable path; never substitute the command
// we intended to launch, a process name, or PID alone for observed identity.
import { win32 } from 'node:path'

import { captureOutput } from './capture'
import type { CurrentProcessIdentity } from './supervisor'

export function parseWindowsProcessIdentity(
  stdout: string,
  pid: number
): CurrentProcessIdentity | null {
  try {
    const row: unknown = JSON.parse(stdout.trim())
    if (!row || typeof row !== 'object' || Array.isArray(row)) return null
    const { processId, startTicks, executablePath } = row as Record<string, unknown>
    if (
      processId !== pid ||
      typeof startTicks !== 'string' ||
      !/^[1-9]\d{0,18}$/.test(startTicks) ||
      typeof executablePath !== 'string' ||
      !/^(?:[A-Za-z]:\\|\\\\[^\\]+\\[^\\]+\\)/.test(executablePath) ||
      /[\0\r\n]/.test(executablePath)
    )
      return null
    return { pid, pidStartIdentity: `win32:${startTicks}`, executableIdentity: executablePath }
  } catch {
    return null
  }
}

export async function observeWindowsProcessIdentity(
  pid: number
): Promise<CurrentProcessIdentity | null> {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0xffffffff)
    throw new Error('invalid Windows process ID')
  const systemRoot = process.env.SystemRoot ?? process.env.SYSTEMROOT
  if (!systemRoot || !/^[A-Za-z]:\\/.test(systemRoot))
    throw new Error('Windows process identity requires an absolute SystemRoot')
  // Only the validated numeric PID enters the fixed script. No caller path or
  // command is interpolated. Explicit UTF-8 preserves non-ASCII install paths.
  const script = [
    "$ErrorActionPreference = 'Stop'",
    '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
    `$p = Get-CimInstance -ClassName Win32_Process -Filter 'ProcessId = ${pid}'`,
    "if ($null -eq $p) { [Console]::Write('null'); exit 0 }",
    'if ($null -eq $p.CreationDate -or [string]::IsNullOrWhiteSpace($p.ExecutablePath)) { exit 1 }',
    '@{ processId = [long]$p.ProcessId; startTicks = $p.CreationDate.ToUniversalTime().Ticks.ToString([System.Globalization.CultureInfo]::InvariantCulture); executablePath = $p.ExecutablePath } | ConvertTo-Json -Compress',
  ].join('; ')
  try {
    const result = await captureOutput(
      [
        win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        script,
      ],
      { timeoutMs: 2_000, maxBytes: 64 * 1024, windowsHide: true }
    )
    if (result.exitCode !== 0) throw new Error('Windows process identity query failed')
    const stdout = result.stdout.toString().trim()
    if (stdout === 'null') return null
    const identity = parseWindowsProcessIdentity(stdout, pid)
    if (!identity) throw new Error('Windows process identity response is invalid')
    return identity
  } catch (error) {
    // The supervisor treats null as observed exit. Query failures must not
    // retire the launch record or authorize spawning a duplicate process.
    throw new Error('Windows process identity is unavailable', { cause: error })
  }
}
