#!/usr/bin/env bun
// Portable replacement for POSIX `${VAR:-default}` in package scripts.
//
// POSIX shells expand `${VAR:-default}`; cmd.exe on Windows does not, and bun's
// own script shell does not either (it only accepts --shell bun|system), so a
// script written that way only runs on Linux/macOS. This wrapper applies the
// defaults itself and substitutes `{VAR}` placeholders in the command, which is
// inert in every shell:
//
//   bun scripts/orchestration/run-with-defaults.ts ADEA_TEST_TIMEOUT_MS=5000 -- \
//     bun test --timeout={ADEA_TEST_TIMEOUT_MS} tests
//
// Exit code is the child's, so CI semantics are unchanged.

import { Effect } from 'effect'

import { hostSync, runHostSync } from '../tooling/host-effect.ts'

/** Applies the defaults, substitutes the placeholders and returns the command's exit code. */
const runWithDefaultsEffect = (argv: readonly string[]) =>
  Effect.gen(function* () {
    const sep = argv.indexOf('--')
    if (sep === -1) {
      console.error(
        'usage: run-with-defaults.ts VAR=default [VAR=default ...] -- command [args...]'
      )
      return 2
    }

    for (const spec of argv.slice(0, sep)) {
      const eq = spec.indexOf('=')
      if (eq === -1) {
        console.error(`expected VAR=default, got ${spec}`)
        return 2
      }
      const key = spec.slice(0, eq)
      const fallback = spec.slice(eq + 1)
      if (!process.env[key]) process.env[key] = fallback
    }

    const command: string[] = argv
      .slice(sep + 1)
      .map((arg) =>
        arg.replace(/\{([A-Z_][A-Z0-9_]*)\}/g, (_, key: string) => process.env[key] ?? '')
      )

    const child = yield* hostSync(() =>
      Bun.spawnSync(command, {
        stdio: ['inherit', 'inherit', 'inherit'],
        env: process.env,
      })
    )
    // A killed command has no exit code and prints nothing itself (the kernel's out-of-memory kill).
    if (child.signalCode) console.error(`${command[0]} was killed by ${child.signalCode}`)
    return child.exitCode ?? 1
  })

process.exit(runHostSync(runWithDefaultsEffect(process.argv.slice(2))))
