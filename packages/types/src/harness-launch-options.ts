// What a harness launch can be told beyond which harness to start: the model, and how hard the
// model should think. These are execution options on this machine, not a Control Plane decision.
//
// Each harness has its own way to take them, and the host builds those flags itself from the
// values below; a renderer never supplies argv. A family appears in `HARNESS_EFFORT_LEVELS` only
// when its CLI was checked to take a reasoning level:
// - Claude Code: `--model <model>` and `--effort <low|medium|high|xhigh|max>` (claude --help).
// - Codex: `-m <model>` and `-c model_reasoning_effort="<level>"`; the config key is Codex's own,
//   and the levels offered are the ones every Codex model accepts (low, medium, high).
// - Pi: `--model <pattern>` and `--thinking <off|minimal|low|medium|high|xhigh>` (pi --help).
// opencode takes a model but has no reasoning level on its ACP path here, so it offers none.

export type HarnessEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max'

/** The levels each family's CLI accepts, lowest first. A family not listed has no effort control. */
export const HARNESS_EFFORT_LEVELS: Readonly<Record<string, readonly HarnessEffort[]>> = {
  'claude-code': ['low', 'medium', 'high', 'xhigh', 'max'],
  codex: ['low', 'medium', 'high'],
  pi: ['low', 'medium', 'high', 'xhigh'],
}

export const HARNESS_EFFORT_LABELS: Readonly<Record<HarnessEffort, string>> = {
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra high',
  max: 'Max',
}

/** The effort levels a family offers; empty when it has no reasoning control. */
export function harnessEffortLevels(family: string | undefined): readonly HarnessEffort[] {
  return (family !== undefined && HARNESS_EFFORT_LEVELS[family]) || []
}

/** True when `value` is a level this family's CLI takes. */
export function isHarnessEffort(
  family: string | undefined,
  value: unknown
): value is HarnessEffort {
  return harnessEffortLevels(family).some((level) => level === value)
}
