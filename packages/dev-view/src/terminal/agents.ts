// Which CLI coding agent a command line starts, for the agent toolbar.
//
// Detection reads only the command line the authenticated shell wrapper
// reported at preexec (or a harness the host started). It never guesses from
// screen output. Any agent works with the toolbar; the names here only label it.

/** Command name to the harness id (as Adea's harness marks name it) and its display name. */
const AGENTS: Readonly<Record<string, CliAgent>> = {
  agy: { id: 'antigravity', name: 'Antigravity' },
  aider: { id: 'aider', name: 'Aider' },
  amp: { id: 'amp', name: 'Amp' },
  auggie: { id: 'auggie', name: 'Auggie' },
  claude: { id: 'claude-code', name: 'Claude Code' },
  codex: { id: 'codex', name: 'Codex' },
  copilot: { id: 'copilot', name: 'Copilot CLI' },
  crush: { id: 'crush', name: 'Crush' },
  'cursor-agent': { id: 'cursor', name: 'Cursor Agent' },
  devin: { id: 'devin', name: 'Devin' },
  droid: { id: 'droid', name: 'Droid' },
  gemini: { id: 'gemini', name: 'Gemini CLI' },
  goose: { id: 'goose', name: 'Goose' },
  hermes: { id: 'hermes', name: 'Hermes' },
  kilo: { id: 'kilo', name: 'Kilo Code' },
  kilocode: { id: 'kilo', name: 'Kilo Code' },
  kimi: { id: 'kimi', name: 'Kimi CLI' },
  'kiro-cli': { id: 'kiro', name: 'Kiro' },
  // The chat process `kiro-cli` starts in the headless bundle: what the terminal's foreground names.
  'kiro-cli-chat': { id: 'kiro', name: 'Kiro' },
  // Kiro Crew's CLI (`kirocrew chat`), an inline REPL under Kiro's mark.
  kirocrew: { id: 'kiro', name: 'Kiro Crew' },
  'kiro-crew': { id: 'kiro', name: 'Kiro Crew' },
  opencode: { id: 'opencode', name: 'OpenCode' },
  pi: { id: 'pi', name: 'Pi' },
  qwen: { id: 'qwen', name: 'Qwen Code' },
}

export type CliAgent = Readonly<{ id: string; name: string }>

/**
 * The agent for a harness family the host reports (a harness it started as a terminal's
 * program), with the host's display name when ADEA does not know the family.
 */
export function cliAgentForHarness(family: string, displayName?: string): CliAgent {
  return (
    Object.values(AGENTS).find((agent) => agent.id === family) ?? {
      id: family,
      name: displayName ?? family,
    }
  )
}

/** The agent a harness's person-facing name stands for (`Pi`, `Claude Code`); undefined if none. */
export function cliAgentNamed(name: string | undefined): CliAgent | undefined {
  const wanted = name?.trim().toLowerCase()
  if (!wanted) return undefined
  return Object.values(AGENTS).find((agent) => agent.name.toLowerCase() === wanted)
}

/**
 * Agents with a full-screen TUI quit on Ctrl+C pressed twice: the first clears the draft or stops
 * the turn and arms the quit, the next quits. A typed slash command is not reliable there: the
 * command palette opens on "/" and completes as the keys arrive, so Enter can run the entry it had
 * highlighted (Codex's resume picker) instead of the quit.
 */
const CTRL_C_QUIT: ReadonlySet<string> = new Set([
  'claude-code',
  'codex',
  'copilot',
  'gemini',
  'opencode',
  'qwen',
])

/** Line-based prompts that read a whole typed line, where the documented command is reliable. */
const EXIT_COMMANDS: Readonly<Record<string, string>> = {
  aider: '/exit',
  goose: '/exit',
}

/** Ctrl+C presses End sends at most: a turn to stop, a draft to clear, then the quit itself. */
const CTRL_C_PRESSES = 3
/** Long enough for the TUI to arm its quit, short enough to land inside its confirm window. */
const CTRL_C_GAP_MS = 250

/**
 * What End types to quit an agent and get back to the shell: each step is written in turn, `gapMs`
 * apart, and the pane stops as soon as the agent has quit (so a spare Ctrl+C never reaches the
 * shell once it is back).
 */
