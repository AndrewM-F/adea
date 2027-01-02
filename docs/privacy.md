# Privacy and network traffic

What Adea sends, to whom, and when. This page is the contract: `bun run check:privacy` (part of
`bun run lint`, so ready merge request checks run it) fails when the code adds a host, an analytics or crash
SDK, a telemetry beacon or a credential read that this page does not list.

## What Adea never does

- No product telemetry, analytics, usage statistics or session replay, on or off. There is no
  setting for it because there is nothing to turn off.
- No crash or error reporting to Adea or anyone else. Errors stay in local logs.
- No install, hardware or advertising identifier is sent. A machine you connect to an Adea
  account is known to that account by the key pair it creates when you pair it, and only the
  relay you pair with sees the public half. So that the desktop app and `adea serve` on one
  computer list as one machine, pairing also sends a host id: a SHA-256 of the OS machine id
  (`/etc/machine-id`, the macOS IOPlatformUUID or the Windows MachineGuid) salted with the
  workspace id (`apps/desktop/shell/src/pi-device/host-id.ts`). The raw id never leaves the
  machine, and two workspaces get unrelated values.
- No third-party analytics, crash, tracing or tracking SDK is a dependency of any package in this
  repository.
- No prompt, file, transcript, model name or usage figure leaves the machine unless a feature you
  turned on sends it to the provider or machine you chose.
- No SSH password, key passphrase or one-time code you type for a machine is stored or logged. It
  goes over loopback to the one ssh that asked for it (`apps/desktop/shell/src/herdr-core/askpass.ts`)
  and nowhere else. Where ssh cannot share one login across a dial (Windows), it is kept in memory
  for at most a minute for that dial's next ssh, never on disk. The OS notification for a waiting
  question has fixed text: no machine, host or ssh wording reaches the OS.
- Usage limits reads another tool's sign-in only to ask that tool's own provider how much of your
  plan is left. Codex's sign-in file and Claude Code's credentials file (Linux and Windows) are read
  when Home opens, with no click, since reading them prompts nothing. When Grok Build is installed
  and signed in, Adea runs its `grok usage --json` then too and reads the answer, never the sign-in.
  Turn any of them off in Settings › Machines › Providers, under Usage limits, and that choice is kept. The macOS
  Keychain and OpenCode sign-ins are read only after you click Connect on that row, and that click
  is remembered. MiniMax,
  DeepSeek, OpenRouter, Moonshot and Kilo limits also wait for Connect. So do Antigravity's, for
  which Adea runs the installed `agy usage --json` and reads its answer, never Google's sign-in. Adea can
  show that a possible sign-in exists before Connect without reading the contents of its files or the value
  of a provider environment variable. After Connect, Adea reads only the matching provider's
  entry from a supported harness sign-in (Pi, OpenCode, or Kilo for Kilo), a matching environment
  variable, or a key you pasted into Adea. It sends the selected key to that provider only to
  request plan usage or a credit balance. Turning the row off stops new reads and requests.

No account is needed. Without one, the app talks only to the hosts below that a feature you use
needs.

The profile photo and username in Settings › Account belong to your Adea account: they are saved
on the Adea cloud with the account, shown on every machine it signs in on, and deleted with it.
Signed out or in a guest workspace there is no profile photo or username, and signing out forgets
the one shown.

What the app keeps in the browser's or the desktop window's storage is either a preference of the
device (theme, sizes, shortcuts, which panes are open), which stays, or state that names your
account's projects, sessions, tasks, machines or content (Dev layouts, drafts, recent folders, pins,
model choices, prompt templates, review notes, terminal history), which belongs to the signed-in
account. Signing out deletes that account state and the caches kept with it, and another account
signing in on the device deletes the previous account's before it can show. State on the device that
names no account goes to the first account that signs in. Sealed stores that hold only ciphertext and
writes still on their way to the account (relay sessions, queued relay commands, the synced library
index) stay through a sign-out for the same account and are deleted when another account signs in.
An uploaded Home background belongs to the account that added it: it stays on the device, through a
sign-out too, and is deleted when another account signs in.

## Cloud sync

Off by default. Settings › Sync has a switch each for Octy chats, coding agents and artifacts, and
nothing is copied until you turn one on and confirm. An encrypted copy is then stored on Adea's
servers, so your other devices can open it.

- **Who can open the copy.** Only the devices approved in the workspace. Adea cannot. If you lose every
  approved device and the recovery code, nobody can.
