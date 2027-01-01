// Which app a terminal runs (an editor, a git or file manager TUI, a monitor, a database client, a
// player, a mail or chat client, a developer CLI), so its session tab, pane title and hover card show
// it as that app: its name and its tile, the way a dock shows a running app. CLI agents come first
// (`detectCliAgent`); this names everything else.
//
// Two sources, both reports the host verified: the command line the shell wrapper reported at
// preexec, and the name of the process in the terminal's foreground (from Herdr Core, which sees
// past aliases, shell functions and scripts: `lg` is lazygit, `git commit` opens Vim). Nothing is
// read from the screen.

import { cliAgentOfProcess, commandWords, detectCliAgent, type CliAgent } from './agents'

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
  // ── Docker, containers and Kubernetes
  sbx: app('docker', 'Docker Sandboxes'),
  'docker-machine': app('docker', 'Docker Machine'),
  buildah: app('podman', 'Buildah'),
  'podman-compose': app('podman', 'Podman Compose'),
  containerd: app('containerd', 'containerd'),
  ctr: app('containerd', 'containerd'),
  nerdctl: app('containerd', 'nerdctl'),
  colima: app('lima', 'Colima'),
  lima: app('lima', 'Lima'),
  limactl: app('lima', 'Lima'),
  orb: app('orbstack', 'OrbStack'),
  orbctl: app('orbstack', 'OrbStack'),
  rdctl: app('rancher', 'Rancher Desktop'),
  rancher: app('rancher', 'Rancher'),
  crane: app('container-registry', 'crane'),
  skopeo: app('container-registry', 'Skopeo'),
  regctl: app('container-registry', 'regctl'),
  minikube: app('kubernetes', 'minikube'),
  kind: app('kubernetes', 'kind'),
  k3d: app('k3s', 'k3d'),
  microk8s: app('kubernetes', 'MicroK8s'),
  kubectx: app('kubernetes', 'kubectx'),
  kubens: app('kubernetes', 'kubens'),
  kubie: app('kubernetes', 'kubie'),
  kubecolor: app('kubernetes', 'kubectl'),
  stern: app('kubernetes', 'stern'),
  kubetail: app('kubernetes', 'kubetail'),
  kdash: app('kubernetes', 'KDash'),
  kustomize: app('kubernetes', 'Kustomize'),
  kubeseal: app('kubernetes', 'kubeseal'),
  kubescape: app('security-scan', 'Kubescape'),
  velero: app('kubernetes', 'Velero'),
  talosctl: app('kubernetes', 'Talos'),
  oc: app('openshift', 'OpenShift'),
  crc: app('openshift', 'OpenShift Local'),
  helmfile: app('helm', 'Helmfile'),
  skaffold: app('skaffold', 'Skaffold'),
  tilt: app('tilt', 'Tilt'),
  devspace: app('tilt', 'DevSpace'),
  okteto: app('tilt', 'Okteto'),
  telepresence: app('tilt', 'Telepresence'),
  istioctl: app('istio', 'Istio'),
  linkerd: app('linkerd', 'Linkerd'),
  cilium: app('cilium', 'Cilium'),
  hubble: app('cilium', 'Hubble'),
  flux: app('flux', 'Flux'),
  argo: app('argocd', 'Argo'),
  cmctl: app('cert-manager', 'cert-manager'),
  crossplane: app('crossplane', 'Crossplane'),
  // ── Infrastructure, CI and security scanners
  nomad: app('nomad', 'Nomad'),
  packer: app('packer', 'Packer'),
  terragrunt: app('terragrunt', 'Terragrunt'),
  tflint: app('terraform', 'TFLint'),
  'terraform-docs': app('terraform', 'terraform-docs'),
  cdktf: app('terraform', 'CDKTF'),
  tfsec: app('trivy', 'tfsec'),
  checkov: app('security-scan', 'Checkov'),
  trivy: app('trivy', 'Trivy'),
  grype: app('security-scan', 'Grype'),
  syft: app('security-scan', 'Syft'),
  snyk: app('snyk', 'Snyk'),
  gitleaks: app('security-scan', 'Gitleaks'),
  trufflehog: app('security-scan', 'TruffleHog'),
  semgrep: app('security-scan', 'Semgrep'),
  cosign: app('sigstore', 'cosign'),
  opa: app('open-policy-agent', 'Open Policy Agent'),
  conftest: app('open-policy-agent', 'Conftest'),
  chef: app('chef', 'Chef'),
  knife: app('chef', 'Chef'),
  puppet: app('puppet', 'Puppet'),
  salt: app('salt', 'Salt'),
  'salt-call': app('salt', 'Salt'),
  earthly: app('earthly', 'Earthly'),
  dagger: app('dagger', 'Dagger'),
  act: app('github-actions', 'act'),
  'gitlab-runner': app('gitlab', 'GitLab Runner'),
  circleci: app('circleci', 'CircleCI'),
  jenkins: app('jenkins', 'Jenkins'),
  'jenkins-cli': app('jenkins', 'Jenkins'),
  bk: app('buildkite', 'Buildkite'),
  travis: app('travis', 'Travis CI'),
  goreleaser: app('go', 'GoReleaser'),
  // ── Cloud and hosting
  sam: app('aws', 'AWS SAM'),
  cdk: app('aws', 'AWS CDK'),
  eb: app('aws', 'Elastic Beanstalk'),
  eksctl: app('aws', 'eksctl'),
  amplify: app('aws', 'Amplify'),
  'aws-vault': app('aws', 'aws-vault'),
  granted: app('aws', 'Granted'),
  gsutil: app('gcp', 'gsutil'),
  bq: app('bigquery', 'BigQuery'),
  firebase: app('firebase', 'Firebase'),
  azd: app('azure', 'Azure Developer CLI'),
  func: app('azure', 'Azure Functions'),
  hcloud: app('hetzner', 'Hetzner Cloud'),
  scw: app('scaleway', 'Scaleway'),
  'vultr-cli': app('vultr', 'Vultr'),
  'linode-cli': app('akamai', 'Linode'),
  oci: app('oracle', 'Oracle Cloud'),
  ibmcloud: app('ibm', 'IBM Cloud'),
  aliyun: app('alibaba-cloud', 'Alibaba Cloud'),
  serverless: app('serverless', 'Serverless'),
  sls: app('serverless', 'Serverless'),
  sst: app('sst', 'SST'),
  koyeb: app('koyeb', 'Koyeb'),
  coolify: app('coolify', 'Coolify'),
  dokku: app('dokku', 'Dokku'),
  kamal: app('kamal', 'Kamal'),
  caprover: app('caprover', 'CapRover'),
  zeabur: app('zeabur', 'Zeabur'),
  deployctl: app('deno', 'Deno Deploy'),
  neonctl: app('neon', 'Neon'),
  neon: app('neon', 'Neon'),
  pscale: app('planetscale', 'PlanetScale'),
  turso: app('turso', 'Turso'),
  upstash: app('upstash', 'Upstash'),
  convex: app('convex', 'Convex'),
  appwrite: app('appwrite', 'Appwrite'),
  pocketbase: app('pocketbase', 'PocketBase'),
  hasura: app('hasura', 'Hasura'),
  shopify: app('shopify', 'Shopify CLI'),
  twilio: app('twilio', 'Twilio'),
  sanity: app('sanity', 'Sanity'),
  contentful: app('contentful', 'Contentful'),
  strapi: app('strapi', 'Strapi'),
  wp: app('wordpress', 'WP-CLI'),
  drush: app('drupal', 'Drush'),
  'sentry-cli': app('sentry', 'Sentry'),
  'datadog-agent': app('datadog', 'Datadog'),
  grafana: app('grafana', 'Grafana'),
  'grafana-cli': app('grafana', 'Grafana'),
  'grafana-server': app('grafana', 'Grafana'),
  prometheus: app('prometheus', 'Prometheus'),
  promtool: app('prometheus', 'Prometheus'),
  alertmanager: app('prometheus', 'Alertmanager'),
  amtool: app('prometheus', 'Alertmanager'),
  envoy: app('envoy', 'Envoy'),
  otelcol: app('opentelemetry', 'OpenTelemetry'),
  'otelcol-contrib': app('opentelemetry', 'OpenTelemetry'),
  jaeger: app('jaeger', 'Jaeger'),
  k6: app('k6', 'k6'),
  locust: app('locust', 'Locust'),
  vegeta: app('load-test', 'Vegeta'),
  hey: app('load-test', 'hey'),
  oha: app('load-test', 'oha'),
  wrk: app('load-test', 'wrk'),
  ab: app('apache', 'ApacheBench'),
  httpd: app('apache', 'Apache'),
  apachectl: app('apache', 'Apache'),
  tea: app('gitea', 'Gitea'),
  berg: app('forgejo', 'Forgejo'),
  jira: app('jira', 'Jira'),
  src: app('sourcegraph', 'Sourcegraph'),
  cody: app('sourcegraph', 'Cody'),
  // ── Databases, queues and data tools
  pg_dump: app('postgresql', 'PostgreSQL'),
  pg_dumpall: app('postgresql', 'PostgreSQL'),
  pg_restore: app('postgresql', 'PostgreSQL'),
  pg_ctl: app('postgresql', 'PostgreSQL'),
  pgbench: app('postgresql', 'pgbench'),
  pg_upgrade: app('postgresql', 'PostgreSQL'),
  mysqldump: app('mysql', 'MySQL'),
  mysqlsh: app('mysql', 'MySQL Shell'),
  mongod: app('mongodb', 'MongoDB'),
  mongodump: app('mongodb', 'MongoDB'),
  mongorestore: app('mongodb', 'MongoDB'),
  mongoexport: app('mongodb', 'MongoDB'),
  mongoimport: app('mongodb', 'MongoDB'),
  atlas: app('mongodb', 'MongoDB Atlas'),
  'redis-server': app('redis', 'Redis'),
  'redis-benchmark': app('redis', 'Redis'),
  'valkey-cli': app('valkey', 'Valkey'),
  'valkey-server': app('valkey', 'Valkey'),
  memcached: app('memcached', 'Memcached'),
  cqlsh: app('cassandra', 'Cassandra'),
  cassandra: app('cassandra', 'Cassandra'),
  nodetool: app('cassandra', 'Cassandra'),
  elasticsearch: app('elasticsearch', 'Elasticsearch'),
  opensearch: app('opensearch', 'OpenSearch'),
  meilisearch: app('meilisearch', 'Meilisearch'),
  'typesense-server': app('typesense', 'Typesense'),
  'cypher-shell': app('neo4j', 'Neo4j'),
  neo4j: app('neo4j', 'Neo4j'),
  surreal: app('surrealdb', 'SurrealDB'),
  cockroach: app('cockroachdb', 'CockroachDB'),
  sqlcmd: app('sql-server', 'SQL Server'),
  'mssql-cli': app('sql-server', 'SQL Server'),
  sqlplus: app('oracle', 'SQL*Plus'),
  snowsql: app('snowflake', 'Snowflake'),
  snow: app('snowflake', 'Snowflake'),
  databricks: app('databricks', 'Databricks'),
  dbt: app('dbt', 'dbt'),
  airflow: app('airflow', 'Airflow'),
  dagster: app('dagster', 'Dagster'),
  prefect: app('prefect', 'Prefect'),
  'spark-shell': app('spark', 'Spark'),
  'spark-submit': app('spark', 'Spark'),
  'spark-sql': app('spark', 'Spark'),
  pyspark: app('spark', 'PySpark'),
  hadoop: app('hadoop', 'Hadoop'),
  hdfs: app('hadoop', 'HDFS'),
  trino: app('trino', 'Trino'),
  presto: app('presto', 'Presto'),
  kcat: app('kafka', 'kcat'),
  kafkacat: app('kafka', 'kcat'),
  'kafka-topics': app('kafka', 'Kafka'),
  'kafka-console-producer': app('kafka', 'Kafka'),
  'kafka-server-start': app('kafka', 'Kafka'),
  rpk: app('redpanda', 'Redpanda'),
  nats: app('nats', 'NATS'),
  'nats-server': app('nats', 'NATS'),
  pulsar: app('pulsar', 'Pulsar'),
  'pulsar-admin': app('pulsar', 'Pulsar'),
  mosquitto: app('mosquitto', 'Mosquitto'),
  mosquitto_sub: app('mosquitto', 'Mosquitto'),
  mosquitto_pub: app('mosquitto', 'Mosquitto'),
  etcd: app('etcd', 'etcd'),
  etcdctl: app('etcd', 'etcd'),
  zkcli: app('zookeeper', 'ZooKeeper'),
  zkserver: app('zookeeper', 'ZooKeeper'),
  flyway: app('flyway', 'Flyway'),
  liquibase: app('liquibase', 'Liquibase'),
  dbmate: app('database-migrate', 'dbmate'),
  migrate: app('database-migrate', 'migrate'),
  alembic: app('database-migrate', 'Alembic'),
  sqlx: app('rust', 'SQLx'),
  diesel: app('rust', 'Diesel'),
  sqlc: app('go', 'sqlc'),
  datasette: app('sqlite', 'Datasette'),
  'sqlite-utils': app('sqlite', 'sqlite-utils'),
  csvlens: app('visidata', 'csvlens'),
  'tidy-viewer': app('visidata', 'tidy-viewer'),
  xsv: app('visidata', 'xsv'),
  qsv: app('visidata', 'qsv'),
  mlr: app('visidata', 'Miller'),
  yq: app('jq', 'yq'),
  gojq: app('jq', 'gojq'),
  jaq: app('jq', 'jaq'),
  dasel: app('jq', 'dasel'),
  influxd: app('influxdb', 'InfluxDB'),
  questdb: app('questdb', 'QuestDB'),
  'clickhouse-local': app('clickhouse', 'ClickHouse'),
  chdb: app('clickhouse', 'chDB'),
  // ── Web frameworks, bundlers and test runners
  next: app('nextjs', 'Next.js'),
  nuxi: app('nuxt', 'Nuxt'),
  nuxt: app('nuxt', 'Nuxt'),
  astro: app('astro', 'Astro'),
  'svelte-kit': app('svelte', 'SvelteKit'),
  'svelte-check': app('svelte', 'Svelte'),
  ng: app('angular', 'Angular'),
  vue: app('vue', 'Vue'),
  'vue-cli-service': app('vue', 'Vue'),
  remix: app('remix', 'Remix'),
  'react-router': app('remix', 'React Router'),
  'react-native': app('react', 'React Native'),
  gatsby: app('gatsby', 'Gatsby'),
  ember: app('ember', 'Ember'),
  storybook: app('storybook', 'Storybook'),
  sb: app('storybook', 'Storybook'),
  webpack: app('webpack', 'webpack'),
  'webpack-dev-server': app('webpack', 'webpack'),
  rollup: app('rollup', 'Rollup'),
  esbuild: app('esbuild', 'esbuild'),
  parcel: app('parcel', 'Parcel'),
  rspack: app('rspack', 'Rspack'),
  rsbuild: app('rsbuild', 'Rsbuild'),
  rolldown: app('vite', 'Rolldown'),
  vitepress: app('vitepress', 'VitePress'),
  biome: app('biome', 'Biome'),
  eslint: app('eslint', 'ESLint'),
  prettier: app('prettier', 'Prettier'),
  oxlint: app('oxc', 'Oxlint'),
  oxfmt: app('oxc', 'oxfmt'),
  tsc: app('typescript', 'TypeScript'),
  tsgo: app('typescript', 'TypeScript'),
  tsx: app('typescript', 'tsx'),
  'ts-node': app('typescript', 'ts-node'),
  jest: app('jest', 'Jest'),
  vitest: app('vitest', 'Vitest'),
  playwright: app('playwright', 'Playwright'),
  cypress: app('cypress', 'Cypress'),
  mocha: app('mocha', 'Mocha'),
  nx: app('nx', 'Nx'),
  lerna: app('lerna', 'Lerna'),
  changeset: app('changesets', 'Changesets'),
  knip: app('typescript', 'Knip'),
  electron: app('electron', 'Electron'),
  'electron-builder': app('electron', 'electron-builder'),
  electrobun: app('bun', 'Electrobun'),
  tauri: app('tauri', 'Tauri'),
  ionic: app('ionic', 'Ionic'),
  nodemon: app('nodemon', 'nodemon'),
  pm2: app('pm2', 'PM2'),
  corepack: app('node', 'Corepack'),
  fnm: app('node', 'fnm'),
  nvm: app('node', 'nvm'),
  volta: app('node', 'Volta'),
  miniflare: app('cloudflare', 'Miniflare'),
  hugo: app('hugo', 'Hugo'),
  jekyll: app('jekyll', 'Jekyll'),
  eleventy: app('eleventy', 'Eleventy'),
  zola: app('zola', 'Zola'),
  docusaurus: app('docusaurus', 'Docusaurus'),
  mkdocs: app('docs-site', 'MkDocs'),
  'sphinx-build': app('sphinx', 'Sphinx'),
  'sphinx-autobuild': app('sphinx', 'Sphinx'),
  mdbook: app('mdbook', 'mdBook'),
  mintlify: app('mintlify', 'Mintlify'),
  // ── More languages, package managers and toolchains
  pip: app('python', 'pip'),
  pip3: app('python', 'pip'),
  pipx: app('python', 'pipx'),
  pdm: app('pdm', 'PDM'),
  hatch: app('python', 'Hatch'),
  rye: app('rye', 'Rye'),
  ruff: app('ruff', 'Ruff'),
  black: app('python', 'Black'),
  mypy: app('mypy', 'mypy'),
  pyright: app('python', 'Pyright'),
  ty: app('python', 'ty'),
  pytest: app('pytest', 'pytest'),
  'py.test': app('pytest', 'pytest'),
  tox: app('python', 'tox'),
  nox: app('python', 'nox'),
  pyenv: app('python', 'pyenv'),
  pixi: app('conda', 'Pixi'),
  micromamba: app('conda', 'micromamba'),
  'django-admin': app('django', 'Django'),
  flask: app('flask', 'Flask'),
  fastapi: app('fastapi', 'FastAPI'),
  uvicorn: app('fastapi', 'Uvicorn'),
  gunicorn: app('gunicorn', 'Gunicorn'),
  celery: app('celery', 'Celery'),
  streamlit: app('streamlit', 'Streamlit'),
  gradio: app('gradio', 'Gradio'),
  marimo: app('marimo', 'marimo'),
  'jupyter-lab': app('jupyter', 'JupyterLab'),
  'jupyter-notebook': app('jupyter', 'Jupyter'),
  gem: app('rubygems', 'RubyGems'),
  rake: app('ruby', 'Rake'),
  rspec: app('rspec', 'RSpec'),
  rbenv: app('ruby', 'rbenv'),
  rvm: app('ruby', 'RVM'),
  pod: app('cocoapods', 'CocoaPods'),
  fastlane: app('fastlane', 'fastlane'),
  composer: app('composer', 'Composer'),
  laravel: app('laravel', 'Laravel'),
  symfony: app('symfony', 'Symfony'),
  xcodebuild: app('xcode', 'Xcode'),
  xcrun: app('xcode', 'Xcode'),
  'xcode-select': app('xcode', 'Xcode'),
  xcodes: app('xcode', 'Xcode'),
  simctl: app('xcode', 'Simulator'),
  swiftlint: app('swift', 'SwiftLint'),
  swiftformat: app('swift', 'SwiftFormat'),
  tuist: app('swift', 'Tuist'),
  mvn: app('maven', 'Maven'),
  mvnw: app('maven', 'Maven'),
  ant: app('apache-ant', 'Ant'),
  groovy: app('groovy', 'Groovy'),
  clj: app('clojure', 'Clojure'),
  clojure: app('clojure', 'Clojure'),
  lein: app('clojure', 'Leiningen'),
  bb: app('clojure', 'Babashka'),
  racket: app('racket', 'Racket'),
  raco: app('racket', 'Racket'),
  sbcl: app('common-lisp', 'SBCL'),
  clisp: app('common-lisp', 'CLISP'),
  ros: app('common-lisp', 'Roswell'),
  guile: app('scheme', 'Guile'),
  chez: app('scheme', 'Chez Scheme'),
  scheme: app('scheme', 'Scheme'),
  rscript: app('r', 'R'),
  radian: app('r', 'radian'),
  octave: app('octave', 'Octave'),
  'octave-cli': app('octave', 'Octave'),
  matlab: app('matlab', 'MATLAB'),
  sage: app('sage', 'SageMath'),
  perl: app('perl', 'Perl'),
  cpan: app('perl', 'CPAN'),
  cpanm: app('perl', 'cpanminus'),
  raku: app('raku', 'Raku'),
  rakudo: app('raku', 'Raku'),
  tclsh: app('tcl', 'Tcl'),
  nim: app('nim', 'Nim'),
  nimble: app('nim', 'Nimble'),
  odin: app('odin', 'Odin'),
  dmd: app('d', 'D'),
  ldc2: app('d', 'LDC'),
  dub: app('d', 'DUB'),
  gfortran: app('fortran', 'Fortran'),
  cobc: app('cobol', 'COBOL'),
  elm: app('elm', 'Elm'),
  purs: app('purescript', 'PureScript'),
  spago: app('purescript', 'Spago'),
  fsi: app('fsharp', 'F#'),
  idris2: app('idris', 'Idris'),
  lean: app('lean', 'Lean'),
  lake: app('lean', 'Lake'),
  elan: app('lean', 'elan'),
  ghc: app('haskell', 'GHC'),
  ghcup: app('haskell', 'GHCup'),
  rebar3: app('erlang', 'rebar3'),
  solc: app('solidity', 'Solidity'),
  forge: app('foundry', 'Foundry'),
  cast: app('foundry', 'Foundry'),
  anvil: app('foundry', 'Anvil'),
  chisel: app('foundry', 'Chisel'),
  hardhat: app('hardhat', 'Hardhat'),
  'wasm-pack': app('webassembly', 'wasm-pack'),
  wasmtime: app('webassembly', 'Wasmtime'),
  wasmer: app('wasmer', 'Wasmer'),
  emcc: app('webassembly', 'Emscripten'),
  wat2wasm: app('webassembly', 'WABT'),
  'rust-analyzer': app('rust', 'rust-analyzer'),
  'cargo-watch': app('rust', 'cargo-watch'),
  cross: app('rust', 'cross'),
  air: app('go', 'Air'),
  'golangci-lint': app('go', 'golangci-lint'),
  gofmt: app('go', 'gofmt'),
  gopls: app('go', 'gopls'),
  dlv: app('go', 'Delve'),
  templ: app('go', 'templ'),
  buf: app('protobuf', 'Buf'),
  protoc: app('protobuf', 'protoc'),
  grpcurl: app('grpc', 'gRPCurl'),
  evans: app('grpc', 'Evans'),
  ghz: app('grpc', 'ghz'),
  ninja: app('cmake', 'Ninja'),
  meson: app('cmake', 'Meson'),
  ctest: app('cmake', 'CTest'),
  gdb: app('debugger', 'GDB'),
  lldb: app('debugger', 'LLDB'),
  valgrind: app('debugger', 'Valgrind'),
  rr: app('debugger', 'rr'),
  strace: app('debugger', 'strace'),
  ltrace: app('debugger', 'ltrace'),
  perf: app('debugger', 'perf'),
  pandoc: app('pandoc', 'Pandoc'),
  typst: app('typst', 'Typst'),
  latexmk: app('latex', 'LaTeX'),
  pdflatex: app('latex', 'LaTeX'),
  xelatex: app('latex', 'XeLaTeX'),
  lualatex: app('latex', 'LuaLaTeX'),
  tectonic: app('latex', 'Tectonic'),
  quarto: app('quarto', 'Quarto'),
  asciidoctor: app('asciidoctor', 'Asciidoctor'),
  // ── Editors, IDEs and terminals
  subl: app('sublime', 'Sublime Text'),
  smerge: app('sublime', 'Sublime Merge'),
  idea: app('jetbrains', 'IntelliJ IDEA'),
  pycharm: app('jetbrains', 'PyCharm'),
  webstorm: app('jetbrains', 'WebStorm'),
  goland: app('jetbrains', 'GoLand'),
  clion: app('jetbrains', 'CLion'),
  rider: app('jetbrains', 'Rider'),
  phpstorm: app('jetbrains', 'PhpStorm'),
  rubymine: app('jetbrains', 'RubyMine'),
  datagrip: app('jetbrains', 'DataGrip'),
  rustrover: app('jetbrains', 'RustRover'),
  fleet: app('jetbrains', 'Fleet'),
  studio: app('android-studio', 'Android Studio'),
  lapce: app('lapce', 'Lapce'),
  cursor: app('cursor', 'Cursor'),
  windsurf: app('windsurf', 'Windsurf'),
  codium: app('vscodium', 'VSCodium'),
  'code-insiders': app('vscode', 'VS Code Insiders'),
  neovide: app('neovim', 'Neovide'),
  doom: app('emacs', 'Doom Emacs'),
  ne: app('text-editor', 'ne'),
  joe: app('text-editor', 'JOE'),
  jed: app('text-editor', 'Jed'),
  mg: app('text-editor', 'mg'),
  mcedit: app('mc', 'mcedit'),
  ed: app('text-editor', 'ed'),
  ox: app('text-editor', 'Ox'),
  'amp-editor': app('text-editor', 'Amp'),
  hexyl: app('hex-viewer', 'hexyl'),
  xxd: app('hex-viewer', 'xxd'),
  hexdump: app('hex-viewer', 'hexdump'),
  kitty: app('kitty', 'kitty'),
  kitten: app('kitty', 'kitty'),
  alacritty: app('alacritty', 'Alacritty'),
  ghostty: app('ghostty', 'Ghostty'),
  wezterm: app('wezterm', 'WezTerm'),
  byobu: app('tmux', 'Byobu'),
  tmate: app('tmux', 'tmate'),
  abduco: app('screen', 'abduco'),
  dtach: app('screen', 'dtach'),
  dvtm: app('screen', 'dvtm'),
  asciinema: app('asciinema', 'asciinema'),
  vhs: app('terminal-recorder', 'VHS'),
  freeze: app('terminal-recorder', 'Freeze'),
  agg: app('terminal-recorder', 'agg'),
  ttyd: app('terminal-recorder', 'ttyd'),
  slides: app('presentation', 'Slides'),
  presenterm: app('presentation', 'presenterm'),
  mdcat: app('glow', 'mdcat'),
  frogmouth: app('glow', 'Frogmouth'),
  mdless: app('glow', 'mdless'),
  // ── Shell utilities and process runners
  rg: app('ripgrep', 'ripgrep'),
  ag: app('ripgrep', 'The Silver Searcher'),
  ack: app('ripgrep', 'ack'),
  ugrep: app('ripgrep', 'ugrep'),
  fd: app('fd', 'fd'),
  fdfind: app('fd', 'fd'),
  eza: app('file-list', 'eza'),
  exa: app('file-list', 'exa'),
  lsd: app('file-list', 'lsd'),
  tree: app('file-list', 'tree'),
  zoxide: app('zoxide', 'zoxide'),
  zi: app('zoxide', 'zoxide'),
  tldr: app('man', 'tldr'),
  navi: app('cheatsheet', 'navi'),
  cheat: app('cheatsheet', 'cheat'),
  hyperfine: app('benchmark', 'hyperfine'),
  tokei: app('code-stats', 'tokei'),
  scc: app('code-stats', 'scc'),
  cloc: app('code-stats', 'cloc'),
  onefetch: app('fetch', 'onefetch'),
  watchexec: app('file-watch', 'watchexec'),
  entr: app('file-watch', 'entr'),
  fswatch: app('file-watch', 'fswatch'),
  watchman: app('file-watch', 'Watchman'),
  mprocs: app('process-runner', 'mprocs'),
  'process-compose': app('process-runner', 'process-compose'),
  overmind: app('process-runner', 'Overmind'),
  foreman: app('process-runner', 'Foreman'),
  honcho: app('process-runner', 'Honcho'),
  hivemind: app('process-runner', 'Hivemind'),
  pueue: app('process-runner', 'Pueue'),
  just: app('just', 'just'),
  starship: app('starship', 'Starship'),
  chezmoi: app('dotfiles', 'chezmoi'),
  stow: app('dotfiles', 'GNU Stow'),
  yadm: app('dotfiles', 'yadm'),
  lnav: app('journal', 'lnav'),
  tspin: app('journal', 'tailspin'),
  dmesg: app('journal', 'dmesg'),
  tail: app('journal', 'tail'),
  multitail: app('journal', 'MultiTail'),
  'angle-grinder': app('journal', 'angle-grinder'),
  agrind: app('journal', 'angle-grinder'),
  rsync: app('file-sync', 'rsync'),
  rclone: app('rclone', 'rclone'),
  restic: app('backup', 'restic'),
  borg: app('borg', 'Borg'),
  kopia: app('backup', 'Kopia'),
  duplicity: app('backup', 'Duplicity'),
  syncthing: app('syncthing', 'Syncthing'),
  croc: app('file-sync', 'croc'),
  'magic-wormhole': app('file-sync', 'Magic Wormhole'),
  wormhole: app('file-sync', 'Magic Wormhole'),
  unison: app('file-sync', 'Unison'),
  // ── Monitors and system tools
  dust: app('ncdu', 'dust'),
  duf: app('ncdu', 'duf'),
  diskonaut: app('ncdu', 'diskonaut'),
  procs: app('top', 'procs'),
  gtop: app('top', 'gtop'),
  gotop: app('top', 'gotop'),
  ytop: app('top', 'ytop'),
  vtop: app('top', 'vtop'),
  nmon: app('top', 'nmon'),
  iotop: app('top', 'iotop'),
  powertop: app('thermals', 'PowerTOP'),
  kmon: app('top', 'kmon'),
  asitop: app('nvtop', 'asitop'),
  macmon: app('nvtop', 'macmon'),
  'nvidia-smi': app('nvtop', 'nvidia-smi'),
  intel_gpu_top: app('nvtop', 'intel_gpu_top'),
  systemctl: app('systemd', 'systemctl'),
  'systemctl-tui': app('systemd', 'systemctl-tui'),
  sysz: app('systemd', 'sysz'),
  loginctl: app('systemd', 'loginctl'),
  launchctl: app('apple', 'launchctl'),
  bmon: app('bandwhich', 'bmon'),
  vnstat: app('bandwhich', 'vnStat'),
  sniffnet: app('bandwhich', 'Sniffnet'),
  ping: app('gping', 'ping'),
  ping6: app('gping', 'ping'),
  traceroute: app('trippy', 'traceroute'),
  tracepath: app('trippy', 'tracepath'),
  dig: app('dns', 'dig'),
  drill: app('dns', 'drill'),
  nslookup: app('dns', 'nslookup'),
  host: app('dns', 'host'),
  dog: app('dns', 'dog'),
  doggo: app('dns', 'doggo'),
  whois: app('dns', 'whois'),
  nc: app('netcat', 'netcat'),
  ncat: app('netcat', 'Ncat'),
  netcat: app('netcat', 'netcat'),
  socat: app('netcat', 'socat'),
  telnet: app('netcat', 'telnet'),
  websocat: app('netcat', 'websocat'),
  wscat: app('netcat', 'wscat'),
  scp: app('ssh', 'scp'),
  sftp: app('ssh', 'SFTP'),
  autossh: app('ssh', 'autossh'),
  sshuttle: app('ssh', 'sshuttle'),
  'ssh-keygen': app('ssh', 'ssh-keygen'),
  'ssh-copy-id': app('ssh', 'SSH'),
  wget: app('download', 'Wget'),
  wget2: app('download', 'Wget'),
  aria2c: app('download', 'aria2'),
  'transmission-cli': app('transmission', 'Transmission'),
  'transmission-remote': app('transmission', 'Transmission'),
  'qbittorrent-nox': app('qbittorrent', 'qBittorrent'),
  speedtest: app('speedtest', 'Speedtest'),
  'speedtest-cli': app('speedtest', 'Speedtest'),
  fast: app('speedtest', 'fast'),
  iperf: app('speedtest', 'iPerf'),
  iperf3: app('speedtest', 'iPerf3'),
  nmap: app('network-scan', 'Nmap'),
  masscan: app('network-scan', 'masscan'),
  rustscan: app('network-scan', 'RustScan'),
  'arp-scan': app('network-scan', 'arp-scan'),
  tcpdump: app('wireshark', 'tcpdump'),
  tshark: app('wireshark', 'TShark'),
  termshark: app('wireshark', 'termshark'),
  wireshark: app('wireshark', 'Wireshark'),
  mitmproxy: app('mitmproxy', 'mitmproxy'),
  mitmweb: app('mitmproxy', 'mitmproxy'),
  mitmdump: app('mitmproxy', 'mitmproxy'),
  msfconsole: app('metasploit', 'Metasploit'),
  hashcat: app('hashcat', 'hashcat'),
  john: app('password-crack', 'John the Ripper'),
  hydra: app('password-crack', 'Hydra'),
  sqlmap: app('security-scan', 'sqlmap'),
  nikto: app('security-scan', 'Nikto'),
  nuclei: app('security-scan', 'Nuclei'),
  ffuf: app('security-scan', 'ffuf'),
  gobuster: app('security-scan', 'Gobuster'),
  openvpn: app('openvpn', 'OpenVPN'),
  wg: app('wireguard', 'WireGuard'),
  'wg-quick': app('wireguard', 'WireGuard'),
  'zerotier-cli': app('zerotier', 'ZeroTier'),
  nordvpn: app('nordvpn', 'NordVPN'),
  mullvad: app('mullvad', 'Mullvad'),
  protonvpn: app('vpn', 'Proton VPN'),
  'protonvpn-cli': app('vpn', 'Proton VPN'),
  headscale: app('tailscale', 'Headscale'),
  tor: app('tor', 'Tor'),
  bore: app('ngrok', 'bore'),
  frpc: app('ngrok', 'frp'),
  'qemu-system-x86_64': app('qemu', 'QEMU'),
  'qemu-system-aarch64': app('qemu', 'QEMU'),
  'qemu-img': app('qemu', 'QEMU'),
  vboxmanage: app('virtualbox', 'VirtualBox'),
  vmrun: app('vmware', 'VMware'),
  multipass: app('multipass', 'Multipass'),
  virsh: app('virtual-machine', 'virsh'),
  'virt-install': app('virtual-machine', 'virt-install'),
  utmctl: app('virtual-machine', 'UTM'),
  tart: app('virtual-machine', 'Tart'),
  wsl: app('windows', 'WSL'),
  winget: app('windows', 'winget'),
  scoop: app('scoop', 'Scoop'),
  choco: app('chocolatey', 'Chocolatey'),
  apk: app('alpine', 'apk'),
  emerge: app('gentoo', 'Portage'),
  'xbps-install': app('void-linux', 'XBPS'),
  'xbps-query': app('void-linux', 'XBPS'),
  'nixos-rebuild': app('nix', 'NixOS'),
  'home-manager': app('nix', 'Home Manager'),
  'darwin-rebuild': app('nix', 'nix-darwin'),
  'nix-env': app('nix', 'Nix'),
  'nix-build': app('nix', 'Nix'),
  'nix-store': app('nix', 'Nix'),
  'nix-collect-garbage': app('nix', 'Nix'),
  nh: app('nix', 'nh'),
  port: app('macports', 'MacPorts'),
  pkg: app('freebsd', 'pkg'),
  yum: app('red-hat', 'YUM'),
  rpm: app('red-hat', 'RPM'),
  'rpm-ostree': app('fedora', 'rpm-ostree'),
  dpkg: app('debian', 'dpkg'),
  aptitude: app('debian', 'aptitude'),
  nala: app('debian', 'Nala'),
  snap: app('snapcraft', 'Snap'),
  snapcraft: app('snapcraft', 'Snapcraft'),
  flatpak: app('flatpak', 'Flatpak'),
  appimagetool: app('appimage', 'AppImage'),
  mas: app('apple', 'Mac App Store'),
  softwareupdate: app('apple', 'Software Update'),
  topgrade: app('package-update', 'Topgrade'),
  eopkg: app('package-update', 'eopkg'),
  pamac: app('manjaro', 'Pamac'),
  'termux-setup-storage': app('termux', 'Termux'),
  'rpi-update': app('raspberry-pi', 'Raspberry Pi'),
  'raspi-config': app('raspberry-pi', 'Raspberry Pi'),
  // ── Secrets and keys
  gpg: app('gnupg', 'GnuPG'),
  gpg2: app('gnupg', 'GnuPG'),
  openssl: app('openssl', 'OpenSSL'),
  keybase: app('keybase', 'Keybase'),
  age: app('encryption', 'age'),
  rage: app('encryption', 'rage'),
  sops: app('encryption', 'SOPS'),
  pass: app('password-store', 'pass'),
  gopass: app('password-store', 'gopass'),
  'keepassxc-cli': app('keepassxc', 'KeePassXC'),
  kpcli: app('keepassxc', 'kpcli'),
  lpass: app('lastpass', 'LastPass'),
  rbw: app('bitwarden', 'rbw'),
  bws: app('bitwarden', 'Bitwarden Secrets'),
  doppler: app('doppler', 'Doppler'),
  infisical: app('encryption', 'Infisical'),
  ykman: app('yubico', 'YubiKey Manager'),
  step: app('encryption', 'step'),
  mkcert: app('encryption', 'mkcert'),
  certbot: app('encryption', 'Certbot'),
  // ── Media, notes, chat and fun
  ffplay: app('ffmpeg', 'ffplay'),
  ffprobe: app('ffmpeg', 'ffprobe'),
  mpd: app('ncmpcpp', 'MPD'),
  mpc: app('ncmpcpp', 'mpc'),
  rmpc: app('ncmpcpp', 'rmpc'),
  spotifyd: app('spotify', 'spotifyd'),
  psst: app('spotify', 'Psst'),
  mocp: app('cmus', 'MOC'),
  pianobar: app('cmus', 'pianobar'),
  kew: app('cmus', 'kew'),
  castero: app('podcast', 'castero'),
  podboat: app('podcast', 'Podboat'),
  ytui: app('youtube', 'ytui'),
  'youtube-tui': app('youtube', 'youtube-tui'),
  ytermusic: app('youtube', 'YTerMusic'),
  'ani-cli': app('video', 'ani-cli'),
  'mov-cli': app('video', 'mov-cli'),
  handbrakecli: app('video', 'HandBrake'),
  mplayer: app('video', 'MPlayer'),
  sox: app('audio', 'SoX'),
  magick: app('image', 'ImageMagick'),
  chafa: app('image', 'chafa'),
  viu: app('image', 'viu'),
  timg: app('image', 'timg'),
  catimg: app('image', 'catimg'),
  feh: app('image', 'feh'),
  imv: app('image', 'imv'),
  exiftool: app('image', 'ExifTool'),
  gimp: app('gimp', 'GIMP'),
  audacity: app('audacity', 'Audacity'),
  obs: app('obs', 'OBS'),
  nb: app('notes', 'nb'),
  zk: app('notes', 'zk'),
  jrnl: app('notes', 'jrnl'),
  obsidian: app('obsidian', 'Obsidian'),
  joplin: app('joplin', 'Joplin'),
  logseq: app('logseq', 'Logseq'),
  dooit: app('todo', 'dooit'),
  taskell: app('todo', 'taskell'),
  todo: app('todo', 'todo.txt'),
  topydo: app('todo', 'topydo'),
  ultralist: app('todo', 'Ultralist'),
  timew: app('taskwarrior', 'Timewarrior'),
  watson: app('time-tracking', 'Watson'),
  toggl: app('time-tracking', 'Toggl'),
  gcalcli: app('google-calendar', 'Google Calendar'),
  khard: app('calcurse', 'khard'),
  vdirsyncer: app('calcurse', 'vdirsyncer'),
  ledger: app('accounting', 'Ledger'),
  hledger: app('accounting', 'hledger'),
  'hledger-ui': app('accounting', 'hledger'),
  'bean-check': app('accounting', 'Beancount'),
  fava: app('accounting', 'Fava'),
  cointop: app('markets', 'cointop'),
  ticker: app('markets', 'ticker'),
  tickrs: app('markets', 'tickrs'),
  nchat: app('chat', 'nchat'),
  gurk: app('signal', 'gurk'),
  scli: app('signal', 'scli'),
  'signal-cli': app('signal', 'Signal'),
  'slack-term': app('slack', 'slack-term'),
  matterhorn: app('mattermost', 'Matterhorn'),
  'twitch-tui': app('twitch', 'twitch-tui'),
  tuisky: app('bluesky', 'tuisky'),
  steamcmd: app('steam', 'SteamCMD'),
  cmatrix: app('fun', 'cmatrix'),
  pipes: app('fun', 'pipes.sh'),
  cbonsai: app('fun', 'cbonsai'),
  asciiquarium: app('fun', 'asciiquarium'),
  lolcat: app('fun', 'lolcat'),
  cowsay: app('fun', 'cowsay'),
  'tty-clock': app('clock', 'tty-clock'),
  peaclock: app('clock', 'peaclock'),
  termdown: app('clock', 'termdown'),
  ttyper: app('typing', 'ttyper'),
  typioca: app('typing', 'typioca'),
  toipe: app('typing', 'toipe'),
  smassh: app('typing', 'smassh'),
  'chess-tui': app('chess', 'chess-tui'),
  stockfish: app('chess', 'Stockfish'),
  nethack: app('game', 'NetHack'),
  tetrigo: app('game', 'tetrigo'),
  tetris: app('game', 'Tetris'),
  bastet: app('game', 'bastet'),
  nudoku: app('game', 'nudoku'),
  weathr: app('weather', 'weathr'),
  wego: app('weather', 'wego'),
  // ── More AI and model CLIs
  openai: app('openai', 'OpenAI'),
  chatgpt: app('openai', 'ChatGPT'),
  tgpt: app('llm', 'tgpt'),
  whisper: app('openai', 'Whisper'),
  'whisper-cli': app('llama-cpp', 'whisper.cpp'),
  llamafile: app('llama-cpp', 'llamafile'),
  vllm: app('vllm', 'vLLM'),
  fabric: app('fabric', 'Fabric'),
  exo: app('llm', 'exo'),
  ramalama: app('ollama', 'RamaLama'),
  jules: app('jules', 'Jules'),
  deepseek: app('deepseek', 'DeepSeek'),
  perplexity: app('perplexity', 'Perplexity'),
  crewai: app('llm', 'CrewAI'),
  langgraph: app('llm', 'LangGraph'),
  'mlx_lm.generate': app('llm', 'MLX'),
  'mlx_lm.chat': app('llm', 'MLX'),
  'open-webui': app('llm', 'Open WebUI'),
}

