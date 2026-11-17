// Which CLI coding agent a command line starts, for the agent toolbar.
//
// Detection reads only the command line the authenticated shell wrapper
// reported at preexec (or a harness the host started). It never guesses from
// screen output. Any agent works with the toolbar; the names here only label it.

/** Command name to the harness id (as Adea's harness marks name it) and its display name. */
const AGENTS: Readonly<Record<string, CliAgent>> = {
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
  opencode: { id: 'opencode', name: 'OpenCode' },
  pi: { id: 'pi', name: 'Pi' },
  qwen: { id: 'qwen', name: 'Qwen Code' },
}

export type CliAgent = Readonly<{ id: string; name: string }>

/** The agent for a display name a host reports (a harness terminal), else a generic one. */
export function cliAgentNamed(name: string): CliAgent {
  return (
    Object.values(AGENTS).find((agent) => agent.name === name) ?? { id: name.toLowerCase(), name }
  )
}

/**
 * The command each agent quits on. Most CLIs quit on Ctrl+D at an empty prompt; these take a
 * slash command instead (or need Ctrl+D twice), so they get the command they document.
 */
const EXIT_COMMANDS: Readonly<Record<string, string>> = {
  aider: '/exit',
  'claude-code': '/exit',
  codex: '/quit',
  gemini: '/quit',
  goose: '/exit',
  opencode: '/exit',
  qwen: '/quit',
}

/** What to type to end an agent session and get back to the shell. */
export function agentExitInput(id: string): string {
  const command = EXIT_COMMANDS[id]
  return command ? `${command}\r` : '\x04'
}

/** The command that starts a harness family in a shell, such as `claude` for claude-code. */
export function harnessCommand(id: string): string | undefined {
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

/** Splits a command line into words, honouring simple quotes; enough to find the program. */
export function commandWords(line: string): string[] {
  const words: string[] = []
  let current = ''
  let quote: '"' | "'" | null = null
  let started = false
  for (const char of line) {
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
    const subcommands = RUNNER_SUBCOMMANDS[name]
    if (subcommands && subcommands.includes(words[index + 1] ?? '')) {
      index += 2
      continue
    }
    return AGENTS[name] ?? scopedAgent(word)
  }
  return undefined
}

/** Packages run by their scoped npm name, such as @openai/codex or @anthropic-ai/claude-code. */
function scopedAgent(word: string): CliAgent | undefined {
  const bare = word.replace(/@[^/@]*$/, '')
  if (bare === '@openai/codex') return AGENTS.codex
  if (bare === '@anthropic-ai/claude-code') return AGENTS.claude
  if (bare === '@google/gemini-cli') return AGENTS.gemini
  return undefined
}