- **What Adea can see of it.** How large it is, when it changed and which device sent it. Names, paths
  and content are encrypted.
- **How often the app asks.** When there is something new to send, when you come back to the app, and
  otherwise every 1 to 15 minutes while a switch is on.
- **Turning it off.** Nothing more is sent, and your files are not touched. You choose whether the copy
  stays, encrypted, or is deleted.
- **Deleting the copy.** Settings › Sync › Storage deletes everything the workspace has synced, also
  while sync is off, and turns sync off on its other computers. A computer that manages the workspace
  can do this. Encrypted backups are gone within 30 days.
- **Limit.** 1 GB per workspace. When it is full, new items stay on your device.

## At startup

Requests wait for the feature that needs them or for an explicit opt-in:

- The Adea release check runs when you open the version dialog. The background check that lights
  the update dot on its own is off unless you opt in (see below).
- Harness versions are read from `registry.npmjs.org` (and Cursor's from its public installer at
  `cursor.com/install`) only while Settings › Machines › Harnesses is open.
- Usage limits reads nothing until Home or Settings › Machines › Providers opens, and then only the sign-ins
  described above.
- `models.dev` is read only after you turn on online prices in Usage.
- Pi Roam, the engine that runs Octy and your own agents, is downloaded from `dl.earendil.com` the
  first time it is needed, and again when an Adea update brings a new version of it.
- Before loading an installed app, Adea checks its own catalog and the app's source catalog for
  revocations. Automatic checks happen at most once per source per day. Requests carry the
  catalog URL and any token you set for that source.

An isolated profile (`ADEA_PROFILE`, or an `ADEA_DATA_DIR` other than the default install's, as
acceptance and certification runs use) never looks for or reads the machine's real Claude Code,
Codex, Grok Build, Pi, OpenCode or Kilo sign-ins, even after Connect. It also ignores provider
environment keys. Only a key pasted into that profile is used, and it never runs another tool's sign-in. The Adea (Dev) developer app keeps its
own data directory but is not an isolated profile: it reads them like the default install.

## Hosts Adea contacts

`fetch` means Adea makes the request itself. `link` means the address only opens in your browser
when you click it. `install` means an installer you started downloads from it. Reserved test names
(`.example`, `.invalid`, `.localhost`, `.test`) are never contacted and are not listed.