/** Commands named by a subcommand of their own (`gh dash` is GitHub Dash, not the GitHub CLI). */
const SUBCOMMAND_PROGRAMS: Readonly<Record<string, Readonly<Record<string, CliAgent>>>> = {
  gh: { dash: app('github', 'GitHub Dash'), copilot: app('copilot', 'Copilot CLI') },
  docker: {
    compose: app('docker', 'Docker Compose'),
    sandbox: app('docker', 'Docker Sandboxes'),
    buildx: app('docker', 'Docker Buildx'),
    scout: app('docker', 'Docker Scout'),
  },
  ollama: { run: app('ollama', 'Ollama') },
  git: { butler: app('gitbutler', 'GitButler') },
  cargo: {
    tauri: app('tauri', 'Tauri'),
    watch: app('rust', 'cargo-watch'),
    leptos: app('rust', 'Leptos'),
  },
  dotnet: { fsi: app('fsharp', 'F#') },
  php: { artisan: app('laravel', 'Laravel') },
  python: { 'manage.py': app('django', 'Django') },
  python3: { 'manage.py': app('django', 'Django') },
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
  '@11ty/eleventy': PROGRAMS['eleventy']!,
  '@angular/cli': PROGRAMS['ng']!,
  '@vue/cli': PROGRAMS['vue']!,
  '@storybook/cli': PROGRAMS['storybook']!,
  '@biomejs/biome': PROGRAMS['biome']!,
  '@playwright/test': PROGRAMS['playwright']!,
  '@changesets/cli': PROGRAMS['changeset']!,
  '@tauri-apps/cli': PROGRAMS['tauri']!,
  '@ionic/cli': PROGRAMS['ionic']!,
  '@sentry/cli': PROGRAMS['sentry-cli']!,
  '@shopify/cli': PROGRAMS['shopify']!,
  '@sanity/cli': PROGRAMS['sanity']!,
  '@railway/cli': PROGRAMS['railway']!,
  '@astrojs/cli': PROGRAMS['astro']!,
  'netlify-cli': PROGRAMS['netlify']!,
  'firebase-tools': PROGRAMS['firebase']!,
  'aws-cdk': PROGRAMS['cdk']!,
  'aws-sam-cli': PROGRAMS['sam']!,
  awsebcli: PROGRAMS['eb']!,
  'create-next-app': PROGRAMS['next']!,
  'create-vite': PROGRAMS['vite']!,
  'create-astro': PROGRAMS['astro']!,
  'create-react-router': PROGRAMS['react-router']!,
  sv: PROGRAMS['svelte-kit']!,
  typescript: PROGRAMS['tsc']!,
  ripgrep: PROGRAMS['rg']!,
  'fd-find': PROGRAMS['fd']!,
  'dbt-core': PROGRAMS['dbt']!,
  'apache-airflow': PROGRAMS['airflow']!,
  mitmproxy: PROGRAMS['mitmproxy']!,
  'magic-wormhole': PROGRAMS['wormhole']!,
  'speedtest-cli': PROGRAMS['speedtest']!,
  frogmouth: PROGRAMS['frogmouth']!,
  'open-webui': PROGRAMS['open-webui']!,
  'mlx-lm': PROGRAMS['mlx_lm.generate']!,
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
  'torsocks',
  'proxychains',
  'proxychains4',
  'tsocks',
  'firejail',
  'chronic',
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
  op: ['run'],
  doppler: ['run'],
  infisical: ['run'],
  dotenvx: ['run'],
  'aws-vault': ['exec'],
}