export type AgentExitPlan = Readonly<{ steps: readonly string[]; gapMs: number }>

/** Agents that quit on Ctrl+D pressed twice (the first clears or arms, the second exits). */
const DOUBLE_CTRL_D_QUIT: ReadonlySet<string> = new Set(['antigravity'])

export function agentExitPlan(id: string): AgentExitPlan {
  if (CTRL_C_QUIT.has(id))
    return { steps: Array.from({ length: CTRL_C_PRESSES }, () => '\x03'), gapMs: CTRL_C_GAP_MS }
  if (DOUBLE_CTRL_D_QUIT.has(id)) return { steps: ['\x04', '\x04'], gapMs: CTRL_C_GAP_MS }
  const command = Object.hasOwn(EXIT_COMMANDS, id) ? EXIT_COMMANDS[id] : undefined
  // Enter goes separately so the prompt sees the finished command first.
  if (command) return { steps: [command, '\r'], gapMs: 30 }
  // Most CLIs quit on Ctrl+D at an empty prompt.
  return { steps: ['\x04'], gapMs: 0 }
}

/** The agent a bare command name starts (`agy`, `claude`), if it is one ADEA knows. */
export function agentOfCommandName(name: string): CliAgent | undefined {
  return Object.hasOwn(AGENTS, name) ? AGENTS[name] : undefined
}

/** The command name that starts a harness family (`agy` for Antigravity). */
export function harnessCommandName(id: string): string | undefined {
  return Object.entries(AGENTS).find(([, agent]) => agent.id === id)?.[0]
}

/** Runners that start another program named by their next argument. */
const RUNNERS = new Set(['npx', 'bunx', 'pnpx', 'uvx', 'env', 'command', 'exec', 'nohup', 'time'])
const RUNNER_SUBCOMMANDS: Readonly<Record<string, readonly string[]>> = {
  pnpm: ['dlx', 'exec'],
  yarn: ['dlx', 'exec'],
  npm: ['exec', 'x'],
  bun: ['x'],
}

/** The variables a PowerShell line sets before its command (`$env:NAME='value'; claude`). */
const POWERSHELL_ENV = /^\s*(?:\$env:\w+\s*=\s*(?:'[^']*'|[^\s;']+)\s*;\s*)+/i

/** Splits a command line into words, honouring simple quotes; enough to find the program. */
export function commandWords(line: string): string[] {
  const words: string[] = []
  let current = ''
  let quote: '"' | "'" | null = null
  let started = false
  for (const char of line.replace(POWERSHELL_ENV, '')) {
    if (quote) {
      if (char === quote) quote = null
      else current += char
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      started = true
      continue
    }
    if (char === ' ' || char === '\t') {
      if (started) words.push(current)
      current = ''
      started = false
      continue
    }
    if (char === ';' || char === '|' || char === '&') break
    current += char
    started = true
  }
  if (started) words.push(current)
  return words
}

/** The base executable name of a command line (skipping env assignments and wrappers), e.g. `nvim`. */
export function commandProgramName(line: string): string | undefined {
  const words = commandWords(line.trim())
  let index = 0
  while (index < words.length) {
    const word = words[index]!
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word) || word.startsWith('-')) {
      index++
      continue
    }
    const name = word.split('/').pop()!
    if (RUNNERS.has(name)) {
      index++
      continue
    }
    const subcommands = Object.hasOwn(RUNNER_SUBCOMMANDS, name)
      ? RUNNER_SUBCOMMANDS[name]
      : undefined
    if (subcommands && subcommands.includes(words[index + 1] ?? '')) {
      index += 2
      continue
    }
    return name || undefined
  }
  return undefined
}

/**
 * The agent a process is, by the name the terminal's foreground reports for it (a bare executable
 * name, at most a path): `kiro-cli-chat`, `devin`, `claude`. Undefined for any other process,
 * including the interpreters and shells that only host one.
 */
export function cliAgentOfProcess(name: string | undefined): CliAgent | undefined {
  const bare = name
    ?.trim()
    .split(/[\\/]/)
    .pop()
    ?.toLowerCase()
    .replace(/\.exe$/, '')
  if (!bare) return undefined
  return Object.hasOwn(AGENTS, bare) ? AGENTS[bare] : undefined
}

