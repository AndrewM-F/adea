// Test preload: make `tar --zstd` work on a host with no `zstd` binary (a bare cloud container, a
// minimal CI image). The release-payload, installer and installed-app suites build and read real
// `.tar.zst` archives through the system `tar`, which needs `zstd` on PATH; without one they all fail
// with "Child returned status 127" and the real cause is lost in the noise. When a real `zstd` is
// present it is always used and nothing here runs.
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'

export function ensureZstd(
  which: (command: string) => string | null = Bun.which
): 'system' | 'shim' {
  if (which('zstd')) return 'system'
  const directory = join(tmpdir(), `adea-zstd-shim-${process.getuid?.() ?? 0}`)
  mkdirSync(directory, { recursive: true })
  const launcher = join(directory, 'zstd')
  const target = join(import.meta.dir, 'zstd-shim-bin.ts')
  writeFileSync(launcher, `#!/bin/sh\nexec "${process.execPath}" "${target}" "$@"\n`)
  chmodSync(launcher, 0o755)
  process.env.PATH = `${directory}${delimiter}${process.env.PATH ?? ''}`
  // Bun.spawn and Bun.spawnSync start children with the environment the process began with, not with
  // later changes to process.env, so hand them the updated PATH explicitly (node:child_process
  // already reads the live one).
  for (const name of ['spawn', 'spawnSync'] as const) {
    const original = Bun[name] as (...args: unknown[]) => unknown
    ;(Bun as unknown as Record<string, unknown>)[name] = (...args: unknown[]) => {
      const first = args[0]
      if (Array.isArray(first)) {
        const options = (args[1] ?? {}) as Record<string, unknown>
        args[1] = 'env' in options ? options : { ...options, env: process.env }
      } else if (first && typeof first === 'object') {
        const options = first as Record<string, unknown>
        if (!('env' in options)) args[0] = { ...options, env: process.env }
      }
      return original.apply(Bun, args)
    }
  }
  return 'shim'
}

ensureZstd()
