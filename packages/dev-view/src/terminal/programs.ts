// Which app a terminal runs (an editor, a git or file manager TUI, a monitor, a database client, a
// player, a mail or chat client, a developer CLI), so its session tab, pane title and hover card show
// it as that app: its name and its tile, the way a dock shows a running app. CLI agents come first
// (`detectCliAgent`); this names everything else.
//
// Two sources, both reports the host verified: the command line the shell wrapper reported at
// preexec, and the name of the process in the terminal's foreground (from Herdr Core, which sees
// past aliases, shell functions and scripts: `lg` is lazygit, `git commit` opens Vim). Nothing is
// read from the screen.

import { commandWords, detectCliAgent, type CliAgent } from './agents'

const app = (id: string, name: string): CliAgent => ({ id, name })

/** Command name (lower case, no `.exe`) to the app it starts. Ids match the icon catalogs. */
const PROGRAMS: Readonly<Record<string, CliAgent>> = {
  // ── Editors and pagers
  nvim: app('neovim', 'Neovim'),
  neovim: app('neovim', 'Neovim'),
  'nvim-qt': app('neovim', 'Neovim'),
  lvim: app('neovim', 'LunarVim'),
  vim: app('vim', 'Vim'),
  vi: app('vim', 'Vim'),
  view: app('vim', 'Vim'),
  vimdiff: app('vim', 'Vim'),
  gvim: app('vim', 'Vim'),
  hx: app('helix', 'Helix'),
  helix: app('helix', 'Helix'),
  kak: app('kakoune', 'Kakoune'),
  kakoune: app('kakoune', 'Kakoune'),
  emacs: app('emacs', 'Emacs'),
  emacsclient: app('emacs', 'Emacs'),
  nano: app('nano', 'Nano'),
  pico: app('nano', 'Nano'),
  micro: app('micro', 'Micro'),
  vis: app('vis', 'Vis'),
  zed: app('zed', 'Zed'),
  code: app('vscode', 'VS Code'),
  less: app('less', 'less'),
  more: app('less', 'more'),
  most: app('less', 'most'),
  man: app('man', 'man'),
  bat: app('bat', 'bat'),
  glow: app('glow', 'Glow'),
  // ── Git and version control
  git: app('git', 'Git'),
  lazygit: app('lazygit', 'lazygit'),
  lg: app('lazygit', 'lazygit'),
  gitui: app('gitui', 'GitUI'),
  tig: app('tig', 'tig'),
  gitu: app('gitu', 'Gitu'),
  serie: app('serie', 'Serie'),
  jj: app('jj', 'Jujutsu'),
  jjui: app('jj', 'jjui'),
  lazyjj: app('jj', 'lazyjj'),
  but: app('gitbutler', 'GitButler'),
  gitbutler: app('gitbutler', 'GitButler'),
  hg: app('mercurial', 'Mercurial'),
  fossil: app('fossil', 'Fossil'),
  gh: app('github', 'GitHub CLI'),
  'gh-dash': app('github', 'GitHub Dash'),
  glab: app('gitlab', 'GitLab CLI'),
  delta: app('delta', 'delta'),
  difft: app('difftastic', 'Difftastic'),
  // ── File managers and disk usage
  yazi: app('yazi', 'Yazi'),
  ya: app('yazi', 'Yazi'),
  ranger: app('ranger', 'ranger'),
  nnn: app('nnn', 'nnn'),
  lf: app('lf', 'lf'),
  lfcd: app('lf', 'lf'),
  broot: app('broot', 'broot'),
  br: app('broot', 'broot'),
  mc: app('mc', 'Midnight Commander'),
  spf: app('superfile', 'superfile'),
  superfile: app('superfile', 'superfile'),
  xplr: app('xplr', 'xplr'),
  vifm: app('vifm', 'Vifm'),
  ncdu: app('ncdu', 'ncdu'),
  gdu: app('ncdu', 'gdu'),
  'gdu-go': app('ncdu', 'gdu'),
  dua: app('ncdu', 'dua'),
  termscp: app('termscp', 'termscp'),
  // ── System, process and network monitors
  btop: app('btop', 'btop'),
  bpytop: app('btop', 'bpytop'),
  htop: app('htop', 'htop'),
  top: app('top', 'top'),
  atop: app('top', 'atop'),
  btm: app('bottom', 'bottom'),
  glances: app('glances', 'Glances'),
  nvtop: app('nvtop', 'nvtop'),
  nvitop: app('nvtop', 'nvitop'),
  radeontop: app('nvtop', 'radeontop'),
  zenith: app('bottom', 'zenith'),
  's-tui': app('thermals', 's-tui'),
  bandwhich: app('bandwhich', 'bandwhich'),
  iftop: app('bandwhich', 'iftop'),
  nethogs: app('bandwhich', 'NetHogs'),
  nload: app('bandwhich', 'nload'),
  trip: app('trippy', 'Trippy'),
  trippy: app('trippy', 'Trippy'),
  mtr: app('trippy', 'mtr'),
  gping: app('gping', 'gping'),
  k9s: app('k9s', 'k9s'),
  lazydocker: app('lazydocker', 'lazydocker'),
  lzd: app('lazydocker', 'lazydocker'),
  ctop: app('ctop', 'ctop'),
  dive: app('dive', 'dive'),
  lazyjournal: app('journal', 'lazyjournal'),
  journalctl: app('journal', 'journalctl'),
  impala: app('impala', 'Impala'),
  nmtui: app('network-tui', 'nmtui'),
  bluetui: app('bluetui', 'bluetui'),
  bluetuith: app('bluetui', 'bluetuith'),
  bluetoothctl: app('bluetui', 'bluetoothctl'),
  wiremix: app('mixer', 'Wiremix'),
  pulsemixer: app('mixer', 'pulsemixer'),
  ncpamixer: app('mixer', 'ncpamixer'),
  alsamixer: app('mixer', 'alsamixer'),
  fastfetch: app('fetch', 'fastfetch'),
  neofetch: app('fetch', 'neofetch'),
  // ── Multiplexers, finders and shell tools
  tmux: app('tmux', 'tmux'),
  zellij: app('zellij', 'Zellij'),
  screen: app('screen', 'screen'),
  fzf: app('fzf', 'fzf'),
  sk: app('fzf', 'skim'),
  tv: app('television', 'television'),
  atuin: app('atuin', 'Atuin'),
  gum: app('gum', 'Gum'),
  fx: app('fx', 'fx'),
  jless: app('jless', 'jless'),
  jqp: app('jless', 'jqp'),
  jq: app('jq', 'jq'),
  nu: app('nushell', 'Nushell'),
  // ── Databases and data
  psql: app('postgresql', 'psql'),
  pgcli: app('postgresql', 'pgcli'),
  postgres: app('postgresql', 'PostgreSQL'),
  mysql: app('mysql', 'MySQL'),
  mycli: app('mysql', 'mycli'),
  mariadb: app('mysql', 'MariaDB'),
  sqlite3: app('sqlite', 'SQLite'),
  sqlite: app('sqlite', 'SQLite'),
  litecli: app('sqlite', 'litecli'),
  'redis-cli': app('redis', 'Redis'),
  iredis: app('redis', 'IRedis'),
  mongosh: app('mongodb', 'MongoDB'),
  mongo: app('mongodb', 'MongoDB'),
  duckdb: app('duckdb', 'DuckDB'),
  'clickhouse-client': app('clickhouse', 'ClickHouse'),
  clickhouse: app('clickhouse', 'ClickHouse'),
  lazysql: app('lazysql', 'LazySQL'),
  harlequin: app('harlequin', 'Harlequin'),
  gobang: app('gobang', 'gobang'),
  rainfrog: app('gobang', 'rainfrog'),
  usql: app('lazysql', 'usql'),
  vd: app('visidata', 'VisiData'),
  visidata: app('visidata', 'VisiData'),
  'sc-im': app('sc-im', 'sc-im'),
  influx: app('influxdb', 'InfluxDB'),
  supabase: app('supabase', 'Supabase'),
  prisma: app('prisma', 'Prisma'),
  'drizzle-kit': app('drizzle', 'Drizzle'),
  // ── HTTP and API clients
  posting: app('posting', 'Posting'),
  atac: app('atac', 'ATAC'),
  slumber: app('slumber', 'Slumber'),
  http: app('httpie', 'HTTPie'),
  https: app('httpie', 'HTTPie'),
  httpie: app('httpie', 'HTTPie'),
  xh: app('xh', 'xh'),
  hurl: app('hurl', 'Hurl'),
  curl: app('curl', 'curl'),
  // ── Music, audio and video
  spotify_player: app('spotify', 'Spotify'),
  spt: app('spotify', 'Spotify'),
  ncspot: app('spotify', 'ncspot'),
  cmus: app('cmus', 'cmus'),
  ncmpcpp: app('ncmpcpp', 'ncmpcpp'),
  termusic: app('termusic', 'termusic'),
  musikcube: app('musikcube', 'musikcube'),
  cava: app('cava', 'cava'),
  mpv: app('mpv', 'mpv'),
  cvlc: app('vlc', 'VLC'),
  vlc: app('vlc', 'VLC'),
  ffmpeg: app('ffmpeg', 'FFmpeg'),
  'yt-dlp': app('yt-dlp', 'yt-dlp'),
  'youtube-dl': app('yt-dlp', 'youtube-dl'),
  ytfzf: app('youtube', 'ytfzf'),
  // ── Mail, chat, news, calendars and tasks
  aerc: app('aerc', 'aerc'),
  neomutt: app('mutt', 'NeoMutt'),
  mutt: app('mutt', 'Mutt'),
  himalaya: app('himalaya', 'Himalaya'),
  alpine: app('aerc', 'Alpine'),
  weechat: app('weechat', 'WeeChat'),
  irssi: app('irssi', 'Irssi'),
  senpai: app('irssi', 'senpai'),
  gomuks: app('matrix', 'gomuks'),
  iamb: app('matrix', 'iamb'),
  discordo: app('discord', 'Discordo'),
  toot: app('mastodon', 'toot'),
  tut: app('mastodon', 'tut'),
  tg: app('telegram', 'Telegram'),
  tuir: app('reddit', 'tuir'),
  newsboat: app('newsboat', 'Newsboat'),
  nom: app('newsboat', 'nom'),
  calcurse: app('calcurse', 'calcurse'),
  khal: app('calcurse', 'khal'),
  task: app('taskwarrior', 'Taskwarrior'),
  'taskwarrior-tui': app('taskwarrior', 'Taskwarrior'),
  todoist: app('todoist', 'Todoist'),
  // ── Terminal web browsers
  w3m: app('web-browser', 'w3m'),
  lynx: app('web-browser', 'Lynx'),
  links: app('web-browser', 'Links'),
  elinks: app('web-browser', 'ELinks'),
  browsh: app('web-browser', 'Browsh'),
  carbonyl: app('web-browser', 'Carbonyl'),
  // ── Secrets
  bw: app('bitwarden', 'Bitwarden'),
  op: app('1password', '1Password'),
  // ── AI chat and model CLIs (coding agents are `detectCliAgent`'s)
  ollama: app('ollama', 'Ollama'),
  oterm: app('ollama', 'oterm'),
  aichat: app('aichat', 'AIChat'),
  llm: app('llm', 'llm'),
  sgpt: app('llm', 'ShellGPT'),
  mods: app('mods', 'Mods'),
  elia: app('elia', 'Elia'),
  gptme: app('gptme', 'gptme'),
  plandex: app('plandex', 'Plandex'),
  pdx: app('plandex', 'Plandex'),
  lms: app('lm-studio', 'LM Studio'),
  'llama-cli': app('llama-cpp', 'llama.cpp'),
  'llama-server': app('llama-cpp', 'llama.cpp'),
  cline: app('cline', 'Cline'),
  junie: app('junie', 'Junie'),
  grok: app('grok', 'Grok'),
  mistral: app('mistral', 'Mistral'),
  vibe: app('mistral', 'Mistral Vibe'),
  coder: app('coder', 'Coder'),
  modal: app('modal', 'Modal'),
  'huggingface-cli': app('huggingface', 'Hugging Face'),
  hf: app('huggingface', 'Hugging Face'),
  // ── JS/TS and web
  bun: app('bun', 'Bun'),
  node: app('node', 'Node.js'),
  nodejs: app('node', 'Node.js'),
  deno: app('deno', 'Deno'),
  npm: app('npm', 'npm'),
  pnpm: app('pnpm', 'pnpm'),
  yarn: app('yarn', 'Yarn'),
  vite: app('vite', 'Vite'),
  vp: app('vite', 'Vite+'),
  turbo: app('turbo', 'Turbo'),
  expo: app('expo', 'Expo'),
  // ── Languages and runtimes
  python: app('python', 'Python'),
  python3: app('python', 'Python'),
  py: app('python', 'Python'),
  ipython: app('python', 'IPython'),
  bpython: app('python', 'bpython'),
  ptpython: app('python', 'ptpython'),
  uv: app('uv', 'uv'),
  poetry: app('poetry', 'Poetry'),
  conda: app('conda', 'Conda'),
  mamba: app('conda', 'Mamba'),
  jupyter: app('jupyter', 'Jupyter'),
  'jupyter-console': app('jupyter', 'Jupyter'),
  euporie: app('jupyter', 'euporie'),
  cargo: app('rust', 'Cargo'),
  rustc: app('rust', 'Rust'),
  rustup: app('rust', 'Rustup'),
  bacon: app('rust', 'bacon'),
  go: app('go', 'Go'),
  elixir: app('elixir', 'Elixir'),
  iex: app('elixir', 'IEx'),
  mix: app('elixir', 'Mix'),
  erl: app('erlang', 'Erlang'),
  julia: app('julia', 'Julia'),
  kotlin: app('kotlin', 'Kotlin'),
  kotlinc: app('kotlin', 'Kotlin'),
  dart: app('dart', 'Dart'),
  flutter: app('flutter', 'Flutter'),
  ruby: app('ruby', 'Ruby'),
  irb: app('ruby', 'IRB'),
  pry: app('ruby', 'Pry'),
  bundle: app('ruby', 'Bundler'),
  rails: app('rails', 'Rails'),
  php: app('php', 'PHP'),
  java: app('java', 'Java'),
  jshell: app('java', 'JShell'),
  dotnet: app('dotnet', '.NET'),
  swift: app('swift', 'Swift'),
  zig: app('zig', 'Zig'),
  crystal: app('crystal', 'Crystal'),
  clang: app('c', 'Clang'),
  gcc: app('c', 'GCC'),
  'clang++': app('cpp', 'Clang++'),
  'g++': app('cpp', 'G++'),
  gleam: app('gleam', 'Gleam'),
  ocaml: app('ocaml', 'OCaml'),
  utop: app('ocaml', 'utop'),
  opam: app('ocaml', 'opam'),
  ghci: app('haskell', 'GHCi'),
  cabal: app('haskell', 'Cabal'),
  stack: app('haskell', 'Stack'),
  scala: app('scala', 'Scala'),
  sbt: app('scala', 'sbt'),
  lua: app('lua', 'Lua'),
  luajit: app('lua', 'LuaJIT'),
  // ── Containers, cloud and DevOps
  docker: app('docker', 'Docker'),
  'docker-compose': app('docker', 'Docker Compose'),
  kubectl: app('kubernetes', 'kubectl'),
  k3s: app('k3s', 'K3s'),
  argocd: app('argocd', 'Argo CD'),
  podman: app('podman', 'Podman'),
  helm: app('helm', 'Helm'),
  terraform: app('terraform', 'Terraform'),
  tofu: app('terraform', 'OpenTofu'),
  ansible: app('ansible', 'Ansible'),
  'ansible-playbook': app('ansible', 'Ansible'),
  vagrant: app('vagrant', 'Vagrant'),
  pulumi: app('pulumi', 'Pulumi'),
  nix: app('nix', 'Nix'),
  'nix-shell': app('nix', 'Nix'),
  temporal: app('temporal', 'Temporal'),
  'kafka-console-consumer': app('kafka', 'Kafka'),
  rabbitmqctl: app('rabbitmq', 'RabbitMQ'),
  wrangler: app('cloudflare', 'Wrangler'),
  cloudflared: app('cloudflare', 'Cloudflare'),
  aws: app('aws', 'AWS CLI'),
  az: app('azure', 'Azure CLI'),
  gcloud: app('gcp', 'gcloud'),
  vercel: app('vercel', 'Vercel'),
  netlify: app('netlify', 'Netlify'),
  railway: app('railway', 'Railway'),
  fly: app('fly', 'Fly.io'),
  flyctl: app('fly', 'Fly.io'),
  heroku: app('heroku', 'Heroku'),
  render: app('render', 'Render'),
  doctl: app('digitalocean', 'DigitalOcean'),
  caddy: app('caddy', 'Caddy'),
  nginx: app('nginx', 'NGINX'),
  traefik: app('traefik', 'Traefik'),
  consul: app('consul', 'Consul'),
  vault: app('vault', 'Vault'),
  tailscale: app('tailscale', 'Tailscale'),
  ngrok: app('ngrok', 'ngrok'),
  stripe: app('stripe', 'Stripe CLI'),
  depot: app('depot', 'Depot'),
  bazel: app('bazel', 'Bazel'),
  bazelisk: app('bazel', 'Bazel'),
  gradle: app('gradle', 'Gradle'),
  gradlew: app('gradle', 'Gradle'),
  cmake: app('cmake', 'CMake'),
  make: app('make', 'Make'),
  adb: app('android', 'ADB'),
  ssh: app('ssh', 'SSH'),
  mosh: app('ssh', 'Mosh'),
  et: app('ssh', 'Eternal Terminal'),
  sshs: app('sshs', 'sshs'),
  // ── System packages and the desktop (Omarchy, Hyprland)
  brew: app('homebrew', 'Homebrew'),
  pacman: app('arch-linux', 'pacman'),
  yay: app('arch-linux', 'yay'),
  paru: app('arch-linux', 'paru'),
  apt: app('debian', 'apt'),
  'apt-get': app('debian', 'apt'),
  dnf: app('fedora', 'DNF'),
  zypper: app('opensuse', 'zypper'),
  hyprctl: app('hyprland', 'Hyprland'),
  omarchy: app('omarchy', 'Omarchy'),
}

