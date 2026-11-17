// The model and reasoning level a harness launch asks for, turned into the flags that harness's
// own CLI takes. The host builds every flag from validated values: a renderer supplies a model
// name and a level, never argv, and a value that is not one this family's CLI takes is refused
// before anything starts, so a flag is never guessed or dropped silently.
//
// Flags, each checked against the CLI's own help or config schema:
// - Claude Code: `--model <model>`, `--effort <low|medium|high|xhigh|max>`.
// - Codex: `-m <model>`, `-c model_reasoning_effort="<level>"` (the config key Codex reads).
// - Pi: `--model <pattern>`, `--thinking <level>`.
// - opencode: `--model <provider/model>` in its terminal; on its ACP path the model goes through
//   `session/set_model`. No effort flag.
import {
  harnessEffortLevels,
  isHarnessEffort,
} from '../../../../../../packages/types/src/harness-launch-options'

export type HarnessLaunchOptions = Readonly<{ modelId?: string; effort?: string }>

/** A model name safe to hand a CLI as one argument: no leading dash, no spaces or control bytes. */
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/@+[\]-]{0,255}$/

/** Whether `value` is a model name this host will start a harness with. */
export function isLaunchableModelId(value: string): boolean {
  return MODEL_ID.test(value)
}

/** Families whose CLI takes `--model` / `-m` when launched by this host. */
const MODEL_FLAG: Readonly<Record<string, readonly string[]>> = {
  'claude-code': ['--model'],
  codex: ['-m'],
  opencode: ['--model'],
  pi: ['--model'],
}

export type LaunchOptionsVerdict = Readonly<{ ok: true }> | Readonly<{ ok: false; message: string }>

/** Whether this family can be launched with these options. */
export function checkLaunchOptions(
  family: string | undefined,
  options: HarnessLaunchOptions
): LaunchOptionsVerdict {
  if (options.modelId !== undefined && !MODEL_ID.test(options.modelId))
    return { ok: false, message: 'the model name is not one a harness can be started with' }
  if (options.effort !== undefined && !isHarnessEffort(family, options.effort)) {
    const offered = harnessEffortLevels(family)
    return {
      ok: false,
      message:
        offered.length === 0
          ? `${family ?? 'this harness'} has no reasoning level to set`
          : `${family} takes a reasoning level of ${offered.join(', ')}`,
    }
  }
  return { ok: true }
}

/**
 * The arguments that follow the executable. Empty when the family takes none of the options, so a
 * launch with no model and no level stays exactly the bare harness it was before. Call
 * `checkLaunchOptions` first; this only builds.
 */
export function harnessLaunchArgs(
  family: string | undefined,
  options: HarnessLaunchOptions
): string[] {
  const args: string[] = []
  const modelFlag = family === undefined ? undefined : MODEL_FLAG[family]
  if (options.modelId !== undefined && modelFlag) args.push(...modelFlag, options.modelId)
  if (options.effort !== undefined) {
    if (family === 'claude-code') args.push('--effort', options.effort)
    else if (family === 'codex') args.push('-c', `model_reasoning_effort="${options.effort}"`)
    else if (family === 'pi') args.push('--thinking', options.effort)
  }
  return args
}