/** The agent a command line starts; undefined for any other command. */
export function detectCliAgent(line: string): CliAgent | undefined {
  const words = commandWords(line.trim())
  let index = 0
  while (index < words.length) {
    const word = words[index]!
    // Leading VAR=value assignments and runner flags.
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word) || word.startsWith('-')) {
      index++
      continue
    }
    const name = word
      .split('/')
      .pop()!
      .replace(/@.*$/, '')
      .replace(/^@[^/]*\//, '')
    if (RUNNERS.has(name)) {
      index++
      continue
    }
    const subcommands = Object.hasOwn(RUNNER_SUBCOMMANDS, name)
      ? RUNNER_SUBCOMMANDS[name]
      : undefined
    if (subcommands && subcommands.includes(words[index + 1] ?? '')) {
      index += 2
      continue
    }
    // An interpreter running a script (`node …/cli.js`): the script names the program.
    if (
      INTERPRETERS.has(name) &&
      words[index + 1] !== undefined &&
      !words[index + 1]!.startsWith('-')
    ) {
      const script = words[index + 1]!
      return packagedAgent(script) ?? installedAgent(script)
    }
    return (
      (Object.hasOwn(AGENTS, name) ? AGENTS[name] : undefined) ??
      scopedAgent(word) ??
      packagedAgent(word) ??
      installedAgent(word)
    )
  }
  return undefined
}

/** Folder names an agent's own installs use, beside its command name. */
const INSTALL_FOLDERS: Readonly<Record<string, CliAgent>> = {
  ...AGENTS,
  antigravity: AGENTS.agy!,
  'claude-code': AGENTS.claude!,
  'gemini-cli': AGENTS.gemini!,
}

/** A file named by a version, as self-updating CLIs name each install (`2.1.334`, `v0.5.0`). */
const VERSION_FILE = /^v?\d+(?:\.\d+)+(?:[-+][0-9A-Za-z.-]+)?$/
/** A platform suffix on a native build (`codex-aarch64-apple-darwin`, `claude-darwin-arm64`). */
const PLATFORM_SUFFIX = /^(?:x86_64|aarch64|arm64|x64|darwin|linux|macos|apple|unknown)(?:[-_].*)?$/

/**
 * The agent behind an executable path whose file name alone does not say: a versioned install
 * (`~/.local/share/claude/versions/2.1.334`, `~/.codex/versions/0.5.0/codex`), or a native build
 * named for its platform (`…/codex-aarch64-apple-darwin`). Read from the path's own segments, the
 * nearest folder that names an agent winning; a plain file in a folder of that name (a user called
 * `claude`) is not one.
 */
function installedAgent(word: string): CliAgent | undefined {
  const segments = word.split('/').filter((segment) => segment !== '')
  const file = segments.at(-1)
  if (!file || segments.length < 2) return undefined
  for (const [command, agent] of Object.entries(AGENTS))
    if (file.startsWith(`${command}-`) && PLATFORM_SUFFIX.test(file.slice(command.length + 1)))
      return agent
  if (!VERSION_FILE.test(file)) return undefined
  for (let index = segments.length - 2; index >= 0; index--) {
    const folder = segments[index]!.replace(/^\./, '')
    const agent = Object.hasOwn(INSTALL_FOLDERS, folder) ? INSTALL_FOLDERS[folder] : undefined
    if (agent) return agent
  }
  return undefined
}

/** Programs that run the script named by their next argument. */
const INTERPRETERS = new Set(['node', 'bun', 'deno', 'tsx'])

/**
 * The npm packages each agent installs as. The host types a harness by its real path, and an npm
 * install's real path is the package's own entry script (`…/node_modules/@earendil-works/
 * pi-coding-agent/dist/cli.js` for `pi`), whose file name says nothing.
 */
const AGENT_PACKAGES: Readonly<Record<string, CliAgent>> = {
  '@anthropic-ai/claude-code': AGENTS.claude!,
  '@openai/codex': AGENTS.codex!,
  'opencode-ai': AGENTS.opencode!,
  '@earendil-works/pi-coding-agent': AGENTS.pi!,
  '@mariozechner/pi-coding-agent': AGENTS.pi!,
  '@google/gemini-cli': AGENTS.gemini!,
  '@qwen-code/qwen-code': AGENTS.qwen!,
  '@github/copilot': AGENTS.copilot!,
  '@kilocode/cli': AGENTS.kilo!,
  '@augmentcode/auggie': AGENTS.auggie!,
  '@sourcegraph/amp': AGENTS.amp!,
  '@charmland/crush': AGENTS.crush!,
}