/** Commands named by a subcommand of their own (`gh dash` is GitHub Dash, not the GitHub CLI). */
const SUBCOMMAND_PROGRAMS: Readonly<Record<string, Readonly<Record<string, CliAgent>>>> = {
  gh: { dash: app('github', 'GitHub Dash') },
  docker: { compose: app('docker', 'Docker Compose') },
  ollama: { run: app('ollama', 'Ollama') },
  git: { butler: app('gitbutler', 'GitButler') },
}

/** Installed package names (npm, PyPI, crates) that differ from the command they install. */
const PACKAGES: Readonly<Record<string, CliAgent>> = {
  'spotify-player': PROGRAMS.spotify_player!,
  'harlequin-postgres': PROGRAMS.harlequin!,
  bottom: PROGRAMS.btm!,
  'git-delta': PROGRAMS.delta!,
  difftastic: PROGRAMS.difft!,
  'du-dust': PROGRAMS.dua!,
  'shell-gpt': PROGRAMS.sgpt!,
  tealdeer: PROGRAMS.man!,
  trippy: PROGRAMS.trip!,
  'yazi-fm': PROGRAMS.yazi!,
  superfile: PROGRAMS.spf!,
  jupyterlab: PROGRAMS.jupyter!,
  gptme: PROGRAMS.gptme!,
  'aider-chat': app('aider', 'Aider'),
}