| Host                                        | Kind    | When and what is sent                                                                                                                                                                                                                                                                                                                                 |
| ------------------------------------------- | ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `octy.ink`                                  | fetch   | The Adea cloud: account features (sign-in, hosted workspaces, remote control relay, whose content is end-to-end encrypted), an animated Home background's file the first time you show it, and the files you attach for an agent connected from a provider, which are readable there until they are deleted (see "Agents connected from a provider"). |
| `guest.octy.ink`                            | fetch   | Cookieless guest conversation links, only when a link is opened. Exchanges share capabilities, encrypted snapshots and encrypted suggestions without the signed-in app session cookies.                                                                                                                                                               |
| `adea.dev`                                  | fetch   | Release feed: the update check when you open the version dialog (or when idle, if opted in) and add-on downloads. Sends the version.                                                                                                                                                                                                                  |
| `control-planecontrol-api.railway.internal` | fetch   | The hosted Control Plane on Railway's private network, reached by the Adea cloud over a Cloudflare Tunnel (Workers VPC). Never called by the desktop app.                                                                                                                                                                                             |
| `agent-sim.adea-ai.workers.dev`             | fetch   | The hosted Virtual view engine, when you open the Virtual view.                                                                                                                                                                                                                                                                                       |
| `api.resend.com`                            | fetch   | The Adea cloud sends sign-in and password-reset email through it.                                                                                                                                                                                                                                                                                     |
| `api.telegram.org`                          | fetch   | On macOS and Linux, uses the bot token to verify the bot and, while the connection is enabled, read updates and send correlated plain-text replies to the authorized private chat.                                                                                                                                                                    |
| `fcm.googleapis.com`                        | fetch   | Octy notifications you turn on: the Adea cloud asks Google to wake your browser (Chrome) or Android phone. Sends its address and, on Android, one fixed sentence and a random id.                                                                                                                                                                     |
| `updates.push.services.mozilla.com`         | fetch   | Octy notifications you turn on in Firefox. The Adea cloud sends your browser's address there and an empty message.                                                                                                                                                                                                                                    |
| `web.push.apple.com`                        | fetch   | Octy notifications you turn on in Safari. The Adea cloud sends your browser's address there and an empty message.                                                                                                                                                                                                                                     |
| `notify.windows.com`                        | fetch   | Octy notifications you turn on in Edge, at one of its subdomains. The Adea cloud sends your browser's address there and an empty message.                                                                                                                                                                                                             |
| `api.push.apple.com`                        | fetch   | Octy notifications you turn on in the iPhone app: the phone's address, one fixed sentence and a random id.                                                                                                                                                                                                                                            |
| `api.sandbox.push.apple.com`                | fetch   | The same, for development builds of the iPhone app.                                                                                                                                                                                                                                                                                                   |
| `oauth2.googleapis.com`                     | fetch   | The Adea cloud signs in as itself before it asks Google to wake an Android phone. Nothing about you is sent.                                                                                                                                                                                                                                          |
| `www.googleapis.com`                        | link    | The name of the permission that sign-in asks for; never requested.                                                                                                                                                                                                                                                                                    |
| `t.me`                                      | link    | Opens the selected Telegram bot with a one-time pairing code when you click Pair in Telegram.                                                                                                                                                                                                                                                         |
| `api.slack.com`                             | link    | Opens Slack's app creation page with the settings for your own bot filled in, when you click Create the Slack app.                                                                                                                                                                                                                                    |
| `slack.com`                                 | fetch   | On macOS and Linux, uses your Slack app's bot and app-level tokens to verify the bot, open Socket Mode, read the paired direct message and send correlated plain-text replies there.                                                                                                                                                                  |
| `wss-primary.slack.com`                     | fetch   | Slack Socket Mode: the outbound connection Slack hands out for the paired app's events, while the connection is enabled.                                                                                                                                                                                                                              |
| `discord.com`                               | fetch   | On macOS and Linux, uses your private Discord bot's token to verify it and read and reply in the paired direct message. Also linked to open the Developer Portal, the bot's profile and the page that adds it to your server.                                                                                                                         |
| `gateway.discord.gg`                        | fetch   | The Discord Gateway: the outbound connection that delivers the paired direct message's new messages, while the connection is enabled.                                                                                                                                                                                                                 |
| `gitlab.com`                                | fetch   | Plugins: the published marketplace catalog and its mirrored logos, when you open Plugins. Feedback opens a new issue page (link).                                                                                                                                                                                                                     |
| `github.com`                                | fetch   | Git operations and skill sources you add or install; the Goose installer (install); Pi, the first time a session runs it in a Docker sandbox; release pages (link).                                                                                                                                                                                   |
| `dl.earendil.com`                           | fetch   | Pi Roam, the engine that runs Octy and your own agents: downloaded on first use and when an Adea update brings a new version (`apps/desktop/shell/src/pi-device/roam-runtime-install.ts`). Each file is checked against a pinned SHA-256.                                                                                                             |
| `registry.npmjs.org`                        | fetch   | The newest version of each installed harness, by name only, while Settings › Machines › Harnesses is open; off with the switch below. The pinned ccusage, when you turn on the Usage app and after an Adea update that changes its version.                                                                                                           |
| `models.dev`                                | fetch   | Usage's online prices, only when you turn them on; at most once a day; nothing is sent. Off with the switch below.                                                                                                                                                                                                                                    |
| `skills.sh`                                 | fetch   | Skills search, only when you search; sends the search words.                                                                                                                                                                                                                                                                                          |
| `api.anthropic.com`                         | fetch   | Usage limits for Claude, when Home opens (after Connect for the macOS Keychain); sends your Claude Code sign-in to Anthropic only.                                                                                                                                                                                                                    |
| `chatgpt.com`                               | fetch   | Usage limits for Codex, when Home opens; sends your Codex sign-in to OpenAI only. Codex installer (install).                                                                                                                                                                                                                                          |
| `cursor.com`                                | fetch   | Cursor's newest build, read from its public installer while Settings › Machines › Harnesses is open; off with the switch below. Its installer (install) and homepage (link).                                                                                                                                                                          |
| `opencode.ai`                               | fetch   | Usage limits for OpenCode Go, after Connect; sends your OpenCode key to OpenCode only. Its installer (install) and homepage (link).                                                                                                                                                                                                                   |
| `api.minimax.io`                            | fetch   | After Connect, requests MiniMax Token Plan usage with your MiniMax key.                                                                                                                                                                                                                                                                               |
| `api.deepseek.com`                          | fetch   | After Connect, requests the DeepSeek credit balance with your DeepSeek key.                                                                                                                                                                                                                                                                           |
| `api.moonshot.ai`                           | fetch   | After Connect, requests the Moonshot credit balance with your Moonshot key.                                                                                                                                                                                                                                                                           |
| `api.kilo.ai`                               | fetch   | After Connect, requests the Kilo credit balance with your Kilo key.                                                                                                                                                                                                                                                                                   |
| `duckduckgo.com`                            | link    | The Dev view browser searches here when you type words instead of an address.                                                                                                                                                                                                                                                                         |
| `gitbutler.com`                             | link    | GitButler's homepage.                                                                                                                                                                                                                                                                                                                                 |
| `dl.flathub.org`                            | install | Linux: Flatpak downloads GitButler's verified Flathub app from it, after you click Install GitButler.                                                                                                                                                                                                                                                 |
| `pi.dev`                                    | install | The Pi harness installer and homepage.                                                                                                                                                                                                                                                                                                                |
| `antigravity.google`                        | install | The Antigravity harness installer and homepage.                                                                                                                                                                                                                                                                                                       |
| `raw.githubusercontent.com`                 | install | The Hermes harness installer.                                                                                                                                                                                                                                                                                                                         |
| `block.github.io`                           | link    | Goose's homepage.                                                                                                                                                                                                                                                                                                                                     |
| `cli.devin.ai`                              | install | The Devin CLI installer.                                                                                                                                                                                                                                                                                                                              |
| `devin.ai`                                  | link    | Devin's homepage.                                                                                                                                                                                                                                                                                                                                     |
| `cli.kiro.dev`                              | install | The Kiro CLI installer.                                                                                                                                                                                                                                                                                                                               |
| `kiro.dev`                                  | link    | Kiro's homepage.                                                                                                                                                                                                                                                                                                                                      |
| `kilo.ai`                                   | install | The Kilo installer and homepage.                                                                                                                                                                                                                                                                                                                      |
| `www.augmentcode.com`                       | link    | Augment's homepage.                                                                                                                                                                                                                                                                                                                                   |
| `claude.ai`                                 | install | The Claude Code installer and homepage.                                                                                                                                                                                                                                                                                                               |
| `claude.com`                                | link    | Claude Code's homepage.                                                                                                                                                                                                                                                                                                                               |
| `developers.openai.com`                     | link    | Codex's homepage.                                                                                                                                                                                                                                                                                                                                     |
| `platform.openai.com`                       | link    | Where to create an OpenAI key.                                                                                                                                                                                                                                                                                                                        |
| `console.anthropic.com`                     | link    | Where to create an Anthropic key.                                                                                                                                                                                                                                                                                                                     |
| `aistudio.google.com`                       | link    | Where to create a Gemini key.                                                                                                                                                                                                                                                                                                                         |
| `grok.com`                                  | link    | Where to get Grok Build, from its Usage limits row when it is not installed.                                                                                                                                                                                                                                                                          |
| `console.x.ai`                              | link    | Where to create an xAI key.                                                                                                                                                                                                                                                                                                                           |
| `console.groq.com`                          | link    | Where to create a Groq key.                                                                                                                                                                                                                                                                                                                           |
| `console.mistral.ai`                        | link    | Where to create a Mistral key.                                                                                                                                                                                                                                                                                                                        |
| `platform.deepseek.com`                     | link    | Where to create a DeepSeek key.                                                                                                                                                                                                                                                                                                                       |
| `openrouter.ai`                             | fetch   | After Connect, requests OpenRouter limits or credit balance; sends its key to OpenRouter only. Also links to key setup.                                                                                                                                                                                                                               |
| `doc.rust-lang.org`                         | link    | Sample links in the chat view's built-in previews.                                                                                                                                                                                                                                                                                                    |
| `www.w3.org`                                | link    | XML namespace names in SVG markup; never requested.                                                                                                                                                                                                                                                                                                   |
| `docs.jj-vcs.dev`                           | link    | The schema name jj writes at the top of its own settings file; never requested.                                                                                                                                                                                                                                                                       |
| `jj-vcs.github.io`                          | link    | The schema name jj writes at the top of its own settings file; never requested.                                                                                                                                                                                                                                                                       |
| `www.figma.com`                             | link    | Design tools: Figma's home page, listed with its MCP server; never requested.                                                                                                                                                                                                                                                                         |
| `mcp.figma.com`                             | fetch   | Design tools: Figma's MCP server. Your agent harness connects and signs in to it only while Figma is on for agents.                                                                                                                                                                                                                                   |
| `www.canva.com`                             | link    | Design tools: Canva's home page, listed with its MCP server; never requested.                                                                                                                                                                                                                                                                         |
| `mcp.canva.com`                             | fetch   | Design tools: Canva's MCP server. Your agent harness connects and signs in to it only while Canva is on for agents.                                                                                                                                                                                                                                   |