/** Runner subcommands whose own words (tools, environments, folders) run up to a `--`. */
const UNTIL_DASHES: ReadonlySet<string> = new Set([
  'mise',
  'rtx',
  'asdf',
  'direnv',
  'nix',
  'pixi',
  'op',
  'doppler',
  'infisical',
  'dotenvx',
  'aws-vault',
])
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

/** JS `.` excludes these four line terminators. */
function isLineTerminator(code: number): boolean {
  return code === 10 || code === 13 || code === 0x2028 || code === 0x2029
}

/** Lower case only when ASCII already has no upper-case and the text is ASCII. */
function lowerProgramText(value: string): string {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index)
    if ((code >= 65 && code <= 90) || code >= 128) return value.toLowerCase()
  }
  return value
}

/** Whether the dot at `dot` starts a `.exe`, `.cmd`, `.bat`, `.ps1`, `.com`, `.sh`, `.py`, `.js` or `.mjs` suffix. */
function hasProgramExtension(name: string, dot: number): boolean {
  const size = name.length - dot - 1
  if (size === 2) {
    const a = name.charCodeAt(dot + 1)
    const b = name.charCodeAt(dot + 2)
    return (a === 115 && b === 104) || (a === 112 && b === 121) || (a === 106 && b === 115)
  }
  if (size === 3) {
    const a = name.charCodeAt(dot + 1)
    const b = name.charCodeAt(dot + 2)
    const c = name.charCodeAt(dot + 3)
    return (
      (a === 101 && b === 120 && c === 101) ||
      (a === 99 && b === 109 && c === 100) ||
      (a === 98 && b === 97 && c === 116) ||
      (a === 112 && b === 115 && c === 49) ||
      (a === 99 && b === 111 && c === 109) ||
      (a === 109 && b === 106 && c === 115)
    )
  }
  return false
}