/** Words before a program that only change how it runs: `sudo`, `env`, `time`, `nice` … */
const WRAPPERS: ReadonlySet<string> = new Set([
  'env',
  'sudo',
  'doas',
  'command',
  'builtin',
  'exec',
  'noglob',
  'nocorrect',
  'nohup',
  'time',
  'nice',
  'ionice',
  'taskset',
  'chrt',
  'stdbuf',
  'unbuffer',
  'caffeinate',
  'timeout',
  'gtimeout',
  'watch',
  'xargs',
  'npx',
  'bunx',
  'pnpx',
  'uvx',
  'dotenv',
  'op-run',
  'with-contenv',
  'winpty',
  'script',
])

/** A wrapper's flags that take the next word as their value (`sudo -u root`, `nice -n 5`). */
const VALUE_FLAGS: Readonly<Record<string, ReadonlySet<string>>> = {
  sudo: new Set(['-u', '-g', '-C', '-D', '-h', '-p', '-r', '-t', '-U', '--user', '--group']),
  doas: new Set(['-u', '-C']),
  env: new Set(['-u', '-C', '-S', '--unset', '--chdir']),
  nice: new Set(['-n', '--adjustment']),
  ionice: new Set(['-c', '-n', '-p', '--class', '--classdata']),
  watch: new Set(['-n', '--interval', '-d']),
  timeout: new Set(['-s', '-k', '--signal', '--kill-after']),
  gtimeout: new Set(['-s', '-k', '--signal', '--kill-after']),
  stdbuf: new Set(['-i', '-o', '-e']),
  npx: new Set(['-p', '--package', '-c', '--call']),
  bunx: new Set(['-p', '--package']),
  pnpx: new Set(['--package']),
  uvx: new Set(['--from', '--with', '-p', '--python']),
  xargs: new Set(['-I', '-n', '-P', '-L', '-d', '-E', '-s']),
  dotenv: new Set(['-e', '-c', '-v']),
  script: new Set(['-c', '--command']),
  taskset: new Set(['-p', '-c']),
}

