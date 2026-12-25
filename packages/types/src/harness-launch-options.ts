// What a harness launch can be told beyond which harness to start: the model, and how hard the
// model should think. These are execution options on this machine, not a Control Plane decision.
//
// Each harness has its own way to take them, and the host builds those flags itself from the
// values below; a renderer never supplies argv. A family appears in `HARNESS_EFFORT_LEVELS` only
// when its CLI was checked to take a reasoning level:
// - Claude Code: `--model <model>` and `--effort <low|medium|high|xhigh|max>` (claude --help).
// - Codex: `-m <model>` and `-c model_reasoning_effort="<level>"`; the config key is Codex's own.
//   Each Codex model advertises the levels it takes in `codex debug models`; discovery carries them
//   on the model as `effort:<level>` capabilities, and a model that advertises none offers the
//   three every Codex model takes (low, medium, high).
// - Pi: `--model <pattern>` and `--thinking <off|minimal|low|medium|high|xhigh>` (pi --help).
// opencode takes a model but has no reasoning level on its ACP path here, so it offers none.

export type HarnessEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra'

/**
 * The levels each family's CLI accepts, lowest first. A family not listed has no effort control.
 * For Codex this is every level any model advertises; which of them one model takes is that
 * model's own (see `offeredEffortLevels`).
 */
export const HARNESS_EFFORT_LEVELS: Readonly<Record<string, readonly HarnessEffort[]>> = {
  'claude-code': ['low', 'medium', 'high', 'xhigh', 'max'],
  codex: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
  pi: ['low', 'medium', 'high', 'xhigh'],
}

export const HARNESS_EFFORT_LABELS: Readonly<Record<HarnessEffort, string>> = {
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra high',
  max: 'Max',
  ultra: 'Ultra',
}

/**
 * The level each family's CLI runs at when it is given none, so a picker can show the real level
 * instead of an empty "default": Claude Code's `--effort` defaults to high, Codex's
 * `model_reasoning_effort` and Pi's `--thinking` to medium.
 */
const HARNESS_DEFAULT_EFFORT: Readonly<Record<string, string>> = {
  'claude-code': 'high',
  codex: 'medium',
  pi: 'medium',
}

/**
 * The level a picker pre-selects from `offered` (lowest first): the family's own default when it is
 * offered, else medium, else the middle level. Undefined when nothing is offered.
 */
export function defaultEffortLevel<Level extends string>(
  family: string | undefined,
  offered: readonly Level[]
): Level | undefined {
  const preferred =
    family !== undefined && Object.hasOwn(HARNESS_DEFAULT_EFFORT, family)
      ? HARNESS_DEFAULT_EFFORT[family]
      : undefined
  return (
    offered.find((level) => level === preferred) ??
    offered.find((level) => level === 'medium') ??
    offered[Math.floor((offered.length - 1) / 2)]
  )
}

/** The effort levels a family offers; empty when it has no reasoning control. */
export function harnessEffortLevels(family: string | undefined): readonly HarnessEffort[] {
  return family !== undefined && Object.hasOwn(HARNESS_EFFORT_LEVELS, family)
    ? HARNESS_EFFORT_LEVELS[family]!
    : []
}

/** True when `value` is a level this family's CLI takes. */
export function isHarnessEffort(
  family: string | undefined,
  value: unknown
): value is HarnessEffort {
  return harnessEffortLevels(family).some((level) => level === value)
}

/** A model's advertised reasoning levels travel in its capabilities as `effort:<level>`. */
export const MODEL_EFFORT_CAPABILITY_PREFIX = 'effort:'

/** What a Codex model that advertises no levels offers: the three every Codex model takes. */
const CODEX_COMMON_LEVELS: readonly HarnessEffort[] = ['low', 'medium', 'high']

/**
 * The levels to offer for a launch of this family with this model (`undefined` when the harness
 * picks the model). A Codex model offers what it advertises, in the order the family lists them,
 * so a model that tops out at high never offers max; one that advertises nothing, or no model at
 * all, offers the common three. Every other family offers its fixed list.
 */
export function offeredEffortLevels(
  family: string | undefined,
  model?: Readonly<{ capabilities: readonly string[] }>
): readonly HarnessEffort[] {
  if (family !== 'codex') return harnessEffortLevels(family)
  const advertised = new Set(
    (model?.capabilities ?? [])
      .filter((capability) => capability.startsWith(MODEL_EFFORT_CAPABILITY_PREFIX))
      .map((capability) => capability.slice(MODEL_EFFORT_CAPABILITY_PREFIX.length))
  )
  const levels = harnessEffortLevels(family).filter((level) => advertised.has(level))
  return levels.length > 0 ? levels : CODEX_COMMON_LEVELS
}

/**
 * The families whose terminal takes the model a launch names. Any other family starts on its own
 * model there, so a picker offers it no model to choose; in a chat (ACP) its models still apply.
 */
export const TERMINAL_MODEL_FAMILIES = [
  'auggie',
  'claude-code',
  'codex',
  'copilot',
  'cursor',
  'gemini',
  'kilo',
  'opencode',
  'pi',
] as const

/** Whether a terminal launch of this family runs on the model it names. */
export function takesTerminalModel(family: string | undefined): boolean {
  return TERMINAL_MODEL_FAMILIES.some((known) => known === family)
}
