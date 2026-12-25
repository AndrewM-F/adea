// Installs/refreshes a lightweight `~/.local/bin/adea-dev` executable shim when Adea (Dev) starts,
// so any agent or harness in any working directory can run `adea-dev <cmd>` or `adea-dev mcp`
// without needing to be inside the Adea repo checkout.
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { isolatedBunArgs } from '../isolated-bun'

export const DEV_CONTROL_CLI_ENV = 'ADEA_DEV_CLI'

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`
}

function defaultDevShimPath(home: string = homedir()): string {
  return join(home, '.local', 'bin', 'adea-dev')
}

export function buildDevShimScript(input: {
  bunPath: string
  checkout: string
  socketPath: string
}): string {
  const entry = join(input.checkout, 'apps', 'desktop', 'shell', 'src', 'cli', 'dev-control-bin.ts')
  return [
    '#!/bin/sh',
    '# Managed by Adea (Dev) control plane. Rewritten on launch.',
    `export ADEA_DEV_CONTROL_SOCKET="\${ADEA_DEV_CONTROL_SOCKET:-${input.socketPath}}"`,
    `exec ${shellQuote(input.bunPath)} ${isolatedBunArgs('/dev/null').join(' ')} ${shellQuote(entry)} "$@"`,
    '',
  ].join('\n')
}

/**
 * Writes `~/.local/bin/adea-dev` (mode 0755) if missing or stale. Best-effort: never throws.
 */
export function ensureDevControlShim(input: {
  bunPath?: string
  checkout: string
  socketPath: string
  shimPath?: string
  log?: (line: string) => void
}): string | undefined {
  if (process.platform === 'win32') return undefined
  const shimPath = input.shimPath ?? defaultDevShimPath()
  const bunPath = input.bunPath ?? process.execPath
  const content = buildDevShimScript({
    bunPath,
    checkout: input.checkout,
    socketPath: input.socketPath,
  })
  try {
    mkdirSync(join(shimPath, '..'), { recursive: true })
    let existing: string | undefined
    try {
      existing = readFileSync(shimPath, 'utf8')
    } catch {
      existing = undefined
    }
    if (existing !== content) {
      writeFileSync(shimPath, content, { encoding: 'utf8', mode: 0o755 })
      chmodSync(shimPath, 0o755)
    }
    return shimPath
  } catch (error) {
    input.log?.(
      `dev-control: could not write shim ${shimPath}: ${error instanceof Error ? error.message : String(error)}`
    )
    return undefined
  }
}