/** Wrappers whose first plain word is a value, not the program (`timeout 5m btop`, `taskset 3 x`). */
const LEADING_VALUE: ReadonlySet<string> = new Set(['timeout', 'gtimeout', 'taskset', 'chrt'])

/**
 * Tools that run another program through a subcommand: `uv run`, `mise exec`, `nix run`, `pnpm dlx`.
 * The program is the next plain word (after `--` where the tool takes its own words first).
 */
const RUNNER_SUBCOMMANDS: Readonly<Record<string, readonly string[]>> = {
  uv: ['run', 'tool'],
  pipx: ['run'],
  poetry: ['run'],
  pdm: ['run'],
  rye: ['run'],
  hatch: ['run'],
  pixi: ['run', 'exec'],
  conda: ['run'],
  mamba: ['run'],
  micromamba: ['run'],
  mise: ['exec', 'x'],
  rtx: ['exec', 'x'],
  asdf: ['exec'],
  devbox: ['run'],
  direnv: ['exec'],
  nix: ['run', 'shell'],
  flatpak: ['run'],
  snap: ['run'],
  npm: ['exec', 'x'],
  pnpm: ['dlx', 'exec'],
  yarn: ['dlx', 'exec'],
  bun: ['x'],
  deno: ['run'],
  dotnet: ['tool'],
}