/** Strip the `[\d.]+` version tail of `python3.12`, `node22`; other names stay unchanged. */
function stripInterpreterVersion(name: string): string {
  let prefixLength = 0
  switch (name.charCodeAt(0)) {
    case 112:
      if (name.startsWith('python')) prefixLength = 6
      else if (name.startsWith('pypy')) prefixLength = 4
      else if (name.startsWith('php')) prefixLength = 3
      else if (name.startsWith('perl')) prefixLength = 4
      break
    case 110:
      if (name.startsWith('node')) prefixLength = 4
      break
    case 114:
      if (name.startsWith('ruby')) prefixLength = 4
      break
    case 108:
      if (name.startsWith('lua')) prefixLength = 3
      break
  }
  if (prefixLength === 0 || name.length === prefixLength) return name
  for (let index = prefixLength; index < name.length; index++) {
    const code = name.charCodeAt(index)
    if (!((code >= 48 && code <= 57) || code === 46)) return name
  }
  return name.slice(0, prefixLength)
}

/** The bare name a word stands for: no folder, extension, version or registry prefix. */
function programName(word: string): string {
  let start = 0
  for (let index = word.length - 1; index >= 0; index--) {
    const code = word.charCodeAt(index)
    if (code === 47 || code === 92) {
      start = index + 1
      break
    }
  }
  const base = start > 0 ? word.slice(start) : word
  let plain = base.length > 0
  if (plain) {
    for (let index = 0; index < base.length; index++) {
      const code = base.charCodeAt(index)
      if (
        (code >= 97 && code <= 122) ||
        (code >= 48 && code <= 57) ||
        code === 95 ||
        code === 45 ||
        code === 43
      )
        continue
      plain = false
      break
    }
  }
  if (plain) return stripInterpreterVersion(base)

  let name = lowerProgramText(base)
  const dot = name.lastIndexOf('.')
  if (dot >= 0 && hasProgramExtension(name, dot)) name = name.slice(0, dot)
  // `npm:lazygit`, `jsr:@x/y`, `nixpkgs#btop`, `github:owner/repo#btop`
  const hash = name.lastIndexOf('#')
  if (hash >= 0) name = name.slice(hash + 1)
  if (name.startsWith('npm:') || name.startsWith('jsr:')) name = name.slice(4)
  else if (name.startsWith('pypi:')) name = name.slice(5)
  // `lazygit@0.44`, `posting==2.0`
  const at = name.lastIndexOf('@')
  if (at > 0 && !isLineTerminator(name.charCodeAt(at - 1))) name = name.slice(0, at)
  let searchFrom = 0
  for (let index = name.length - 1; index >= 0; index--) {
    if (isLineTerminator(name.charCodeAt(index))) {
      searchFrom = index + 1
      break
    }
  }
  for (let index = searchFrom; index < name.length - 1; index++) {
    const code = name.charCodeAt(index)
    if (
      (code === 61 || code === 60 || code === 62 || code === 126 || code === 33) &&
      name.charCodeAt(index + 1) === 61
    ) {
      name = name.slice(0, index)
      break
    }
  }
  // `python3.12`, `node22` stay the interpreter.
  return stripInterpreterVersion(name)
}