/**
 * The agent whose npm package holds this path: the package folder after the last `node_modules`
 * (two segments for a scoped one). Undefined for any other path.
 */
function packagedAgent(word: string): CliAgent | undefined {
  const segments = word.split(/[\\/]/).filter((segment) => segment !== '')
  const at = segments.lastIndexOf('node_modules')
  if (at < 0 || at + 1 >= segments.length) return undefined
  const first = segments[at + 1]!
  const name = first.startsWith('@') ? `${first}/${segments[at + 2] ?? ''}` : first
  if (Object.hasOwn(AGENT_PACKAGES, name)) return AGENT_PACKAGES[name]
  return Object.hasOwn(AGENTS, name) ? AGENTS[name] : undefined
}

/** Packages run by their scoped npm name, such as @openai/codex or @anthropic-ai/claude-code. */
function scopedAgent(word: string): CliAgent | undefined {
  const bare = word.replace(/(.)@[^/@]*$/, '$1')
  return Object.hasOwn(AGENT_PACKAGES, bare) ? AGENT_PACKAGES[bare] : undefined
}

/**
 * The agent a terminal runs now. `program` is the harness the host started in it (a new
 * session's default harness), until it quit back to its shell. An older host runs it as the
 * terminal's program, where no shell reports anything; a newer host types it at the shell's
 * prompt, where it is the command running there (named by the host, since its executable can be
 * a versioned file the command line does not recognise). A pane that attached while it ran and
 * has seen no prompt or command since (no block yet) still shows it: the host's live run is bound
 * to this terminal, so the harness is what runs. Otherwise the agent is found from the command
 * line the shell reported.
 */
export function runningCliAgent(input: {
  block: Readonly<{ state: string; command?: string }> | undefined
  /** The shell wrapper reports commands (prompt, start, finish) in this terminal. */
  shellReports: boolean
  program?: CliAgent
  /**
   * The process in the terminal's foreground (Herdr Core's report), which names an agent the
   * command line does not: an alias or function (`k` for `kiro-cli`), a launcher that hands over
   * to another process (`kiro-cli` to `kiro-cli-chat`), or a shell that reports no commands.
   * It is live, whatever state the shell's own reports are in: a command whose start the shell
   * never reported (its hooks swallowed the mark, a pane that attached mid-run) still runs it. The
   * caller drops a report its command's end made stale. The pane's header and its session tab
   * read the same report, so all of them name the same agent.
   */
  foreground?: string
  /**
   * The shell is still at the prompt the host's harness was typed at, so the harness runs there
   * (a shell whose hooks swallow the "command started" mark, systemd's OSC 3008 PS0 on Arch).
   */
  atProgramPrompt?: boolean
}): CliAgent | undefined {
  const running = input.block?.state === 'running'
  const fromForeground = input.foreground ? cliAgentOfProcess(input.foreground) : undefined
  const detected =
    (running && input.block?.command ? detectCliAgent(input.block.command) : undefined) ??
    fromForeground
  if (!input.program) return detected
  if (!input.shellReports || input.block === undefined) return input.program
  if (running) return detected ?? input.program
  // A shell whose hooks swallowed the "command started" mark (systemd's OSC 3008 PS0 on Arch)
  // still has the host's harness in front. Claude Code's foreground is its versioned install
  // (`2.1.346`), which names no agent: while one is in front it is the host's harness, and the
  // pane's header said "Terminal" (adea#399).
  // Still at the prompt the harness was typed at, whatever Core names in front (Claude Code's
  // versioned file, `node` for Pi or Codex, or no report at all) and wherever the shell missed
  // its start: the session was launched as that harness, and its run is live in this terminal.
  // The !1819 rule alone left the header at "Terminal" on the same Arch device (Dec 18 re-run).
  if (input.atProgramPrompt) return fromForeground ?? input.program
  const foreground = input.foreground?.trim().split(/[\\/]/).pop()
  return fromForeground ?? (foreground && VERSION_FILE.test(foreground) ? input.program : undefined)
}