/** Runner subcommands whose own words (tools, environments, folders) run up to a `--`. */
const UNTIL_DASHES: ReadonlySet<string> = new Set(['mise', 'rtx', 'asdf', 'direnv', 'nix', 'pixi'])
/**
 * Runner subcommands with one more word before the program: `uv tool run x` and `dotnet tool run
 * x` (only `run`: `uv tool install x` runs nothing), and the folder of `direnv exec DIR x` (any).
 */
const SECOND_WORD: Readonly<Record<string, Readonly<Record<string, string | undefined>>>> = {
  direnv: { exec: undefined },
  uv: { tool: 'run' },
  dotnet: { tool: 'run' },
}
/** Runners whose own flags take a value (`uv run --with rich`, `conda run -n env`). */
const RUNNER_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '--with',
  '--from',
  '--python',
  '-p',
  '--project',
  '--directory',
  '--env',
  '-n',
  '--name',
  '--prefix',
  '-e',
  '--environment',
  '--package',
  '--spec',
  '--manifest-path',
  '--bin',
  '-c',
  '--container',
])

/** Interpreters whose `-m <module>` names the program (`python -m visidata`). */
const MODULE_RUNNERS: ReadonlySet<string> = new Set(['python', 'python3', 'py', 'pypy', 'pypy3'])