/** A package spec (`@charmland/crush@latest`, `org.gnome.App`) to the app it installs. */
function packageProgram(word: string): CliAgent | undefined {
  const lowered = lowerProgramText(word)
  const at = lowered.lastIndexOf('@')
  const bare =
    at > 0 && lowered.indexOf('/', at + 1) < 0 && !isLineTerminator(lowered.charCodeAt(at - 1))
      ? lowered.slice(0, at)
      : lowered
  const scoped = bare.startsWith('@') ? bare.slice(bare.indexOf('/') + 1) : undefined
  if (bare) {
    if (Object.hasOwn(PACKAGES, bare)) return PACKAGES[bare]
    if (Object.hasOwn(PROGRAMS, bare)) return PROGRAMS[bare]
  }
  if (scoped) {
    if (Object.hasOwn(PACKAGES, scoped)) return PACKAGES[scoped]
    if (Object.hasOwn(PROGRAMS, scoped)) return PROGRAMS[scoped]
  }
  return undefined
}

/** The app a bare program name stands for, if the catalog knows it. */
export function programByName(name: string | undefined): CliAgent | undefined {
  if (!name) return undefined
  const bare = programName(name)
  return Object.hasOwn(PROGRAMS, bare) ? PROGRAMS[bare] : packageProgram(bare)
}

