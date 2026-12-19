// The harnesses ADEA can install for a person, each the way its own project installs it.
//
// ADEA bundles and pins no harness. An install from the dev view or Settings runs the harness's
// own official installer (or its npm package), so the result is an ordinary user install that
// discovery finds, the person can run from their own terminal, and that updates from Settings like
// any other harness. The installer URLs here are the ones each project documents.

export type HarnessInstallMethod =
  | Readonly<{
      kind: 'script'
      /** The official POSIX installer, run as `curl -fsSL <url> | <shell> [-s -- ...args]`. */
      url: string
      shell: 'sh' | 'bash'
      /** Flags the installer documents for an unattended run. */
      args?: readonly string[]
      /** Environment the installer documents for an unattended run, never a credential. */
      env?: Readonly<Record<string, string>>
      /** The official PowerShell installer, run as `irm <url> | iex`, when there is one. */
      windowsUrl?: string
    }>
  | Readonly<{
      kind: 'npm'
      /** Installed with the person's own npm: `npm install -g <package>@latest`. */
      package: string
    }>

export type HarnessCatalogEntry = Readonly<{
  /** The discovery family id (`pi`, `codex`, `claude-code`). */
  id: string
  displayName: string
  /** One short line on what it is, for the install picker. */
  blurb: string
  homepage: string
  /** Shown up front in the install picker; the rest sit behind Discover more. */
  preferred?: true
  /** Absent when ADEA knows no unattended install; the picker links the homepage instead. */
  install?: HarnessInstallMethod
}>

/** Preferred first, in the order the install picker shows them (Claude Code, Codex, Antigravity,
 * Pi), then the rest alphabetically. */
export const HARNESS_CATALOG: readonly HarnessCatalogEntry[] = [
  {
    id: 'claude-code',
    displayName: 'Claude Code',
    blurb: "Anthropic's coding agent. Sign in with Claude or an API key.",
    homepage: 'https://claude.com/product/claude-code',
    preferred: true,
    install: {
      kind: 'script',
      url: 'https://claude.ai/install.sh',
      shell: 'bash',
      windowsUrl: 'https://claude.ai/install.ps1',
    },
  },
  {
    id: 'codex',
    displayName: 'Codex',
    blurb: "OpenAI's coding agent. Sign in with ChatGPT or an API key.",
    homepage: 'https://developers.openai.com/codex/cli',
    preferred: true,
    install: {
      kind: 'script',
      url: 'https://chatgpt.com/codex/install.sh',
      shell: 'sh',
      windowsUrl: 'https://chatgpt.com/codex/install.ps1',
    },
  },
  {
    id: 'antigravity',
    displayName: 'Antigravity',
    blurb: "Google's coding agent. Sign in with Google.",
    homepage: 'https://antigravity.google',
    preferred: true,
    install: {
      kind: 'script',
      url: 'https://antigravity.google/cli/install.sh',
      shell: 'bash',
      windowsUrl: 'https://antigravity.google/cli/install.ps1',
    },
  },
  {
    id: 'pi',
    displayName: 'Pi',
    blurb: 'A minimal, extensible coding agent that works with any provider.',
    homepage: 'https://pi.dev',
    preferred: true,
    install: {
      kind: 'script',
      url: 'https://pi.dev/install.sh',
      shell: 'sh',
      windowsUrl: 'https://pi.dev/install.ps1',
    },
  },
  {
    id: 'auggie',
    displayName: 'Auggie',
    blurb: "Augment Code's coding agent.",
    homepage: 'https://www.augmentcode.com',
    install: { kind: 'npm', package: '@augmentcode/auggie' },
  },
  {
    id: 'copilot',
    displayName: 'Copilot CLI',
    blurb: "GitHub's coding agent for the terminal.",
    homepage: 'https://github.com/github/copilot-cli',
    install: { kind: 'npm', package: '@github/copilot' },
  },
  {
    id: 'cursor',
    displayName: 'Cursor',
    blurb: "Cursor's agent for the terminal.",
    homepage: 'https://cursor.com/cli',
    install: { kind: 'script', url: 'https://cursor.com/install', shell: 'bash' },
  },
  {
    id: 'devin',
    displayName: 'Devin',
    blurb: "Cognition's coding agent for the terminal.",
    homepage: 'https://devin.ai',
    install: {
      kind: 'script',
      url: 'https://cli.devin.ai/install.sh',
      shell: 'bash',
      windowsUrl: 'https://cli.devin.ai/install.ps1',
    },
  },
  {
    id: 'gemini',
    displayName: 'Gemini CLI',
    blurb: "Google's coding agent for the terminal.",
    homepage: 'https://github.com/google-gemini/gemini-cli',
    install: { kind: 'npm', package: '@google/gemini-cli' },
  },
  {
    id: 'goose',
    displayName: 'Goose',
    blurb: 'An open-source agent from Block that works with any provider.',
    homepage: 'https://block.github.io/goose',
    install: {
      kind: 'script',
      url: 'https://github.com/block/goose/releases/download/stable/download_cli.sh',
      shell: 'bash',
      // The installer otherwise opens `goose configure`; the person configures it on first run.
      env: { CONFIGURE: 'false' },
    },
  },
  {
    id: 'hermes',
    displayName: 'Hermes',
    blurb: "Nous Research's open-source agent.",
    homepage: 'https://github.com/NousResearch/hermes-agent',
    install: {
      kind: 'script',
      url: 'https://raw.githubusercontent.com/NousResearch/hermes-agent/main/scripts/install.sh',
      shell: 'bash',
      args: ['--skip-setup'],
    },
  },
  {
    id: 'kilo',
    displayName: 'Kilo',
    blurb: 'An open-source coding agent that works with any provider.',
    homepage: 'https://kilo.ai/cli',
    install: { kind: 'script', url: 'https://kilo.ai/cli/install', shell: 'bash' },
  },
  {
    id: 'kiro',
    displayName: 'Kiro',
    blurb: "Amazon's coding agent for the terminal.",
    homepage: 'https://kiro.dev/cli',
    install: { kind: 'script', url: 'https://cli.kiro.dev/install', shell: 'bash' },
  },
  {
    id: 'opencode',
    displayName: 'OpenCode',
    blurb: 'An open-source coding agent that works with any provider.',
    homepage: 'https://opencode.ai',
    install: { kind: 'script', url: 'https://opencode.ai/install', shell: 'bash' },
  },
  {
    id: 'qwen',
    displayName: 'Qwen Code',
    blurb: "Alibaba's coding agent for the terminal.",
    homepage: 'https://github.com/QwenLM/qwen-code',
    install: { kind: 'npm', package: '@qwen-code/qwen-code' },
  },
]

