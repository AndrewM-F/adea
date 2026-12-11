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

// Conversation handoff: each run records the harness's own conversation id, and a later run in the
// same session reopens it, in a terminal or in chat. Flags, each checked against the CLI's `--help`:
// - Claude Code 2.1: `--session-id <uuid>` (the host assigns the id), `--resume <id>` (keeps the id
//   unless `--fork-session`). Both also work with `-p`, which the stream driver uses.
// - Pi 1.8: `--session-id <id>` opens the folder's session with that id, creating it otherwise.
// - OpenCode 1.19: `--session <id>` continues a session; nothing chooses a new session's id, so a
//   terminal OpenCode run records none. Its ACP `session/new` reports the id.
// - Codex: `codex resume <id>`, but a new session's id cannot be chosen or read back, and Codex has
//   no structured lane here, so it has no handoff.
// - Gemini CLI 0.73: `--session-id <uuid>` starts a new session with that id (older CLIs have no
//   such flag, so only 0.73 and later are given one), `--resume <id>` reopens one.
const CONVERSATION_FLAGS: Readonly<Record<string, Readonly<{ assign?: string; resume: string }>>> =
  {
    'claude-code': { assign: '--session-id', resume: '--resume' },
    pi: { assign: '--session-id', resume: '--session-id' },
    opencode: { resume: '--session' },
    gemini: { assign: '--session-id', resume: '--resume' },
  }

/** The first version of a CLI that takes `assign`, where earlier ones refuse the flag. */
const ASSIGN_SINCE: Readonly<Record<string, readonly [number, number, number]>> = {
  gemini: [0, 73, 0],
}

function atLeast(version: string | undefined, floor: readonly [number, number, number]): boolean {
  const match = version?.match(/(\d+)\.(\d+)\.(\d+)/)
  if (!match) return false
  const parts = [Number(match[1]), Number(match[2]), Number(match[3])]
  for (let index = 0; index < 3; index++) {
    const part = parts[index] ?? 0
    const least = floor[index] ?? 0
    if (part !== least) return part > least
  }
  return true
}

/** A conversation id safe to hand a CLI as one argument: no leading dash, no spaces. */
const CONVERSATION_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/

export function isHarnessConversationId(value: string): boolean {
  return CONVERSATION_ID.test(value)
}

/** Whether this family's terminal CLI (at this version) takes the id of a NEW conversation from the host. */
export function assignsHarnessConversationId(
  family: string | undefined,
  version?: string
): boolean {
  if (family === undefined || CONVERSATION_FLAGS[family]?.assign === undefined) return false
  const since = ASSIGN_SINCE[family]
  return since === undefined || atLeast(version, since)
}

/** Whether this family's terminal CLI reopens a conversation by its id. */
export function resumesHarnessConversation(family: string | undefined): boolean {
  return family !== undefined && CONVERSATION_FLAGS[family] !== undefined
}

/**
 * The arguments that start a terminal harness on a new conversation with the id the host assigned,
 * or on an existing one. Empty when the family takes neither or the id is not one a CLI can take.
 */
export function harnessConversationArgs(
  family: string | undefined,
  conversation: Readonly<{ kind: 'assign' | 'resume'; id: string }>
): string[] {
  const flags = family === undefined ? undefined : CONVERSATION_FLAGS[family]
  if (!flags || !CONVERSATION_ID.test(conversation.id)) return []
  const flag = conversation.kind === 'resume' ? flags.resume : flags.assign
  return flag ? [flag, conversation.id] : []
}

export type HarnessTerminalLaunchDefaults = Readonly<{
  args: readonly string[]
  env: Readonly<Record<string, string>>
}>

const EMPTY_TERMINAL_DEFAULTS: HarnessTerminalLaunchDefaults = { args: [], env: {} }

// Per-family fullscreen TUI defaults for terminal (`attachTerminal`) launches.
// Only harnesses that expose a per-launch CLI flag or environment variable are listed here; Adea
// never mutates native user settings files (e.g. `~/.gemini/settings.json`, `~/.kiro/settings/cli.json`).
//
// Checked against each CLI's help or documented config schema:
// - Claude Code: `CLAUDE_CODE_NO_FLICKER=1` enables the alternate-screen fullscreen TUI renderer.
// - Codex: `-c tui.alternate_screen="always"` forces alternate-screen mode over `auto`/`never`.
// - Antigravity (`agy`): `--settings '{"altScreenMode":"always"}'` enables alternate-screen mode
//   for this session only (never saved).
// - Hermes: `HERMES_TUI=1` launches the fullscreen TUI instead of the inline CLI REPL.
// - Kiro (`kiro-cli`): `KIRO_CHAT_UI=tui` selects the TUI over legacy UI (its `chat.startFullscreen`
//   setting has no per-launch override).
//
// Already fullscreen by default: OpenCode, Kilo, Pi (v1.0+), Qwen Code, Copilot CLI, Auggie, Devin.
// Config-file only (not mutated): Gemini CLI (`ui.useAlternateBuffer`), Kiro (`chat.startFullscreen`).
// No fullscreen TUI mode: Cursor (`cursor-agent`), Goose (`goose`).
const TERMINAL_FULLSCREEN_DEFAULTS: Readonly<Record<string, HarnessTerminalLaunchDefaults>> = {
  'claude-code': { args: [], env: { CLAUDE_CODE_NO_FLICKER: '1' } },
  codex: { args: ['-c', 'tui.alternate_screen="always"'], env: {} },
  antigravity: { args: ['--settings', '{"altScreenMode":"always"}'], env: {} },
  hermes: { args: [], env: { HERMES_TUI: '1' } },
  kiro: { args: [], env: { KIRO_CHAT_UI: 'tui' } },
}

/**
 * The fullscreen variables a harness in a sandbox still gets: plain switches with no host path,
 * typed before its command in the guest. Every other host variable stays on the host.
 */
export const GUEST_HARNESS_ENV_KEYS: ReadonlySet<string> = new Set(
  Object.values(TERMINAL_FULLSCREEN_DEFAULTS).flatMap((defaults) => Object.keys(defaults.env))
)

/**
 * Per-launch args and env that default a terminal-attached harness to fullscreen TUI mode without
 * modifying any native configuration file.
 */
export function harnessTerminalFullscreenDefaults(
  family: string | undefined
): HarnessTerminalLaunchDefaults {
  return (
    (family !== undefined ? TERMINAL_FULLSCREEN_DEFAULTS[family] : undefined) ??
    EMPTY_TERMINAL_DEFAULTS
  )
}
