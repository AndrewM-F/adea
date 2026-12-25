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
// - Auggie, Copilot CLI, Cursor, Gemini CLI, Kilo: `--model <model>` in their terminal, which takes
//   the ids each lists over ACP; on the ACP path as opencode. No effort flag here.
// A family not listed (TERMINAL_MODEL_FAMILIES, which the pickers read too) gets no model flag, so in
// a terminal it starts on its own model whatever the launch names. Two of those have a `--model` that is left out: Qwen Code lists its models over ACP
// as `<model>(<auth type>)`, which its flag does not take, and Devin does not document its ids.
import {
  harnessEffortLevels,
  isHarnessEffort,
  takesTerminalModel,
  type TERMINAL_MODEL_FAMILIES,
} from '../../../../../../packages/types/src/harness-launch-options'

export type HarnessLaunchOptions = Readonly<{ modelId?: string; effort?: string }>

/** A model name safe to hand a CLI as one argument: no leading dash, no spaces or control bytes. */
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/@+[\]-]{0,255}$/

/** Whether `value` is a model name this host will start a harness with. */
export function isLaunchableModelId(value: string): boolean {
  return MODEL_ID.test(value)
}

type TerminalModelFamily = (typeof TERMINAL_MODEL_FAMILIES)[number]

/** Families whose CLI takes `--model` / `-m` when launched by this host. */
const MODEL_FLAG: Readonly<Record<TerminalModelFamily, readonly string[]>> = {
  auggie: ['--model'],
  'claude-code': ['--model'],
  codex: ['-m'],
  copilot: ['--model'],
  cursor: ['--model'],
  gemini: ['--model'],
  kilo: ['--model'],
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
  const modelFlag = takesTerminalModel(family)
    ? MODEL_FLAG[family as TerminalModelFamily]
    : undefined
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
// - Antigravity 1.6: `--conversation <id>` reopens one; nothing chooses a new one's id, so the
//   host reads it from agy's own status report (antigravity-conversation.ts). Its `--continue`
//   means the folder's latest conversation and is never used.
const CONVERSATION_FLAGS: Readonly<Record<string, Readonly<{ assign?: string; resume: string }>>> =
  {
    'claude-code': { assign: '--session-id', resume: '--resume' },
    pi: { assign: '--session-id', resume: '--session-id' },
    opencode: { resume: '--session' },
    gemini: { assign: '--session-id', resume: '--resume' },
    antigravity: { resume: '--conversation' },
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

// A terminal launch's first prompt, on the harness's own command line (adea#399): typed into the
// terminal instead, it reached the login shell before the harness had started and never the
// harness. Each form checked against the CLI's help:
// - Claude Code: `claude [prompt]`. Codex: `codex [PROMPT]`. Pi: `pi [messages...]`. Each starts its
//   TUI with that prompt sent.
// - Gemini CLI: `--prompt-interactive <prompt>` (`-i`). OpenCode: `--prompt <prompt>` on its TUI.
// A positional prompt that starts with `-` would read as a flag, one that starts with `@` as a file
// (Pi), and a lone word as a command of the CLI's own (`resume`), so a space leads each: no CLI's
// help above names `--`. The flag forms take it with `=`, which no option parser splits.
const INITIAL_PROMPT_ARGS: Readonly<Record<string, (prompt: string) => string[]>> = {
  'claude-code': positionalPrompt,
  codex: positionalPrompt,
  pi: positionalPrompt,
  gemini: (prompt) => [`--prompt-interactive=${prompt}`],
  // OpenCode drops a pair of quotes around the whole value, so a space leads one.
  opencode: (prompt) => [`--prompt=${/^(['"])[^]*\1$/.test(prompt) ? ' ' : ''}${prompt}`],
}

function positionalPrompt(prompt: string): string[] {
  return [/^[-@]|^[\w:.-]+\s*$/.test(prompt) ? ` ${prompt}` : prompt]
}

/**
 * The arguments that start a terminal harness with `prompt` as its first message, last on its
 * command line, without the NUL no argument can hold. Undefined when the family's CLI takes no
 * prompt there, or the prompt is blank.
 */
export function harnessInitialPromptArgs(
  family: string | undefined,
  prompt: string
): string[] | undefined {
  const build = family === undefined ? undefined : INITIAL_PROMPT_ARGS[family]
  const text = prompt.replaceAll('\0', '')
  if (!build || text.trim() === '') return undefined
  return build(text)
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

// Per-family "skip permission prompts" flags, added to every launch when the person turns on
// Settings › Harnesses › Skip permission prompts. Each is the harness's own documented per-launch
// switch; a family with none is left as it is (nothing is guessed).
// - Claude Code: `--dangerously-skip-permissions`.
// - Codex: `--dangerously-bypass-approvals-and-sandbox` (also drops Codex's own sandbox).
// - Antigravity (`agy`): `--dangerously-skip-permissions`.
// - Gemini CLI, Qwen Code, Hermes, Crush, Kimi CLI: `--yolo`.
// - Copilot CLI: `--allow-all` (tools, paths and URLs; `--yolo` is its alias).
// - Cursor (`cursor-agent`): `--force` (`--yolo` is a newer alias older builds refuse).
// - Kiro (`kiro-cli`): `--trust-all-tools` (Kiro still asks once to confirm the risk).
// - Devin: `--permission-mode dangerous` (its Bypass mode).
// - OpenCode 1.17.12+: `--auto` (approves every request not explicitly denied).
// - Goose: `GOOSE_MODE=auto` (no flag; the variable is read per launch).
// - Amp: `--dangerously-allow-all`. Aider: `--yes-always`.
// Nothing to skip: Pi (asks for no permission). No per-launch switch: Auggie (rules only),
// Kilo (only `kilo run --auto`), Droid (only `droid exec`).
type SkipPermissionsDefaults = HarnessTerminalLaunchDefaults &
  Readonly<{ since?: readonly [number, number, number] }>

const SKIP_PERMISSIONS_DEFAULTS: Readonly<Record<string, SkipPermissionsDefaults>> = {
  'claude-code': { args: ['--dangerously-skip-permissions'], env: {} },
  codex: { args: ['--dangerously-bypass-approvals-and-sandbox'], env: {} },
  antigravity: { args: ['--dangerously-skip-permissions'], env: {} },
  gemini: { args: ['--yolo'], env: {} },
  qwen: { args: ['--yolo'], env: {} },
  hermes: { args: ['--yolo'], env: {} },
  crush: { args: ['--yolo'], env: {} },
  kimi: { args: ['--yolo'], env: {} },
  copilot: { args: ['--allow-all'], env: {} },
  cursor: { args: ['--force'], env: {} },
  kiro: { args: ['--trust-all-tools'], env: {} },
  devin: { args: ['--permission-mode', 'dangerous'], env: {} },
  opencode: { args: ['--auto'], env: {}, since: [1, 17, 12] },
  goose: { args: [], env: { GOOSE_MODE: 'auto' } },
  amp: { args: ['--dangerously-allow-all'], env: {} },
  aider: { args: ['--yes-always'], env: {} },
}

/** Whether this family has a per-launch switch that skips its permission prompts. */
export function skipsHarnessPermissions(family: string | undefined): boolean {
  return family !== undefined && Object.hasOwn(SKIP_PERMISSIONS_DEFAULTS, family)
}

/** The skip-permission args and env for this family (at this version, when known). */
export function harnessSkipPermissionsDefaults(
  family: string | undefined,
  version?: string
): HarnessTerminalLaunchDefaults {
  const defaults =
    family !== undefined && Object.hasOwn(SKIP_PERMISSIONS_DEFAULTS, family)
      ? SKIP_PERMISSIONS_DEFAULTS[family]
      : undefined
  if (!defaults) return EMPTY_TERMINAL_DEFAULTS
  // A known version older than the flag would refuse it; an unknown one gets it.
  if (defaults.since && version !== undefined && /\d+\.\d+\.\d+/.test(version)) {
    if (!atLeast(version, defaults.since)) return EMPTY_TERMINAL_DEFAULTS
  }
  return { args: defaults.args, env: defaults.env }
}

/** Every family a launch default names, for the renderer's typed-command table. */
export const LAUNCH_DEFAULT_FAMILIES: readonly string[] = [
  ...new Set([
    ...Object.keys(TERMINAL_FULLSCREEN_DEFAULTS),
    ...Object.keys(SKIP_PERMISSIONS_DEFAULTS),
  ]),
].toSorted()

/** The person's launch defaults: Settings › Harnesses › Launch defaults. */
export type HarnessLaunchPreferences = Readonly<{
  skipPermissions: boolean
  fullscreen: boolean
  /** Extra flags per family, already split into argv words. */
  extraFlags: Readonly<Record<string, readonly string[]>>
}>

export const DEFAULT_HARNESS_LAUNCH_PREFERENCES: HarnessLaunchPreferences = {
  skipPermissions: false,
  fullscreen: true,
  extraFlags: {},
}

/** The most extra words one family takes, and the longest one. */
const EXTRA_FLAG_WORDS = 32
const EXTRA_FLAG_WORD_LENGTH = 512

/**
 * Splits the extra flags a person typed into argv words, honouring single and double quotes and
 * backslash escapes the way a shell would. Undefined when the text is not one a launch can take:
 * an unclosed quote, a control byte, a shell operator outside quotes (`;`, `|`, `&`, `<`, `>`,
 * backticks, `$(`), or too many or too long words. The words are passed as argv, never to a shell.
 * On Windows a backslash is a path's own (`C:\Users`): it escapes only a double quote inside quotes.
 */
export function parseHarnessExtraFlags(
  text: string,
  platform: NodeJS.Platform = process.platform
): string[] | undefined {
  const windows = platform === 'win32'
  const escapable = windows ? '"' : '"\\$`'
  // oxlint-disable-next-line no-control-regex -- control bytes are what this refuses
  if (/[\u0000-\u0008\u000a-\u001f\u007f]/.test(text)) return undefined
  const words: string[] = []
  let current = ''
  let started = false
  let quote: '"' | "'" | undefined
  for (let index = 0; index < text.length; index++) {
    const char = text[index]!
    if (quote === "'") {
      if (char === "'") quote = undefined
      else current += char
      continue
    }
    if (quote === '"') {
      if (char === '"') quote = undefined
      else if (char === '\\' && index + 1 < text.length && escapable.includes(text[index + 1]!))
        current += text[++index]!
      else if (char === '$' || char === '`') return undefined
      else current += char
      continue
    }
    if (char === "'" || char === '"') {
      quote = char
      started = true
      continue
    }
    if (char === '\\' && !windows) {
      if (index + 1 >= text.length) return undefined
      current += text[++index]!
      started = true
      continue
    }
    if (char === ' ' || char === '\t') {
      if (started) words.push(current)
      current = ''
      started = false
      continue
    }
    if (';|&<>`$(){}'.includes(char)) return undefined
    current += char
    started = true
  }
  if (quote) return undefined
  if (started) words.push(current)
  if (words.length > EXTRA_FLAG_WORDS) return undefined
  if (words.some((word) => word.length > EXTRA_FLAG_WORD_LENGTH)) return undefined
  return words
}

/**
 * Everything a terminal launch of this family adds by default, in order: the fullscreen switch
 * (when on), the skip-permissions switch (when on), then the person's own extra flags.
 */
export function harnessTerminalLaunchDefaults(
  family: string | undefined,
  version: string | undefined,
  preferences: HarnessLaunchPreferences
): HarnessTerminalLaunchDefaults {
  const parts = [
    preferences.fullscreen ? harnessTerminalFullscreenDefaults(family) : EMPTY_TERMINAL_DEFAULTS,
    preferences.skipPermissions
      ? harnessSkipPermissionsDefaults(family, version)
      : EMPTY_TERMINAL_DEFAULTS,
  ]
  const extra =
    family !== undefined && Object.hasOwn(preferences.extraFlags, family)
      ? (preferences.extraFlags[family] ?? [])
      : []
  return {
    args: [...parts.flatMap((part) => part.args), ...extra],
    env: Object.assign({}, ...parts.map((part) => part.env)) as Record<string, string>,
  }
}

/**
 * The launch-default variables (fullscreen, skip permissions) a harness in a sandbox still gets: plain switches with no host path,
 * typed before its command in the guest. Every other host variable stays on the host.
 */
export const GUEST_HARNESS_ENV_KEYS: ReadonlySet<string> = new Set(
  [
    ...Object.values(TERMINAL_FULLSCREEN_DEFAULTS),
    ...Object.values(SKIP_PERMISSIONS_DEFAULTS),
  ].flatMap((defaults) => Object.keys(defaults.env))
)
