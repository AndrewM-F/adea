/**
 * Extracts our curated subset of developer, TUI, CLI, and AI harness icons from
 * `@iconify-json/thesvg-color` (MIT) into `src/app-icons/thesvg-subset.json`, so the app ships
 * only the ~140 relevant icons (~85 kB gzipped, lazy-loaded) instead of all 5,300+ brand logos.
 *
 * Run from repo root: `bun packages/dev-view/scripts/generate-app-icons.ts`
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'

import thesvg from '@iconify-json/thesvg-color/icons.json'

export type TheSvgSpec = string | Readonly<{ light: string; dark: string }>

export const THESVG_CATALOG: Readonly<Record<string, TheSvgSpec>> = {
  // AI harnesses & models
  'claude-code': 'claude',
  codex: { light: 'openai-light', dark: 'openai-dark' },
  antigravity: 'google-antigravity',
  opencode: 'opencode',
  cursor: { light: 'cursor-light', dark: 'cursor-dark' },
  copilot: { light: 'github-copilot-light', dark: 'github-copilot-dark' },
  gemini: 'google-gemini',
  goose: 'goose-codename',
  qwen: { light: 'qwen-light', dark: 'qwen-dark' },
  kilo: { light: 'kilo-code-light', dark: 'kilo-code-dark' },
  kiro: 'kiro',
  devin: 'devin',
  hermes: 'hermes',
  amp: 'amp',
  kimi: 'kimi',
  cline: 'cline',
  junie: 'junie',
  grok: { light: 'grok-light', dark: 'grok-dark' },
  mistral: 'mistral',
  ollama: { light: 'ollama-light', dark: 'ollama-dark' },
  windsurf: { light: 'windsurf-light', dark: 'windsurf-dark' },
  mastra: { light: 'mastra-light', dark: 'mastra-dark' },
  deepseek: 'deepseek',
  perplexity: 'perplexity',
  huggingface: 'hugging-face',
  meta: 'meta',
  modal: 'modal',
  coder: 'coder',

  // Editors & TUIs
  neovim: 'neovim',
  vim: 'vim',
  helix: 'helix',
  emacs: 'gnu-emacs',
  nano: 'nano',
  micro: 'micro-editor',
  zed: { light: 'zed-light', dark: 'zed-dark' },
  vscode: 'visual-studio-code',
  htop: 'htop',
  bat: 'bat',
  delta: 'delta',
  fx: 'fx',
  tmux: 'tmux',
  starship: 'starship',
  lazyvim: 'lazyvim',

  // Shells
  fish: 'fish-shell',
  zsh: 'zsh',
  bash: 'gnu-bash',
  powershell: 'powershell',

  // Git & VCS
  git: 'git',
  github: { light: 'github-light', dark: 'github-dark' },
  gitlab: 'gitlab',

  // JS/TS & Web
  bun: 'bun',
  node: 'nodedotjs',
  deno: { light: 'deno-light', dark: 'deno-dark' },
  npm: 'npm',
  pnpm: { light: 'pnpm-light', dark: 'pnpm-dark' },
  yarn: 'yarn',
  vite: 'vite',
  turbo: 'turbo',
  expo: 'expo',

  // Languages & Runtimes
  python: 'python',
  uv: 'uv',
  poetry: 'poetry',
  conda: 'anaconda',
  jupyter: 'jupyter',
  rust: { light: 'rust-light', dark: 'rust-dark' },
  go: { light: 'go-light', dark: 'go-dark' },
  elixir: 'elixir',
  erlang: 'erlang',
  julia: 'julia',
  kotlin: 'kotlin',
  dart: 'dart',
  flutter: 'flutter',
  ruby: 'ruby',
  rails: 'ruby-on-rails',
  php: { light: 'php-light', dark: 'php-dark' },
  java: 'java',
  dotnet: 'dotnet',
  swift: 'swift',
  zig: 'zig',
  crystal: 'crystal',
  c: 'c',
  cpp: 'cplusplus',
  gleam: 'gleam',
  ocaml: 'ocaml',
  haskell: 'haskell',
  scala: 'scala',
  lua: 'lua',

  // Databases
  postgresql: 'postgresql',
  mysql: { light: 'mysql-light', dark: 'mysql-dark' },
  sqlite: 'sqlite',
  redis: 'redis',
  mongodb: { light: 'mongodb-light', dark: 'mongodb-dark' },
  duckdb: 'duckdb',
  clickhouse: 'clickhouse',
  supabase: 'supabase',
  prisma: { light: 'prisma-light', dark: 'prisma-dark' },
  drizzle: 'drizzle',

  // Containers, Cloud & DevOps
  docker: 'docker',
  kubernetes: 'kubernetes',
  podman: 'podman',
  helm: 'helm',
  terraform: 'terraform',
  ansible: 'ansible',
  vagrant: 'vagrant',
  pulumi: 'pulumi',
  nix: 'nixos',
  cloudflare: 'cloudflare',
  aws: 'aws',
  azure: 'microsoft-azure',
  gcp: 'google-cloud',
  vercel: { light: 'vercel-light', dark: 'vercel-dark' },
  netlify: 'netlify',
  railway: { light: 'railway-light', dark: 'railway-dark' },
  fly: 'fly',
  heroku: 'heroku',
  render: 'render',
  digitalocean: 'digitalocean',
  datadog: 'datadog',
  grafana: 'grafana',
  prometheus: 'prometheus',
  sentry: 'sentry',
  caddy: 'caddy',
  nginx: 'nginx',
  traefik: 'traefik',
  envoy: 'envoy-proxy',
  consul: 'consul',
  vault: 'vault',
  tailscale: 'tailscale',
  ngrok: { light: 'ngrok-light', dark: 'ngrok-dark' },
  stripe: 'stripe',
  depot: { light: 'depot-light', dark: 'depot-dark' },
  buildkite: 'buildkite',
  homebrew: 'homebrew',
  bazel: 'bazel',
  gradle: 'gradle',
  cmake: 'cmake',
  make: 'make',
  android: 'android',
  ssh: 'ssh',
  curl: 'curl',
  httpie: 'httpie',
}

type RawIcon = Readonly<{
  body: string
  width?: number
  height?: number
  left?: number
  top?: number
}>

const sourceIcons = (thesvg as unknown as { icons: Record<string, RawIcon> }).icons
const icons: Record<string, { b: string; w?: number; h?: number; l?: number; t?: number }> = {}

for (const [appId, spec] of Object.entries(THESVG_CATALOG)) {
  const slugs = typeof spec === 'string' ? [spec] : [spec.light, spec.dark]
  for (const slug of slugs) {
    const raw = sourceIcons[slug]
    if (!raw) throw new Error(`Missing thesvg-color slug "${slug}" for "${appId}"`)
    icons[slug] = {
      b: raw.body,
      ...(raw.width !== undefined ? { w: raw.width } : {}),
      ...(raw.height !== undefined ? { h: raw.height } : {}),
      ...(raw.left !== undefined ? { l: raw.left } : {}),
      ...(raw.top !== undefined ? { t: raw.top } : {}),
    }
  }
}

const outPath = resolve(import.meta.dir, '../src/app-icons/thesvg-subset.json')
mkdirSync(dirname(outPath), { recursive: true })
const payload = { catalog: THESVG_CATALOG, icons }
writeFileSync(outPath, `${JSON.stringify(payload)}\n`)
console.log(
  `Wrote ${Object.keys(THESVG_CATALOG).length} apps (${Object.keys(icons).length} slugs) to ${outPath}`
)