/**
 * The families a machine starts a session on when nothing chose one, in the order Adea prefers
 * them until the person arranges their own in Settings: Pi first, then the coding harnesses. The
 * window's harness order starts from this list (workspace-ui `harnessFamilyOrder`), and the desktop
 * shell, which cannot read that order, uses it as it is.
 */
export const HARNESS_FAMILY_ORDER = [
  'pi',
  'claude-code',
  'codex',
  'antigravity',
  'opencode',
  'cursor',
  'kiro',
  'devin',
  'hermes',
  'kilo',
  'gemini',
  'qwen',
  'goose',
  'copilot',
  'auggie',
] as const

export function harnessCatalogEntry(id: string): HarnessCatalogEntry | undefined {
  return HARNESS_CATALOG.find((entry) => entry.id === id)
}

/** True when ADEA can install the harness with one click on this platform. */
export function harnessInstallable(id: string, platform: string): boolean {
  const install = harnessCatalogEntry(id)?.install
  if (!install) return false
  if (platform === 'win32') return install.kind === 'npm' || install.windowsUrl !== undefined
  return true
}

/** The catalog id of a family an SSH machine scan names (`claude` is `claude-code` here). */
const MACHINE_FAMILY_CATALOG_ID: Readonly<Record<string, string>> = {
  agy: 'antigravity',
  claude: 'claude-code',
  'cursor-agent': 'cursor',
  'kiro-cli': 'kiro',
}

/**
 * The POSIX command that installs a harness the way its own project documents, for a machine ADEA
 * cannot install on itself (an SSH machine): the person runs it there. Running it again repairs a
 * partial install. Undefined when ADEA knows no unattended install.
 */
export function harnessInstallCommand(family: string): string | undefined {
  const install = harnessCatalogEntry(MACHINE_FAMILY_CATALOG_ID[family] ?? family)?.install
  if (!install) return undefined
  if (install.kind === 'npm') return `npm install -g ${install.package}@latest`
  const env = Object.entries(install.env ?? {}).map(([key, value]) => `${key}=${value} `)
  const args = install.args?.length ? ` -s -- ${install.args.join(' ')}` : ''
  return `curl -fsSL ${install.url} | ${env.join('')}${install.shell}${args}`
}