/** The bare name a word stands for: no folder, extension, version or registry prefix. */
function programName(word: string): string {
  let name = word.split(/[\\/]/).pop() ?? ''
  name = name.toLowerCase().replace(/\.(?:exe|cmd|bat|ps1|com|sh|py|js|mjs)$/, '')
  // `npm:lazygit`, `jsr:@x/y`, `nixpkgs#btop`, `github:owner/repo#btop`
  const hash = name.lastIndexOf('#')
  if (hash >= 0) name = name.slice(hash + 1)
  name = name.replace(/^(?:npm|jsr|pypi):/, '')
  // `lazygit@0.44`, `posting==2.0`
  name = name.replace(/(.)@[^@]*$/, '$1').replace(/[=<>~!]=.*$/, '')
  // `python3.12`, `node22` stay the interpreter.
  name = name.replace(/^(python|pypy|node|ruby|php|lua|perl)[\d.]+$/, '$1')
  return name
}

/** A package spec (`@charmland/crush@latest`, `org.gnome.App`) to the app it installs. */
function packageProgram(word: string): CliAgent | undefined {
  const bare = word.toLowerCase().replace(/(.)@[^/@]*$/, '$1')
  const scoped = bare.startsWith('@') ? bare.slice(bare.indexOf('/') + 1) : undefined
  for (const candidate of [bare, scoped]) {
    if (!candidate) continue
    if (Object.hasOwn(PACKAGES, candidate)) return PACKAGES[candidate]
    if (Object.hasOwn(PROGRAMS, candidate)) return PROGRAMS[candidate]
  }
  return undefined
}

