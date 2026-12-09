<p align="center">
  <a href="https://adea.dev"><img src="apps/desktop/shell/icon.iconset/icon_128x128@2x.png" width="96" height="96" alt="Adea" /></a>
</p>

<h1 align="center">Adea</h1>

<p align="center"><strong>Every coding agent. One clever octopus.</strong></p>

<p align="center">
  The free, open-source agentic development environment. Run Claude Code, Codex, Pi, OpenCode and
  more side by side, and let Octy plan and hand out the work.
</p>

<p align="center">
  <a href="https://adea.dev/download/"><strong>Download for macOS</strong></a> ·
  <a href="https://adea.dev/docs/">Docs</a> ·
  <a href="https://adea.dev">Website</a> ·
  <a href="https://gitlab.com/adea-ai/ade/adea/-/work_items">Issues</a>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/license-Apache%202.0-7c3aed" alt="License: Apache 2.0" />
  <img src="https://img.shields.io/badge/macOS-Apple%20silicon-7c3aed" alt="Platform: macOS on Apple silicon" />
  <img src="https://img.shields.io/badge/account-not%20required-7c3aed" alt="No account required" />
</p>

<p align="center">
  <img src="https://gitlab.com/adea-ai/misc/site/-/raw/main/public/assets/views/dev-dark.webp" width="100%" alt="The Dev view: a worktree file tree beside four terminal panes, with Claude Code, Codex, Pi and OpenCode each running a different job at once." />
</p>

## Why Adea

- **Your agents, your subscriptions.** Adea launches the agents you already use and signs in with
  your own accounts. Nothing is resold.
- **All of them at once.** Claude Code, Codex, Pi, OpenCode, Cursor, Gemini CLI and more run side
  by side in one window, each in its own worktree.
- **A lead agent that stays on the job.** Octy remembers each workspace, splits big tasks, hands
  them to the right agent and keeps going when you close the app.
- **Local first.** No account needed. Prompts, code and transcripts stay on your machine, and
  provider keys stay in your keychain.
- **Open source.** Apache 2.0. Read it, fork it, ship your own build.

## Features

<table>
<tr>
<td width="50%" valign="middle">

### Talk it through with Octy

Ask Octy to plan a change, then watch it brief your agents and report back. Use the agent's own
TUI or a chat view, with threads, mentions and approvals inline.

</td>
<td width="50%">
  <img src="https://gitlab.com/adea-ai/misc/site/-/raw/main/public/assets/views/chat-dark.webp" width="100%" alt="A project conversation where Octy, Codex and you discuss a fix, with a reply thread open." />
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### Drive it yourself in the Dev view

Open a project and get a live terminal right away. Split panes, keep a tab per session, browse
files and preview your app in a built-in browser. Octy can see the work but never steps in unless
you hand it over.

</td>
<td width="50%">
  <img src="https://gitlab.com/adea-ai/misc/site/-/raw/main/public/assets/views/dev-dark.webp" width="100%" alt="The Dev view with several agent sessions in split terminal panes." />
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### See what every agent is doing

A Kanban board shows what is planned, queued, running and ready for review, and which agent owns
each task.

</td>
<td width="50%">
  <img src="https://gitlab.com/adea-ai/misc/site/-/raw/main/public/assets/views/tasks-dark.webp" width="100%" alt="The Kanban board: tasks planned, queued, in progress and in review, each with the agent working on it." />
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### Review and merge in place

Read the diff, leave a comment on a line, check CI and merge the pull request without leaving
the project.

</td>
<td width="50%">
  <img src="https://gitlab.com/adea-ai/misc/site/-/raw/main/public/assets/views/source-dark.webp" width="100%" alt="Source control: a pull request opened by an agent, with commits, checks, a review comment on a diff and merge controls." />
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### Plug in the tools you use

Connect GitHub, Slack, Linear, Notion, Google Drive and more, and add skills your agents can
share.

</td>
<td width="50%">
  <img src="https://gitlab.com/adea-ai/misc/site/-/raw/main/public/assets/views/plugins-dark.webp" width="100%" alt="The Plugins catalog with GitHub and Slack installed." />
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### Keep your machine clean

See the memory, CPU, ports and disk each agent and dev server uses. Spot a leaking server and
stop it in one click.

</td>
<td width="50%">
  <img src="https://gitlab.com/adea-ai/misc/site/-/raw/main/public/assets/views/resources-dark.webp" width="100%" alt="Runtime resources: memory, CPU, ports and storage per worktree, with a leaking dev server flagged." />
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### Make it yours

Light and dark themes, your system theme (Omarchy included), accent colors, terminal themes,
window opacity and editable shortcuts.

</td>
<td width="50%">
  <img src="https://gitlab.com/adea-ai/misc/site/-/raw/main/public/assets/views/appearance-dark.webp" width="100%" alt="Appearance settings: theme cards, terminal theme, accent colors and window opacity." />
</td>
</tr>
</table>

## Install

[Download Adea](https://adea.dev/download/) for macOS on Apple silicon. Windows and Linux builds
are on the way.

Or install from a terminal:

```sh
curl -fsSL https://adea.dev/install.sh | sh
```

Then install at least one agent (Claude Code, Codex, Pi or OpenCode) and open a project. The
[getting started guide](https://adea.dev/docs/start/install/) walks through it.

## Works with

Adea finds these agents on your machine and launches them for you:

Claude Code · Codex · Pi · OpenCode · Cursor · Gemini CLI · Copilot CLI · Qwen Code · Kiro ·
Goose · Kilo · Auggie · Devin · Hermes

Any other agent that speaks the Agent Client Protocol (ACP) connects too, and any CLI runs in a
plain terminal pane.

## Build from source

You need [Bun](https://bun.sh) and [mise](https://mise.jdx.dev).

```sh
git clone https://gitlab.com/adea-ai/ade/adea.git
cd adea
bun install
portless   # serves the app at https://adea.localhost
```

[AGENTS.md](AGENTS.md) has the full command list and code map.

## Contributing

Merge requests go to [GitLab](https://gitlab.com/adea-ai/ade/adea/-/merge_requests). GitHub is a
read-only mirror. Read [CONTRIBUTING.md](CONTRIBUTING.md) first, and report security issues as
described in [SECURITY.md](.github/SECURITY.md).

## License

[Apache 2.0](LICENSE). Third-party notices are in [NOTICE](NOTICE).