Model providers you connect (Anthropic, OpenAI, OpenRouter and others) and the harnesses you
install talk to their own services under their own terms. Adea does not add telemetry to them.

Adea listens on the network in one case only: `adea serve --listen`, which you start on a machine
with no account so the desktop app can pair with it directly. It binds that machine's Tailscale
address unless you name `lan` or `all`, accepts pairing only with a one-time code you print, and
carries only end-to-end sealed envelopes to the machine's own agent, plus the content key wraps
each paired session needs, which are sealed to that session. The desktop app then talks to
the address you paired with and to no other host. See `docs/specs/adea-cli.md`, "Direct pairing".

## Programs Adea starts on its own

Some programs Adea runs with no one asking would send their vendor's usage telemetry by default:
a harness's version and model probes, harness installs, updates and sign-ins, ccusage, GitButler's
`but`, Docker Sandboxes' `sbx`, and the GitHub and GitLab CLIs behind the source control views.
Each of these children gets the vendors' documented opt-outs (`apps/desktop/shell/src/telemetry-opt-out.ts`):

| Variable                                           | Read by                                         |
| -------------------------------------------------- | ----------------------------------------------- |
| `DO_NOT_TRACK=1`                                   | Bun, the GitHub CLI and many npm-installed CLIs |
| `GH_TELEMETRY=false`                               | The GitHub CLI (2.91 and later)                 |
| `GOOSE_TELEMETRY_OFF=1`                            | Goose                                           |
| `DISABLE_TELEMETRY=1`, `DISABLE_ERROR_REPORTING=1` | Claude Code                                     |
| `SBX_NO_TELEMETRY=1`                               | Docker Sandboxes (`sbx`)                        |

