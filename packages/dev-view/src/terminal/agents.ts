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

/**
 * Per-family fullscreen TUI launch commands for the terminal toolbar launch menu, matching
 * `harnessTerminalFullscreenDefaults` in the desktop host.
 */
const FULLSCREEN_HARNESS_COMMANDS: Readonly<Record<string, string>> = {
  'claude-code': 'env CLAUDE_CODE_NO_FLICKER=1 claude',
  codex: `codex -c 'tui.alternate_screen="always"'`,
  antigravity: `agy --settings '{"altScreenMode":"always"}'`,
  hermes: 'env HERMES_TUI=1 hermes',
  kiro: 'env KIRO_CHAT_UI=tui kiro-cli',
}

/** The command that starts a harness family in a shell, defaulting to fullscreen TUI mode where supported. */
export function harnessCommand(id: string): string | undefined {
  const base = Object.entries(AGENTS).find(([, agent]) => agent.id === id)?.[0]
  if (!base) return undefined
  return Object.hasOwn(FULLSCREEN_HARNESS_COMMANDS, id) ? FULLSCREEN_HARNESS_COMMANDS[id] : base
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

/** Command name to non-agent TUI/CLI program id (matching `thesvg-subset.json`) and display name. */
const TERMINAL_PROGRAMS: Readonly<Record<string, CliAgent>> = {
  // Editors & TUIs
  nvim: { id: 'neovim', name: 'Neovim' },
  neovim: { id: 'neovim', name: 'Neovim' },
  vim: { id: 'vim', name: 'Vim' },
  vi: { id: 'vim', name: 'Vim' },
  hx: { id: 'helix', name: 'Helix' },
  helix: { id: 'helix', name: 'Helix' },
  emacs: { id: 'emacs', name: 'Emacs' },
  nano: { id: 'nano', name: 'Nano' },
  micro: { id: 'micro', name: 'Micro' },
  zed: { id: 'zed', name: 'Zed' },
  code: { id: 'vscode', name: 'VS Code' },
  htop: { id: 'htop', name: 'htop' },
  bat: { id: 'bat', name: 'bat' },
  delta: { id: 'delta', name: 'delta' },
  fx: { id: 'fx', name: 'fx' },
  tmux: { id: 'tmux', name: 'tmux' },
  // Git & forges
  git: { id: 'git', name: 'Git' },
  gh: { id: 'github', name: 'GitHub CLI' },
  glab: { id: 'gitlab', name: 'GitLab CLI' },
  // JS/TS & web
  bun: { id: 'bun', name: 'Bun' },
  node: { id: 'node', name: 'Node.js' },
  nodejs: { id: 'node', name: 'Node.js' },
  deno: { id: 'deno', name: 'Deno' },
  npm: { id: 'npm', name: 'npm' },
  pnpm: { id: 'pnpm', name: 'pnpm' },
  yarn: { id: 'yarn', name: 'Yarn' },
  vite: { id: 'vite', name: 'Vite' },
  turbo: { id: 'turbo', name: 'Turbo' },
  expo: { id: 'expo', name: 'Expo' },
  // Languages & runtimes
  python: { id: 'python', name: 'Python' },
  python3: { id: 'python', name: 'Python' },
  ipython: { id: 'python', name: 'IPython' },
  uv: { id: 'uv', name: 'uv' },
  poetry: { id: 'poetry', name: 'Poetry' },
  conda: { id: 'conda', name: 'Conda' },
  jupyter: { id: 'jupyter', name: 'Jupyter' },
  cargo: { id: 'rust', name: 'Cargo' },
  rustc: { id: 'rust', name: 'Rust' },
  rustup: { id: 'rust', name: 'Rustup' },
  go: { id: 'go', name: 'Go' },
  elixir: { id: 'elixir', name: 'Elixir' },
  iex: { id: 'elixir', name: 'IEx' },
  mix: { id: 'elixir', name: 'Mix' },
  erl: { id: 'erlang', name: 'Erlang' },
  julia: { id: 'julia', name: 'Julia' },
  kotlin: { id: 'kotlin', name: 'Kotlin' },
  kotlinc: { id: 'kotlin', name: 'Kotlin' },
  dart: { id: 'dart', name: 'Dart' },
  flutter: { id: 'flutter', name: 'Flutter' },
  ruby: { id: 'ruby', name: 'Ruby' },
  irb: { id: 'ruby', name: 'IRB' },
  bundle: { id: 'ruby', name: 'Bundler' },
  rails: { id: 'rails', name: 'Rails' },
  php: { id: 'php', name: 'PHP' },
  java: { id: 'java', name: 'Java' },
  dotnet: { id: 'dotnet', name: '.NET' },
  swift: { id: 'swift', name: 'Swift' },
  zig: { id: 'zig', name: 'Zig' },
  crystal: { id: 'crystal', name: 'Crystal' },
  clang: { id: 'c', name: 'Clang' },
  gcc: { id: 'c', name: 'GCC' },
  'clang++': { id: 'cpp', name: 'Clang++' },
  'g++': { id: 'cpp', name: 'G++' },
  gleam: { id: 'gleam', name: 'Gleam' },
  ocaml: { id: 'ocaml', name: 'OCaml' },
  opam: { id: 'ocaml', name: 'opam' },
  ghci: { id: 'haskell', name: 'GHCi' },
  cabal: { id: 'haskell', name: 'Cabal' },
  stack: { id: 'haskell', name: 'Stack' },
  scala: { id: 'scala', name: 'Scala' },
  sbt: { id: 'scala', name: 'sbt' },
  lua: { id: 'lua', name: 'Lua' },
  luajit: { id: 'lua', name: 'LuaJIT' },
  // Databases
  psql: { id: 'postgresql', name: 'psql' },
  postgres: { id: 'postgresql', name: 'PostgreSQL' },
  mysql: { id: 'mysql', name: 'MySQL' },
  sqlite3: { id: 'sqlite', name: 'SQLite' },
  'redis-cli': { id: 'redis', name: 'Redis' },
  mongosh: { id: 'mongodb', name: 'MongoDB' },
  mongo: { id: 'mongodb', name: 'MongoDB' },
  duckdb: { id: 'duckdb', name: 'DuckDB' },
  'clickhouse-client': { id: 'clickhouse', name: 'ClickHouse' },
  supabase: { id: 'supabase', name: 'Supabase' },
  prisma: { id: 'prisma', name: 'Prisma' },
  'drizzle-kit': { id: 'drizzle', name: 'Drizzle' },
  // Containers, cloud & DevOps
  docker: { id: 'docker', name: 'Docker' },
  'docker-compose': { id: 'docker', name: 'Docker Compose' },
  kubectl: { id: 'kubernetes', name: 'kubectl' },
  k9s: { id: 'kubernetes', name: 'k9s' },
  podman: { id: 'podman', name: 'Podman' },
  helm: { id: 'helm', name: 'Helm' },
  terraform: { id: 'terraform', name: 'Terraform' },
  ansible: { id: 'ansible', name: 'Ansible' },
  'ansible-playbook': { id: 'ansible', name: 'Ansible' },
  vagrant: { id: 'vagrant', name: 'Vagrant' },
  pulumi: { id: 'pulumi', name: 'Pulumi' },
  nix: { id: 'nix', name: 'Nix' },
  wrangler: { id: 'cloudflare', name: 'Wrangler' },
  cloudflared: { id: 'cloudflare', name: 'Cloudflare' },
  aws: { id: 'aws', name: 'AWS CLI' },
  az: { id: 'azure', name: 'Azure CLI' },
  gcloud: { id: 'gcp', name: 'gcloud' },
  vercel: { id: 'vercel', name: 'Vercel' },
  netlify: { id: 'netlify', name: 'Netlify' },
  railway: { id: 'railway', name: 'Railway' },
  fly: { id: 'fly', name: 'Fly.io' },
  flyctl: { id: 'fly', name: 'Fly.io' },
  heroku: { id: 'heroku', name: 'Heroku' },
  render: { id: 'render', name: 'Render' },
  doctl: { id: 'digitalocean', name: 'DigitalOcean' },
  caddy: { id: 'caddy', name: 'Caddy' },
  nginx: { id: 'nginx', name: 'NGINX' },
  traefik: { id: 'traefik', name: 'Traefik' },
  consul: { id: 'consul', name: 'Consul' },
  vault: { id: 'vault', name: 'Vault' },
  tailscale: { id: 'tailscale', name: 'Tailscale' },
  ngrok: { id: 'ngrok', name: 'ngrok' },
  stripe: { id: 'stripe', name: 'Stripe CLI' },
  depot: { id: 'depot', name: 'Depot' },
  brew: { id: 'homebrew', name: 'Homebrew' },
  bazel: { id: 'bazel', name: 'Bazel' },
  gradle: { id: 'gradle', name: 'Gradle' },
  gradlew: { id: 'gradle', name: 'Gradle' },
  cmake: { id: 'cmake', name: 'CMake' },
  make: { id: 'make', name: 'Make' },
  adb: { id: 'android', name: 'ADB' },
  ssh: { id: 'ssh', name: 'SSH' },
  curl: { id: 'curl', name: 'curl' },
  http: { id: 'httpie', name: 'HTTPie' },
  httpie: { id: 'httpie', name: 'HTTPie' },
  // Extra AI/model CLIs
  ollama: { id: 'ollama', name: 'Ollama' },
  cline: { id: 'cline', name: 'Cline' },
  junie: { id: 'junie', name: 'Junie' },
  grok: { id: 'grok', name: 'Grok' },
  mistral: { id: 'mistral', name: 'Mistral' },
  coder: { id: 'coder', name: 'Coder' },
  modal: { id: 'modal', name: 'Modal' },
  'huggingface-cli': { id: 'huggingface', name: 'Hugging Face' },
}

const PROGRAM_WRAPPERS = new Set(['env', 'sudo', 'command', 'exec', 'time', 'watch'])

/**
 * The TUI/CLI program or AI agent a command line runs, for session tab tiles and labels.
 * Unlike `detectCliAgent`, this recognizes general TUIs and developer CLIs too.
 */
export function detectTerminalProgram(line: string | undefined): CliAgent | undefined {
  if (!line) return undefined
  const agent = detectCliAgent(line)
  if (agent) return agent
  const words = commandWords(line.trim())
  let index = 0
  while (index < words.length) {
    const word = words[index]!
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word) || word.startsWith('-')) {
      index++
      continue
    }
    const name = word
      .split('/')
      .pop()!
      .toLowerCase()
      .replace(/\.exe$/, '')
    if (PROGRAM_WRAPPERS.has(name)) {
      index++
      continue
    }
    return Object.hasOwn(TERMINAL_PROGRAMS, name) ? TERMINAL_PROGRAMS[name] : undefined
  }
  return undefined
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
}): CliAgent | undefined {
  const running = input.block?.state === 'running'
  const detected = running && input.block?.command ? detectCliAgent(input.block.command) : undefined
  if (!input.program) return detected
  if (!input.shellReports || input.block === undefined) return input.program
  return running ? (detected ?? input.program) : undefined
}