/** The app a bare program name stands for, if the catalog knows it. */
export function programByName(name: string | undefined): CliAgent | undefined {
  if (!name) return undefined
  const bare = programName(name)
  return Object.hasOwn(PROGRAMS, bare) ? PROGRAMS[bare] : packageProgram(bare)
}

/**
 * The TUI or CLI app a command line runs, for session tab tiles, pane titles and labels: through
 * wrappers (`sudo`, `env`, `timeout 5m`, `watch -n 1`), package runners (`npx`, `bunx`, `uvx`,
 * `pnpm dlx`, `npm exec`), tool managers (`uv run`, `mise exec … --`, `nix run nixpkgs#btop`,
 * `direnv exec . …`), versions (`lazygit@0.44`) and Windows suffixes (`btop.exe`). CLI agents are
 * named the same way as the agent toolbar names them.
 */
export function detectTerminalProgram(line: string | undefined): CliAgent | undefined {
  if (!line) return undefined
  const agent = detectCliAgent(line)
  if (agent) return agent
  const words = commandWords(line.trim())
  // A runner whose program the catalog does not know (`deno run main.ts`) shows as itself.
  let runner: CliAgent | undefined
  let index = 0
  while (index < words.length) {
    const word = words[index]!
    if (
      word === '' ||
      word === '--' ||
      /^[A-Za-z_][A-Za-z0-9_]*=/.test(word) ||
      word.startsWith('-')
    ) {
      index++
      continue
    }
    const name = programName(word)
    if (WRAPPERS.has(name)) {
      index = afterWrapper(words, index, name)
      continue
    }
    if (MODULE_RUNNERS.has(name) && words[index + 1] === '-m' && words[index + 2])
      return programByName(words[index + 2]) ?? PROGRAMS[name]
    const subcommand = words[index + 1]?.toLowerCase()
    const named = subcommand && SUBCOMMAND_PROGRAMS[name]?.[subcommand]
    if (named) return named
    const runs = Object.hasOwn(RUNNER_SUBCOMMANDS, name) ? RUNNER_SUBCOMMANDS[name] : undefined
    if (runs && subcommand && runs.includes(subcommand)) {
      const next = afterRunner(words, index + 2, name, subcommand)
      if (next === undefined) return programByName(name)
      runner ??= programByName(name)
      index = next
      continue
    }
    return programByName(word) ?? packageProgram(word) ?? runner
  }
  return runner
}