/** `VAR=value` words the shell accepts before a command. */
function isEnvAssignment(word: string): boolean {
  const first = word.charCodeAt(0)
  if (!((first >= 65 && first <= 90) || (first >= 97 && first <= 122) || first === 95)) return false
  for (let index = 1; index < word.length; index++) {
    const code = word.charCodeAt(index)
    if (code === 61) return true
    if (
      !(
        (code >= 65 && code <= 90) ||
        (code >= 97 && code <= 122) ||
        (code >= 48 && code <= 57) ||
        code === 95
      )
    )
      return false
  }
  return false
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
  return resolveCommandLine(line).program ?? undefined
}

interface CommandLineResolution {
  readonly agent: CliAgent | null
  readonly program: CliAgent | null
}

/** Bounded so a stream of distinct commands cannot grow memory without limit. */
const COMMAND_LINE_CACHE_LIMIT = 512
const commandLineCache = new Map<string, CommandLineResolution>()

/** A command line's agent and catalog program, parsed once across pane updates. */
function resolveCommandLine(line: string): CommandLineResolution {
  const cached = commandLineCache.get(line)
  if (cached !== undefined) return cached
  const agent = detectCliAgent(line) ?? null
  const program = agent ?? detectCommandProgram(line) ?? null
  const resolution: CommandLineResolution = { agent, program }
  if (commandLineCache.size >= COMMAND_LINE_CACHE_LIMIT) commandLineCache.clear()
  commandLineCache.set(line, resolution)
  return resolution
}

