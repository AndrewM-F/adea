// Test preload: make `tar --zstd` work on a host with no `zstd` binary (a bare cloud container, a
// minimal CI image). The release-payload, installer and installed-app suites build and read real
// `.tar.zst` archives through the system `tar`, which needs `zstd` on PATH; without one they all fail
// with "Child returned status 127" and the real cause is lost in the noise. When a real `zstd` is
// present it is always used and nothing here runs.
import { Effect } from 'effect'
import { createHash } from 'node:crypto'
import { chmodSync, mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { hostSync, runHostSync } from './host-effect.ts'

/** Bun.spawn and Bun.spawnSync, handed the live environment when a call names none. */
function passLiveEnvironmentToBunSpawn(): void {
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
}

export const ensureZstdEffect = (which: (command: string) => string | null = Bun.which) =>
  Effect.gen(function* () {
    if (yield* hostSync(() => which('zstd'))) return 'system' as const
    const target = join(import.meta.dir, 'zstd-shim-bin.ts')
    const script = `#!/bin/sh\nexec "${process.execPath}" "${target}" "$@"\n`
    // Named after what it runs, so two checkouts testing at once never point at each other's shim.
    const key = createHash('sha256').update(script).digest('hex').slice(0, 12)
    const directory = join(tmpdir(), `adea-zstd-shim-${process.getuid?.() ?? 0}-${key}`)
    const launcher = join(directory, 'zstd')
    yield* hostSync(() => {
      mkdirSync(directory, { recursive: true })
      // Moved into place whole: another test process may be running the launcher right now.
      const pending = `${launcher}.${process.pid}`
      writeFileSync(pending, script)
      chmodSync(pending, 0o755)
      renameSync(pending, launcher)
    })
    yield* Effect.sync(() => {
      process.env.PATH = `${directory}${delimiter}${process.env.PATH ?? ''}`
      passLiveEnvironmentToBunSpawn()
    })
    return 'shim' as const
  })

export function ensureZstd(
  which: (command: string) => string | null = Bun.which
): 'system' | 'shim' {
  return runHostSync(ensureZstdEffect(which))
}

ensureZstd()
