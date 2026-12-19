// The development-only path for a Voice helper built from an adea-ai/misc/voice checkout.
//
// A release stages the pinned helpers from `voice-helpers.lock.json` and never compiles speech
// code (scripts/stage-shell.ts). This module exists so a development build can still point
// `ADEA_VOICE_PACKAGE` at a checkout and have its packaging script place `adea-dictate` where the
// shell looks; it is deliberately separate from the release stage so that path stays lock-only.
//
// The host module for apps/desktop/scripts/voice-package.ts, whose IO runs on Effect.
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { Effect } from 'effect'

import { type HostOperationFailure, hostSync, runHostSync } from '../tooling/host-effect.ts'

/** What a packaging run reports; `spawnSync`'s own result satisfies it. */
export type VoiceRunResult = {
  status?: number | null | undefined
  stderr?: string | Buffer | undefined
  error?: Error | undefined
}

/** The command runner a staging attempt uses; tests substitute their own. */
export type VoiceRun = (
  command: string,
  args: readonly string[],
  options?: { encoding: 'utf8' }
) => VoiceRunResult

function stageVoicePackageHelperEffect(
  env: Readonly<Record<string, string | undefined>>,
  run: VoiceRun,
  directory: string,
  platform: string
): Effect.Effect<boolean, HostOperationFailure> {
  return Effect.gen(function* () {
    const packageRoot = env.ADEA_VOICE_PACKAGE
    if (!packageRoot || platform !== 'darwin') return false
    const script = join(packageRoot, 'scripts', 'package-helper.sh')
    if (!(yield* hostSync(() => existsSync(script)))) {
      yield* Effect.sync(() =>
        console.warn(
          `dictation helper: no packaging script at ${script}; using the built-in helper`
        )
      )
      return false
    }
    const staged = yield* hostSync(() => run('sh', [script, directory], { encoding: 'utf8' }))
    const output = join(directory, 'adea-voice-helper')
    if (staged.status !== 0 || !(yield* hostSync(() => existsSync(output)))) {
      yield* Effect.sync(() =>
        console.warn(
          `dictation helper: the voice package did not build (${(staged.stderr || staged.error || '').toString().trim()}); using the built-in helper`
        )
      )
      return false
    }
    // The shell looks for `adea-dictate`: keep one filename across both helpers.
    yield* hostSync(() => copyFileSync(output, join(directory, 'adea-dictate')))
    yield* hostSync(() => rmSync(output, { force: true }))
    return true
  })
}

/**
 * Builds `adea-voice-helper` from a checkout's `scripts/package-helper.sh` and renames it to
 * `adea-dictate`, the filename the shell expects. Returns whether a helper was staged.
 */
export function stageVoicePackageHelper(
  env: Readonly<Record<string, string | undefined>> = process.env,
  run: VoiceRun = spawnSync,
  directory: string,
  platform: string = process.platform
): boolean {
  return runHostSync(stageVoicePackageHelperEffect(env, run, directory, platform))
}