They are set on those children only, never on Adea's own environment, so a terminal or a harness
session you start keeps your own settings. Goose sessions are the exception: Adea starts Goose
with its telemetry off every time, because Adea's model probe opens a Goose session by itself.

GitButler's `but` sends usage metrics to `eu.i.posthog.com` when they are on in GitButler (the
default), and reads no variable to turn them off. Once GitButler is installed, Settings › Source
control asks once: Turn off runs `but config metrics disable`, which changes GitButler's own
setting and so also applies to the GitButler app. Keep leaves it as it is.

## Other tools' files Adea reads

| What                                                                                                                                                             | Where in the code                                                                                                    | When                                                                       |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| Claude Code, Codex, Pi, OpenCode and Kilo sign-ins                                                                                                               | `apps/desktop/shell/src/usage-limits.ts`                                                                             | See Usage limits; never in an isolated profile                             |
| Claude Code, Codex and Gemini CLI sign-ins in the provider-account folders Adea created (whether signed in, and the provider's account ids; never sent anywhere) | `apps/desktop/shell/src/provider-profiles.ts`                                                                        | Settings › Machines › Providers › Accounts, and launching under an account |
| Browser cookies (Chrome, Firefox, Safari profiles)                                                                                                               | `apps/desktop/shell/src/dev-runtime/browser/cookie-sources.ts`                                                       | Only when you import cookies into the Dev view browser                     |
| Adea's own sign-in in the system keychain                                                                                                                        | `apps/desktop/shell/src/desktop-auth-store.ts`                                                                       | When you sign in to an Adea account                                        |
| Adea's own credential vault in the system keychain                                                                                                               | `apps/desktop/shell/src/dev-runtime/vault.ts`                                                                        | When a connection you saved is used                                        |
| Whether a harness is signed in (the file or Keychain item exists; never its contents)                                                                            | `apps/desktop/shell/src/dev-runtime/discovery/families.ts`, `apps/desktop/shell/src/dev-runtime/discovery/source.ts` | When Adea lists installed harnesses                                        |
| Other tools' sign-in folders, by name only, to close them to installed apps' background processes; an app you grant `config:<tool>` reads that one tool's folder | `apps/desktop/shell/src/app-packages/sidecar-sandbox.ts`                                                             | Adea itself never reads them                                               |

## Names the Adea cloud cannot read

In a signed-in workspace, your devices encrypt chat titles, task titles, objectives and checks, and
artifact file names before they send them, with the same workspace key as your messages. This starts
once every computer in the workspace runs a version that can read them. After
that, the desktop app also encrypts the names written before, each by someone who may change it. A name
that nobody still in the workspace may change stays readable to Adea, and so do names in a workspace
with no approved computer. Database backups keep the old names until they expire.

Adea can still read project, workspace and agent names, an agent's role and model, the links on a
task, file types and sizes, states, times and who did what. It can also read the titles of jobs an
agent starts by itself on a computer that does not encrypt them yet. See `docs/specs/sealed-names.md`.

## What the Adea cloud keeps about a request

The Adea cloud at `octy.ink` and the Agent Sim frame host run as Cloudflare Workers. Cloudflare
would by default keep an invocation log for every request, with the visitor's country, request
headers and full URL, and a trace of each subrequest. Both are off in the deploy configs
(`apps/web/wrangler.jsonc`, `apps/web/cloudflare.config.ts`,
`scripts/build/write-sim-host-wrangler-config.ts`):

- No invocation logs and no traces.
- Query strings are redacted from what is kept.
- Nothing is exported: no Logpush, tail consumer or log destination.

What remains are the Worker's own console diagnostics, such as an error code, a status and a
request id, which Cloudflare keeps for its standard retention so an operator can see why a request
failed. What the hosting providers log at the network edge is described in the
[Privacy Policy](https://adea.dev/privacy-policy/).

## Notifications on your phone or browser

Octy's notifications are off until you turn them on, on each device. A notification never carries
your work: a browser is woken with an empty message, and a phone gets one fixed sentence, such as "A
task needs your approval.", and a random id. No title, name, message, path or machine reaches
Apple, Google, Microsoft or Mozilla. Opening one asks Adea where it leads, which checks your account
and access again. The Adea cloud keeps (`packages/db/src/schema/push.ts`):

- For each device: the address its push service gave it, which kinds you chose, and quiet hours with
  their time zone. Turning notifications off, signing out or deleting the account removes it, and
  so does a push service that says the address is gone.
- For each notification: its kind, the ids it leads to, and when. It opens for a day and is
  deleted a week later, so the same event seen late sends nothing.

The app's home screen widget, and "Work in progress" when you turn it on, show two counts: how many
tasks work and how many need you. The phone asks Adea for them with your sign-in and keeps only the
two numbers and their time, until you sign out. While "Work in progress" is on, Apple or Google may
also pass on an empty push that has the phone ask again.

The Android app's lock (Settings › Security and privacy) is a setting on that phone. The phone checks
your face, fingerprint or PIN itself, and the app gets only a yes or no. Nothing about it reaches Adea.

While you are signed in, the desktop app tells the Adea cloud that work on that computer needs you
or ended: only the kind and a hash that stops a second notification, no name, path or text
(`apps/desktop/shell/src/notifications/phone-activity-destination.ts`). It does so whatever that
computer's own notification switches and quiet hours say: each phone or browser follows its own.

## What Octy keeps for when you are offline

So that Octy opens without a network, a phone or browser keeps the lists and conversations you last
read, for up to 30 days, plus unfinished drafts and messages that have not been sent
(`apps/web/src/lib/offline/`). They are encrypted with a key the browser will not export, so a copy
of the stored files is not readable; a person who can use your unlocked browser profile can still
open Octy there. Approvals, sign-ins, keys and which machines are online are never kept. A session
that ended removes what you read and holds drafts and unsent messages for the same account. Signing
out deletes all of it, and another account signing in deletes it before it can show.

## Agents connected from a provider

When you connect an agent that lives with a provider (a Grok Bot or an OpenAI dot), the provider
can only reach Adea over the internet, so its replies pass through the Adea cloud. The cloud keeps
only what the link needs (`packages/db/src/schema/external-agents.ts`):

- The link: which provider, the name you gave it, a SHA-256 hash of the connector token you paste
  into the provider (never the token), and a public key of your device.
- For each message you send: a hash of the one-time claim that goes with it, the chat's opaque
  reference, and whether it was sent and answered. Never the message text.
- A copy of each file you attach for the agent, while sharing attached files is on for that link. It
  is on by default. The provider downloads the copy from a link that Adea stops answering after 15
  minutes, and an hourly sweep deletes it. Until then Adea's servers hold it readable, not
  encrypted to your device. Turning sharing off deletes the copies at once. A file over 25 MB, one
  past 50 MB in a message, a coworker's file and every file in a group chat go by name only, as do all
  files while sharing is off (`apps/web/src/server/external-agent-files.ts`).
- Each reply, sealed with HPKE (RFC 9180) to your device's key the moment it arrives, until your
  device takes it; then it is deleted. The cloud never stores a reply readable, though it does
  handle the text in memory while it seals it.
- For an OpenAI dot: the dot's subscription to Adea messages, whose callback address and signing
  key ChatGPT gives the cloud. The cloud checks the callback once with a challenge, then keeps
  them only sealed to your device's key, with a hash of the callback and when the subscription
  ends.
- If the provider signs in to Adea with OAuth (a dot's plugin does), the client it registered (its
  name and return addresses) and SHA-256 hashes of the codes and tokens it was given. Never the
  tokens. You approve that sign-in by pasting the connection key; disconnecting, or getting a new
  key, deletes them.

Your computer sends each message straight to the provider, with the last messages of that chat so
the agent has the conversation: for a Grok Bot, to the routine webhook you pasted; for an OpenAI
dot, to its ChatGPT callback, signed with the key it opens from the sealed subscription. The text you
send never passes through the Adea cloud. The webhook key, the connection key and your device's
private key stay in your computer's keychain
(`apps/desktop/shell/src/local-agent/external-agents.ts`). The provider sees every message you send
it and every reply it writes, as with any service you choose. These chats are not end-to-end
encrypted between you and the agent. Disconnecting an agent stops its token at once; later replies
are refused. Nothing here is sent unless you connect an agent.

## The idle update check

Without an opt-in, Adea checks its release feed only when you open the version dialog. To let it
check in the background (so the update dot lights on its own), set either:

- `ADEA_UPDATE_CHECK_WHEN_IDLE=1` in Adea's environment, or
- `{ "updateCheckWhenIdle": true }` in the managed policy file below.

The switch below overrides both.

## Turning off non-essential traffic

For managed machines, one switch stops every request Adea makes on its own that no feature you are
using needs right now: the idle Adea update check (the version dialog still checks when you open it), the
harness version reads from `registry.npmjs.org` and `cursor.com/install`, and the `models.dev` price
catalog. Installed apps' MCP servers also no longer start shortly after Adea does; the first harness
launch that needs them starts them. The switch is on when any of these holds:

- `DO_NOT_TRACK=1` in Adea's environment,
- `ADEA_DISABLE_NONESSENTIAL_TRAFFIC=1` in Adea's environment,
- the managed policy file contains `{ "nonessentialTraffic": false }`:
  - macOS: `/Library/Application Support/Adea/policy.json`
  - Linux: `/etc/adea/policy.json`
  - Windows: `%ProgramData%\Adea\policy.json`

A Dock or Finder launch does not see shell variables, so MDM tools should install the policy file.
The code is `apps/desktop/shell/src/network-policy.ts`.

## The guard

`scripts/checks/check-privacy.ts` runs in `bun run lint`. It fails when:

- any `package.json` here depends on an analytics, crash-reporting, session-replay or tracing
  exporter SDK,
- shipped source (`apps/web/src`, `apps/web/start`, `apps/desktop/shell/src`, `packages/*/src`)
  calls `navigator.sendBeacon`, posts to an `/api/telemetry` route, loads logos from a favicon or
  icon service, or loads a Cloudflare analytics beacon,
- shipped source names a host the table above does not list,
- a file not listed under "Other tools' files Adea reads" reads another tool's sign-in,
- a Worker deploy config turns invocation logs or traces back on, stops redacting query strings,
  or adds Logpush, a tail consumer or a log destination,
- a desktop file starts a child process without the telemetry opt-out and is not listed, with its
  reason, in `CHILD_PROCESS_EXEMPT` (operating-system tools, Adea's own programs, and what you
  start yourself).

Adding a host or a read is fine when it is needed: add it to this page in the same change, so the
reviewer sees it.
