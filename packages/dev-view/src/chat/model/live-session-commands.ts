// Changing the model or the reasoning level of a harness while it runs in its own TUI (Chat UI over a
// live session). Chat is a view of that session, so a change is the harness's own slash command,
// typed into the TUI like any message: the same process, the same conversation, no restart.
//
// Only families whose TUI was checked to take the value as an argument are listed:
// - Claude Code: `/model <model>` and `/effort <low|medium|high|xhigh|max>`.
// - Pi: `/model <provider/model>` and `/thinking <level>`.
// Codex's `/model` opens its own picker and takes no argument, so a Codex session shows what it
// runs and leaves the change to that picker in the terminal.
import { isHarnessEffort } from '@adea-ai/types'

type LiveCommands = Readonly<{
  model: (modelId: string) => string
  effort: (level: string) => string
}>

const LIVE_COMMANDS: Readonly<Record<string, LiveCommands>> = {
  'claude-code': {
    model: (modelId) => `/model ${modelId}`,
    effort: (level) => `/effort ${level}`,
  },
  pi: {
    model: (modelId) => `/model ${modelId}`,
    effort: (level) => `/thinking ${level}`,
  },
}

/** A model name typed as one argument: no leading dash, no spaces or control bytes. */
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/@+[\]-]{0,255}$/

/** Whether this family's running TUI takes a model and level change typed into it. */
export function liveSessionTakesChanges(family: string | undefined): boolean {
  return family !== undefined && Object.hasOwn(LIVE_COMMANDS, family)
}

/** The command that switches a running harness to `modelId`, or undefined when it cannot. */
export function liveModelCommand(family: string | undefined, modelId: string): string | undefined {
  if (!liveSessionTakesChanges(family) || !MODEL_ID.test(modelId)) return undefined
  return LIVE_COMMANDS[family!]!.model(modelId)
}

/** The command that sets a running harness's reasoning level, or undefined when it cannot. */
export function liveEffortCommand(family: string | undefined, level: string): string | undefined {
  if (!liveSessionTakesChanges(family) || !isHarnessEffort(family, level)) return undefined
  return LIVE_COMMANDS[family!]!.effort(level)
}

/**
 * What else a pick changes: Claude Code's `/model <name>` also saves the model as the person's
 * default for new sessions, and it has no form that takes a name for one session only.
 */
export function liveModelSideEffect(
  family: string | undefined,
  modelLabel: string
): string | undefined {
  return family === 'claude-code'
    ? `Claude Code also starts new sessions on ${modelLabel} now`
    : undefined
}