/** The index of the first word after a wrapper and its own flags and values. */
function afterWrapper(words: readonly string[], at: number, wrapper: string): number {
  const values = VALUE_FLAGS[wrapper]
  let index = at + 1
  let leadingValue = LEADING_VALUE.has(wrapper)
  while (index < words.length) {
    const word = words[index]!
    if (word === '--') return index + 1
    if (word.startsWith('-')) {
      index += values?.has(word) ? 2 : 1
      continue
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) {
      index++
      continue
    }
    if (leadingValue) {
      leadingValue = false
      index++
      continue
    }
    return index
  }
  return index
}

/** The index of the program a runner subcommand starts (`uv run --with rich posting`). */
function afterRunner(
  words: readonly string[],
  at: number,
  runner: string,
  subcommand: string
): number | undefined {
  if (UNTIL_DASHES.has(runner)) {
    const dashes = words.indexOf('--', at)
    // `nix run nixpkgs#btop` names it in its own words; `nix shell nixpkgs#x -c x` after -c.
    if (dashes >= 0) return dashes + 1
    const command = words.indexOf('-c', at)
    if (command >= 0) return command + 1
  }
  let index = at
  const second = SECOND_WORD[runner]
  let skip = second !== undefined && Object.hasOwn(second, subcommand)
  const required = skip ? second?.[subcommand] : undefined
  while (index < words.length) {
    const word = words[index]!
    if (word === '--') return index + 1
    if (word.startsWith('-')) {
      index += RUNNER_VALUE_FLAGS.has(word) && !word.includes('=') ? 2 : 1
      continue
    }
    // `uv tool run x`, `dotnet tool run x`, `direnv exec . x`
    if (skip) {
      if (required !== undefined && word !== required) return undefined
      skip = false
      index++
      continue
    }
    return index
  }
  return undefined
}

/**
 * Programs that only host another (an interpreter, a shell, a package runner, a build tool): in
 * the foreground they say less than the command line does (`npx lazygit` shows as node).
 */
const HOSTS: ReadonlySet<string> = new Set([
  'node',
  'nodejs',
  'bun',
  'deno',
  'python',
  'python3',
  'py',
  'ruby',
  'perl',
  'php',
  'java',
  'lua',
  'sh',
  'bash',
  'zsh',
  'fish',
  'dash',
  'ksh',
  'nu',
  'pwsh',
  'powershell',
  'cmd',
  'env',
  'sudo',
  'doas',
  'npm',
  'npx',
  'pnpm',
  'yarn',
  'uv',
  'uvx',
  'make',
  'just',
  'watch',
  'timeout',
  'script',
  'tmux',
  'screen',
  'login',
])

/**
 * The app a terminal runs, from the command line its shell reported and the process in its
 * foreground. The foreground wins when it names an app of its own (an alias, a function, a script,
 * or a program another one opened, such as the editor `git commit` starts); a host program in the
 * foreground (node under `npx`, a shell running a script) leaves the command line to say.
 */
export function terminalProgram(input: {
  command?: string | undefined
  foreground?: string | undefined
}): CliAgent | undefined {
  const fromCommand = detectTerminalProgram(input.command)
  const foreground = input.foreground ? programName(input.foreground) : undefined
  if (!foreground || HOSTS.has(foreground)) return fromCommand
  const fromForeground = programByName(foreground)
  if (!fromForeground) return fromCommand
  // An agent the command line named stays named for its toolbar's sake.
  if (fromCommand && detectCliAgent(input.command ?? '')) return fromCommand
  return fromForeground
}