/** The catalog program of a command line once no CLI agent names it. */
function detectCommandProgram(line: string): CliAgent | undefined {
  const words = commandWords(line.trim())
  // A runner whose program the catalog does not know (`deno run main.ts`) shows as itself.
  let runner: CliAgent | undefined
  let index = 0
  while (index < words.length) {
    const word = words[index]!
    if (word === '' || word.charCodeAt(0) === 45 || isEnvAssignment(word)) {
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
    const subcommands = Object.hasOwn(SUBCOMMAND_PROGRAMS, name)
      ? SUBCOMMAND_PROGRAMS[name]
      : undefined
    const runs = Object.hasOwn(RUNNER_SUBCOMMANDS, name) ? RUNNER_SUBCOMMANDS[name] : undefined
    const nextWord = words[index + 1]
    const subcommand =
      (subcommands || runs) && nextWord !== undefined ? nextWord.toLowerCase() : undefined
    if (subcommands && subcommand && Object.hasOwn(subcommands, subcommand)) {
      const named = subcommands[subcommand]
      if (named) return named
    }
    if (runs && subcommand && runs.includes(subcommand)) {
      const next = afterRunner(words, index + 2, name, subcommand)
      if (next === undefined) return programByName(name)
      runner ??= programByName(name)
      index = next
      continue
    }
    const known = Object.hasOwn(PROGRAMS, name) ? PROGRAMS[name] : packageProgram(name)
    return known ?? (name === word ? undefined : packageProgram(word)) ?? runner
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
    if (word.charCodeAt(0) === 45) {
      index += values?.has(word) ? 2 : 1
      continue
    }
    if (isEnvAssignment(word)) {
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
    if (word.charCodeAt(0) === 45) {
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
  // A Sandbox pane's host process: the guest's own shell wrapper reports what runs inside it.
  'sbx',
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
  const command = input.command
  const resolution = command ? resolveCommandLine(command) : undefined
  const fromCommand = resolution?.program ?? undefined
  const foreground = input.foreground ? programName(input.foreground) : undefined
  if (!foreground) return fromCommand
  // A host with no command line of its own (a Sandbox pane at its guest prompt) shows as itself.
  if (HOSTS.has(foreground)) return fromCommand ?? (command ? undefined : programByName(foreground))
  // An agent the command line named stays named for its toolbar's sake.
  if (resolution?.agent) return resolution.agent
  // An agent in the foreground the command line did not name (an alias, a launcher's own process).
  const fromForeground = programByName(foreground) ?? cliAgentOfProcess(foreground)
  return fromForeground ?? fromCommand
}
