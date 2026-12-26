/**
 * Extracts our curated subset of developer, TUI, CLI, and AI harness icons from
 * `@iconify-json/thesvg-color` (MIT) into `src/app-icons/thesvg-subset.json`, so the app ships
 * only the selected, lazy-loaded icons instead of the full brand catalog.
 *
 * Also copies the Lucide glyphs `src/app-icons/app-glyphs.json` names into `glyph-paths.json`.
 *
 * Run from repo root: `bun packages/dev-view/scripts/generate-app-icons.ts`
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'

import catppuccin from '@iconify-json/catppuccin/icons.json'
import thesvg from '@iconify-json/thesvg-color/icons.json'
import pluginIconCatalog from '../src/app-icons/plugin-icons.json'
import { encodeSvgBody } from '../src/app-icons/svg-body-codec'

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
  // Nous Research's Hermes Agent (CLI `hermes`), not the parcel carrier thesvg calls `hermes`.
  hermes: 'nousresearch-hermes',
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
  heroku: 'heroku',
  render: 'render',
  digitalocean: 'digitalocean',
  datadog: 'datadog',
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
  bazel: 'bazel',
  gradle: 'gradle',
  cmake: 'cmake',
  make: 'make',
  android: 'android',
  ssh: 'ssh',
  curl: 'curl',
  httpie: 'httpie',

  // TUIs, terminals & tools with a brand of their own
  glances: { light: 'glances-light', dark: 'glances-dark' },
  spotify: 'spotify',
  mpv: 'mpv',
  vlc: 'vlc-media-player',
  ffmpeg: 'ffmpeg',
  youtube: 'youtube',
  mastodon: 'mastodon',
  discord: 'discord',
  matrix: 'matrix-org',
  telegram: 'telegram',
  reddit: 'reddit',
  thunderbird: 'thunderbird',
  todoist: 'todoist',
  bitwarden: 'bitwarden',
  '1password': { light: '1password-light', dark: '1password-dark' },
  spacemacs: 'spacemacs',
  mercurial: 'mercurial',
  fossil: 'fossil-scm',
  nushell: 'nushell',
  k3s: 'k3s',
  temporal: 'temporal',
  kafka: 'kafka',
  rabbitmq: 'rabbitmq',
  influxdb: 'influxdb',
  'lm-studio': 'lm-studio',
  'llama-cpp': 'llama-cpp-server',
  'arch-linux': 'arch-linux',
  debian: 'debian',
  ubuntu: 'ubuntu',
  fedora: 'fedora',
  opensuse: 'opensuse',
  omarchy: 'omarchy',
  hyprland: 'hyprland',

  // More apps the terminal catalog names (programs.ts)
  containerd: 'containerd',
  rancher: 'rancher',
  openshift: 'red-hat-open-shift',
  skaffold: 'skaffold',
  istio: 'istio',
  linkerd: 'linkerd',
  cilium: 'cilium',
  flux: 'flux',
  crossplane: 'crossplane',
  nomad: 'nomad',
  packer: 'packer',
  terragrunt: 'terragrunt',
  trivy: 'trivy',
  snyk: 'snyk',
  'open-policy-agent': { light: 'open-policy-agent-light', dark: 'open-policy-agent-dark' },
  chef: 'chef',
  puppet: 'puppet',
  salt: 'salt-project',
  'github-actions': 'github-actions',
  circleci: { light: 'circleci-light', dark: 'circleci-dark' },
  bigquery: 'google-bigquery',
  firebase: 'firebase',
  hetzner: 'hetzner',
  scaleway: 'scaleway',
  vultr: 'vultr',
  akamai: 'akamai',
  ibm: 'ibm',
  'alibaba-cloud': 'alibaba-cloud',
  serverless: 'serverless',
  sst: 'sst',
  koyeb: 'koyeb',
  coolify: 'coolify',
  kamal: 'kamal',
  caprover: 'caprover',
  zeabur: { light: 'zeabur-light', dark: 'zeabur-dark' },
  neon: 'neon',
  planetscale: { light: 'planetscale-light', dark: 'planetscale-dark' },
  turso: { light: 'turso-light', dark: 'turso-dark' },
  upstash: 'upstash',
  convex: 'convex',
  pocketbase: 'pocketbase',
  hasura: 'hasura',
  shopify: 'shopify',
  twilio: 'twilio',
  sanity: { light: 'sanity-light', dark: 'sanity-dark' },
  contentful: 'contentful',
  strapi: 'strapi',
  wordpress: 'wordpress',
  drupal: 'drupal',
  opentelemetry: 'opentelemetry',
  k6: 'k6',
  locust: 'locust',
  apache: 'apache',
  gitea: 'gitea',
  forgejo: 'forgejo',
  jira: 'jira',
  sourcegraph: 'sourcegraph',
  pagerduty: 'pagerduty',
  valkey: 'valkey',
  elasticsearch: 'elasticsearch',
  opensearch: 'opensearch',
  meilisearch: 'meilisearch',
  typesense: 'typesense',
  neo4j: 'neo4j',
  surrealdb: 'surrealdb',
  cockroachdb: 'cockroach-labs',
  snowflake: 'snowflake',
  databricks: 'databricks',
  airflow: 'apache-airflow',
  dagster: 'dagster',
  prefect: 'prefect',
  spark: 'apache-spark',
  trino: 'trino',
  presto: 'presto',
  nats: 'natsdotio',
  pulsar: 'pulsar',
  mosquitto: 'eclipse-mosquitto',
  etcd: 'etcd',
  flyway: 'flyway',
  liquibase: 'liquibase',
  nextjs: 'nextdotjs',
  nuxt: 'nuxt',
  astro: { light: 'astro-light', dark: 'astro-dark' },
  svelte: 'svelte',
  angular: 'angular',
  vue: 'vue',
  remix: { light: 'remix-light', dark: 'remix-dark' },
  react: { light: 'react-light', dark: 'react-dark' },
  gatsby: 'gatsby',
  ember: 'ember',
  storybook: 'storybook',
  webpack: 'webpack',
  rollup: 'rollupdotjs',
  esbuild: 'esbuild',
  vitepress: 'vitepress',
  biome: 'biome',
  eslint: { light: 'eslint-light', dark: 'eslint-dark' },
  prettier: { light: 'prettier-light', dark: 'prettier-dark' },
  oxc: 'oxc',
  typescript: 'typescript',
  jest: 'jest',
  vitest: 'vitest',
  playwright: 'playwright',
  cypress: 'cypress',
  mocha: { light: 'mocha-light', dark: 'mocha-dark' },
  nx: { light: 'nx-light', dark: 'nx-dark' },
  lerna: 'lerna',
  electron: 'electron',
  tauri: 'tauri',
  ionic: 'ionic',
  nodemon: 'nodemon',
  pm2: 'pm2',
  hugo: 'hugo',
  jekyll: 'jekyll',
  eleventy: 'eleventy',
  sphinx: 'sphinx',
  mdbook: 'mdbook',
  mintlify: 'mintlify',
  pdm: 'pdm',
  rye: 'rye',
  ruff: 'ruff',
  mypy: 'mypy',
  pytest: 'pytest',
  django: 'django',
  fastapi: 'fastapi',
  gunicorn: 'gunicorn',
  celery: 'celery',
  streamlit: 'streamlit',
  gradio: 'gradio',
  rubygems: 'rubygems',
  rspec: 'rspec',
  cocoapods: 'cocoapods',
  laravel: 'laravel',
  symfony: 'symfony',
  xcode: 'xcode',
  clojure: 'clojure',
  racket: 'racket',
  'common-lisp': 'common-lisp',
  r: { light: 'r-light', dark: 'r-dark' },
  octave: 'octave',
  matlab: 'matlab',
  sage: 'sagemath',
  perl: 'perl',
  nim: 'nim',
  odin: 'odin',
  d: 'd',
  fortran: 'fortran',
  cobol: 'cobol',
  elm: 'elm',
  purescript: 'purescript',
  fsharp: 'fsharp',
  solidity: 'solidity',
  hardhat: 'hardhat',
  webassembly: 'webassembly',
  wasmer: 'wasmer',
  pandoc: 'pandoc',
  typst: 'typst',
  quarto: 'quarto',
  asciidoctor: 'asciidoctor',
  sublime: 'sublime-text',
  jetbrains: 'jetbrains',
  'android-studio': 'android-studio',
  lapce: 'lapce',
  vscodium: 'vscodium',
  kitty: 'kitty',
  alacritty: 'alacritty',
  ghostty: 'ghostty',
  wezterm: 'wezterm',
  asciinema: 'asciinema',
  rclone: 'rclone',
  borg: 'borgbackup',
  syncthing: 'syncthing',
  apple: { light: 'apple-light', dark: 'apple-dark' },
  transmission: 'transmission',
  qbittorrent: 'qbittorrent',
  speedtest: 'speedtest',
  wireshark: 'wireshark',
  metasploit: 'metasploit',
  openvpn: 'openvpn',
  wireguard: 'wireguard',
  zerotier: 'zerotier',
  nordvpn: 'nordvpn',
  mullvad: 'mullvad',
  tor: 'tor',
  virtualbox: 'virtualbox',
  vmware: 'vmware',
  multipass: 'canonical-multipass',
  windows: 'windows11',
  chocolatey: 'chocolatey',
  alpine: 'alpine-linux',
  gentoo: 'gentoo',
  'void-linux': 'void-linux',
  macports: 'macports',
  freebsd: 'freebsd',
  'red-hat': 'red-hat',
  snapcraft: 'snapcraft',
  flatpak: 'flatpak',
  appimage: 'appimage',
  manjaro: 'manjaro',
  termux: 'termux',
  gnupg: 'gnu-privacy-guard',
  openssl: 'openssl',
  keybase: 'keybase',
  keepassxc: 'keepassxc',
  lastpass: 'lastpass',
  yubico: 'yubico',
  audacity: 'audacity',
  obs: 'obs-studio',
  joplin: 'joplin',
  logseq: 'logseq',
  'google-calendar': 'google-calendar',
  signal: 'signal',
  slack: 'slack',
  mattermost: { light: 'mattermost-light', dark: 'mattermost-dark' },
  twitch: 'twitch',
  bluesky: 'bluesky',
  steam: 'steam',
  openai: { light: 'openai-light', dark: 'openai-dark' },
  'amazon-q': 'amazon-q',
  jules: 'google-jules',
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
      b: encodeSvgBody(raw.body),
      ...(raw.width !== undefined ? { w: raw.width } : {}),
      ...(raw.height !== undefined ? { h: raw.height } : {}),
      ...(raw.left !== undefined ? { l: raw.left } : {}),
      ...(raw.top !== undefined ? { t: raw.top } : {}),
    }
  }
}

// Our own tiles for TUIs with no brand logo: a Lucide (ISC) glyph on the app's colour. The app list
// and colours are `src/app-icons/app-glyphs.json`; this copies only the glyphs it names.
type GlyphNode = readonly [string, Readonly<Record<string, string>>]
const glyphSpec = (await Bun.file(
  resolve(import.meta.dir, '../src/app-icons/app-glyphs.json')
).json()) as Record<string, { glyph: string }>
const lucideIcons = resolve(
  dirname(Bun.resolveSync('@lucide/solid/package.json', import.meta.dir)),
  'dist/source/icons'
)
const glyphs: Record<string, GlyphNode[]> = {}
for (const { glyph } of Object.values(glyphSpec)) {
  if (glyphs[glyph]) continue
  let source = ''
  // A renamed glyph's file re-exports the current one (`history` is `rotate-ccw-clock`).
  for (let name: string | undefined = glyph; name;) {
    const file = Bun.file(resolve(lucideIcons, `${name}.jsx`))
    if (!(await file.exists())) throw new Error(`Missing Lucide glyph "${glyph}"`)
    source = await file.text()
    name = /from "\.\/([\w-]+)"/.exec(source)?.[1]
  }
  const nodes: GlyphNode[] = []
  for (const match of source.matchAll(/\[\s*"(\w+)",\s*\{([^}]*)\}\s*\]/g)) {
    const attrs: Record<string, string> = {}
    for (const attr of match[2]!.matchAll(/(\w+):\s*"([^"]*)"/g))
      if (attr[1] !== 'key') attrs[attr[1]!] = attr[2]!
    nodes.push([match[1]!, attrs])
  }
  // Since @lucide/solid 1.88 a glyph's file holds JSX elements (`<path d={"…"} />`), not arrays.
  if (nodes.length === 0) {
    for (const match of source.matchAll(/<(\w+)\s([^<>]*?)\/>/g)) {
      const attrs: Record<string, string> = {}
      for (const attr of match[2]!.matchAll(/([\w-]+)=\{"([^"]*)"\}/g)) attrs[attr[1]!] = attr[2]!
      nodes.push([match[1]!, attrs])
    }
  }
  if (nodes.length === 0) throw new Error(`No shapes read from Lucide glyph "${glyph}"`)
  glyphs[glyph] = nodes
}
const glyphPath = resolve(import.meta.dir, '../src/app-icons/glyph-paths.json')
writeFileSync(glyphPath, `${JSON.stringify(glyphs)}\n`)
console.log(`Wrote ${Object.keys(glyphs).length} Lucide glyphs to ${glyphPath}`)

const outPath = resolve(import.meta.dir, '../src/app-icons/thesvg-subset.json')
mkdirSync(dirname(outPath), { recursive: true })
// Group SVGs by coordinate precision so gzip sees the same numeric patterns together.
function fractionalDigitShare(body: string): number {
  let fractionalDigits = 0
  for (const match of body.matchAll(/\.(\d+)/g)) fractionalDigits += match[1]!.length
  return fractionalDigits / Math.max(1, body.match(/\d/g)?.length ?? 0)
}

const orderedIcons = Object.fromEntries(
  Object.entries(icons)
    .map(([slug, icon]) => ({ slug, icon, precision: fractionalDigitShare(icon.b) }))
    .toSorted((a, b) => a.precision - b.precision)
    .map(({ slug, icon }) => [slug, icon])
)
// Plugin marketplace products whose brand is in the pack (`src/app-icons/plugin-icons.json`, keyed
// by the catalog's productGroupingKey). Their logos go to a subset of their own, loaded only by the
// Plugins dialog, so the Dev view's icon chunk does not grow with the marketplace.
const pluginIcons: Record<string, (typeof icons)[string]> = {}
for (const [productKey, spec] of Object.entries(
  pluginIconCatalog as Readonly<Record<string, TheSvgSpec>>
)) {
  const slugs = typeof spec === 'string' ? [spec] : [spec.light, spec.dark]
  for (const slug of slugs) {
    const raw = sourceIcons[slug]
    if (!raw) throw new Error(`Missing thesvg-color slug "${slug}" for plugin "${productKey}"`)
    pluginIcons[slug] = {
      b: encodeSvgBody(raw.body),
      ...(raw.width !== undefined ? { w: raw.width } : {}),
      ...(raw.height !== undefined ? { h: raw.height } : {}),
      ...(raw.left !== undefined ? { l: raw.left } : {}),
      ...(raw.top !== undefined ? { t: raw.top } : {}),
    }
  }
}
// Keep each catalog lazy without shipping the common drawings twice.
const shared: typeof pluginIcons = {}
for (const slug of Object.keys(pluginIcons)) {
  if (!Object.hasOwn(orderedIcons, slug)) continue
  shared[slug] = pluginIcons[slug]!
  delete orderedIcons[slug]
  delete pluginIcons[slug]
}

function writeCatalog(name: string, data: unknown): void {
  const path = resolve(dirname(outPath), name)
  writeFileSync(path, JSON.stringify(data, null, 2) + '\n')
  console.log('Wrote', path)
}
writeCatalog('thesvg-subset.json', { catalog: THESVG_CATALOG, icons: orderedIcons })
writeCatalog('plugin-icons-subset.json', { catalog: pluginIconCatalog, icons: pluginIcons })
writeCatalog('shared-icons.json', shared)
writeCatalog('file-icons.json', {
  icons: Object.fromEntries(
    Object.entries(catppuccin.icons).map(([name, icon]) => [name, encodeSvgBody(icon.body)])
  ),
  aliases: catppuccin.aliases,
})
