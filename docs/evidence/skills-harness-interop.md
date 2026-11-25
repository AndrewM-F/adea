# Skills harness interop (#277)

Real runs of the Pi, Codex and Claude Code command line tools against skill folders written by
ADEA's own install and removal code. Recorded on 2026-11-25 on Linux (Ubuntu 24.04, x86_64, Bun
1.4.4). This is the container half of #277; the installed macOS app run is separate and still
pending.

## What was run

The live suite `projects/adea/apps/desktop/tests/live/skills-harness-interop.live.test.ts` in
adea-ai/misc/test-suite. For each case it:

1. makes a disposable home, project (with a `.git` folder) and ADEA data folder;
2. installs a harmless fixture skill through `createSkillLifecycle` plan and apply, the same code
   the Plugins › Skills dialog calls, from a local source previewed by the pinned `skills` 1.9.0;
3. starts the harness non-interactively in a clean environment (only `PATH`, `HOME` and the
   variables named below), with its model set to a local stub on 127.0.0.1;
4. reads what the harness sent to the stub. A skill the harness lists to its model is one it
   loaded. For the invocation check the stub asks the harness to open the skill (Claude Code's
   `Skill` tool, Pi's `read` tool, Codex's `exec_command` running `cat` on the advertised path),
   and the case passes only when the skill's token comes back in the tool result;
5. removes the skill through ADEA and starts the harness again to check it is gone.

No account, API key or network is used and nothing leaves the machine. The stub decides when to
open a skill, so this shows the harness loads and can open what ADEA wrote; it does not show
when a real model would choose to use it.

| Harness     | Package                                 | Version reported        |
| ----------- | --------------------------------------- | ----------------------- |
| Pi          | `@earendil-works/pi-coding-agent` 1.6.1 | `1.6.1`                 |
| Codex       | `@openai/codex` 0.172.0                 | `codex-cli 0.172.0`     |
| Claude Code | `@anthropic-ai/claude-code` 2.1.332     | `2.1.332 (Claude Code)` |

Command, from a test-suite checkout with adea beside it (or with the file copied into adea at
`apps/desktop/tests/live/`):

```bash
ADEA_SKILLS_HARNESS_LIVE=1 ADEA_HARNESS_BIN_DIR=<folder with pi, codex, claude> \
  ADEA_SKILLS_HARNESS_LOG_DIR=<log folder> \
  bun test apps/desktop/tests/live/skills-harness-interop.live.test.ts
```

Result: 7 pass, 0 fail, 117 assertions, 32 harness runs, all exiting 0. A harness whose CLI is
missing skips its cases and prints an evidence gap line.

## Results

| Check                                                 | Pi                       | Codex        | Claude Code         |
| ----------------------------------------------------- | ------------------------ | ------------ | ------------------- |
| Global install listed and opened; gone after removal  | Pass                     | Pass         | Pass                |
| Project install listed and opened; gone after removal | Pass (trusted project)   | Pass         | Pass                |
| Project install, no trust recorded in the harness     | Not loaded (see below)   | Loaded       | Loaded              |
| Codex-only project install (`.agents/skills`)         | Loaded (`alsoVisibleTo`) | Loaded       | Not loaded          |
| Global install for all three (one copy plus a link)   | Loaded                   | Loaded       | Loaded via link     |
| Claude Code-only global install                       | Not loaded               | Not loaded   | Loaded              |
| Removal of the shared install                         | Gone                     | Gone         | Gone, link removed  |
| Config folder override                                | `PI_CODING_AGENT_DIR`    | `CODEX_HOME` | `CLAUDE_CONFIG_DIR` |

In every row ADEA's plan named the same harnesses the runs showed: `alsoVisibleTo` was `['pi']`
for the Codex-only project install and empty otherwise, and `reloadRequired` named the installed
harness.

Folders each harness read in these runs, which match `skills/paths.ts`:

- Pi: `$PI_CODING_AGENT_DIR/skills` (default `~/.pi/agent/skills`), `~/.agents/skills`, and in a
  trusted project `.pi/skills` and `.agents/skills`.
- Codex: `$CODEX_HOME/skills` (default `~/.codex/skills`), `~/.agents/skills`, project
  `.agents/skills`. It also lists its own bundled skills from `$CODEX_HOME/skills/.system`, which it
  writes on start; ADEA's inventory shows those as external Codex skills.
- Claude Code: `$CLAUDE_CONFIG_DIR/skills` (default `~/.claude/skills`) and project
  `.claude/skills`. It read no `.agents` folder.

## Fixes made from these runs

- Pi honours `PI_CODING_AGENT_DIR` (and expands a leading `~` in it). ADEA ignored it, so a global
  Pi install went to `~/.pi/agent/skills`, which Pi then did not read. The path table and install
  targets now follow it, as they already did for `CODEX_HOME` and `CLAUDE_CONFIG_DIR`.
- Pi loads project skills (`.pi/skills` and project `.agents/skills`) only for a trusted project:
  with `--no-approve` the fixture was not listed, with `--approve` it was. A project plan that Pi
  reads, selected or through the shared `.agents` folder, now says "Pi reads project skills only
  after you trust this project in Pi (/trust)."

## Same name, different bytes

One copy of `adea-interop-dup` with different content was placed in each folder above. ADEA's
inventory listed every copy, each marked `conflicting` and naming the others in its scope. The
harnesses each picked differently:

| Harness     | Copies it listed to the model                                          |
| ----------- | ---------------------------------------------------------------------- |
| Pi          | Only the trusted project's `.pi/skills` copy                           |
| Codex       | All three it reads: `~/.agents`, project `.agents`, `$CODEX_HOME`      |
| Claude Code | Only the global `~/.claude/skills` copy (global wins over the project) |

The suite asserts this behaviour, so a harness release that changes it fails the run and this
section needs a new one. ADEA does not choose a winner; it keeps every copy visible and the plan
warns when another copy with the same name is visible.

## An already-open session

Every check above starts a new process. A separate live case keeps the harness alive, installs the
fixture through ADEA between two turns, and compares the open process with a fresh one. The
prompts are plain greetings, so a skill name in a model request means the harness listed it.

| Harness             | Open process after the install | Fresh process after the install |
| ------------------- | ------------------------------ | ------------------------------- |
| Pi 1.6.1            | Does not list the skill        | Lists it                        |
| Claude Code 2.1.332 | Does not list the skill        | Lists it                        |

Run on the same Linux host at adea `71fc1f2e4` (2026-11-25): 9 pass, 0 fail, 125 assertions. This
is what `reloadRequired` says: a harness that is already running needs a restart, and a new
process sees the install. Codex is not covered by this case: `codex exec` is one-shot and its
app-server protocol is not driven here.

## Not covered here

- The installed, signed macOS app and its packaged `skills` runtime. That run is pending on the
  live certification of the installed app and is not claimed here.
- Codex in an already-open process. `codex exec` is one-shot; its app-server protocol is not
  driven. Pi and Claude Code are covered by the open-session case above.
- A real model choosing to use a skill. The stub asks for it.
- Harness versions other than the three above. The suite prints the versions it ran against.
- The connector compatibility packet, split out to #293 (SSE-only negative fixture, a real
  Streamable HTTP tool call, a stdio baseline, trust and name collisions). It is outside the
  skills manager.
