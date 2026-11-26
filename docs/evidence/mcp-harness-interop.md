# MCP connector harness interop (#293)

Real runs of the Pi, Codex and Claude Code command line tools against local MCP servers, and of
ADEA's own Claude and Pi launch code. Recorded on 2026-11-25 on Linux (Ubuntu 24.04, x86_64, Bun
1.4.4). This is the container half of #293; the installed macOS app run is separate and still
pending. It is a separate packet from the skills runs in
[skills-harness-interop.md](skills-harness-interop.md): a skill that loads says nothing about a
connector.

## What ADEA writes

ADEA writes no MCP connector config file for any harness. Nothing in `apps/desktop` creates a
`mcp.json`, `.mcp.json`, `config.toml` table or `--mcp-config` file, and the Plugins catalog only
labels a release with an `mcp` surface. What ADEA controls is how it starts a harness:

| Harness     | How ADEA starts it                                                 | MCP servers that load                                       |
| ----------- | ------------------------------------------------------------------ | ----------------------------------------------------------- |
| Claude Code | Stream lane, `claude -p --input-format stream-json ...`            | None: `--setting-sources ""` and `--strict-mcp-config`      |
| Claude Code | Same, workspace opted in to native settings                        | The person's own; the project's only where Claude trusts it |
| Pi          | ACP lane through `pi-acp`, `session/new` with `mcpServers: []`     | Pi's own config (`~/.pi/agent/mcp.json`, trusted project)   |
| Codex       | Terminal only, `codex [-m <model>] [-c model_reasoning_effort=..]` | Codex's own config                                          |

The `mcpServers: []` that ADEA sends over ACP does not reach Pi: `pi-acp` 0.0.35 keeps it and
starts `pi --mode rpc`, which reads Pi's own files. So the native settings switch only changes what
Claude Code loads.

## What was run

The live suite `projects/adea/apps/desktop/tests/live/mcp-harness-interop.live.test.ts` in
adea-ai/misc/test-suite. For each case it:

1. makes a disposable home and project (with a `.git` folder);
2. starts the MCP fixtures: a dependency-free stdio server, and one HTTP listener on 127.0.0.1 that
   serves Streamable HTTP at `/<id>/mcp` (JSON replies, an `mcp-session-id`, DELETE to end it) and
   the legacy HTTP+SSE transport at `/<id>/sse` and `/<id>/messages`. Each fixture tool only returns
   the token `ADEA-MCP-OK.<server>.<tool>.<word>`;
3. writes the harness's own connector config, or runs ADEA's driver;
4. starts the harness non-interactively in a clean environment (only `PATH`, `HOME` and the
   variables named in the run log), with its model set to a local stub on 127.0.0.1;
5. checks each level on its own: what the server logged (start, `initialize`, `tools/list`,
   `tools/call`, cleanup), which tools the harness offered its model, and whether the token came
   back to the model in a tool result.

No account, API key or network is used and nothing leaves the machine. The stub calls the tool the
prompt names, so this shows the harness can list and run a tool; it does not show when a real model
would choose to.

| Component   | Package                                 | Version reported        |
| ----------- | --------------------------------------- | ----------------------- |
| Pi          | `@earendil-works/pi-coding-agent` 1.6.1 | `1.6.1`                 |
| Codex       | `@openai/codex` 0.172.0                 | `codex-cli 0.172.0`     |
| Claude Code | `@anthropic-ai/claude-code` 2.1.332     | `2.1.332 (Claude Code)` |
| ACP adapter | `pi-acp` 0.0.35                         | `0.0.35`                |

Each harness uses its native MCP client. None of them was run as an Agent Plugins 1.0 loader, and
no component adapter was involved except `pi-acp`, which passes nothing MCP-related.

Command, from a test-suite checkout with adea beside it (or with the file copied into adea at
`apps/desktop/tests/live/`):

```bash
ADEA_MCP_HARNESS_LIVE=1 ADEA_HARNESS_BIN_DIR=<folder with pi, codex, claude, pi-acp> \
  ADEA_MCP_HARNESS_LOG_DIR=<log folder> \
  bun test apps/desktop/tests/live/mcp-harness-interop.live.test.ts
```

Result: 24 pass, 0 fail, 178 assertions, 34 harness runs. Run logs (command, config files, env
names, exit code, offered tools, tokens, the server's own request log, stdout and stderr) are kept
at `adea/open-work-items/mcp-293-harness-runs/`. A missing CLI skips its cases and prints an
evidence gap line.

## Results: transports

| Check                                       | Pi                        | Codex                         | Claude Code                          |
| ------------------------------------------- | ------------------------- | ----------------------------- | ------------------------------------ |
| stdio: started, listed, called              | Pass                      | Pass                          | Pass                                 |
| stdio: process gone after exit              | Yes (closes stdin)        | Yes (SIGTERM)                 | Yes (killed, no shutdown note)       |
| Streamable HTTP: initialize, list, call     | Pass                      | Pass                          | Pass                                 |
| Streamable HTTP: session id sent back       | Yes                       | Yes                           | Yes                                  |
| Streamable HTTP: session ended with DELETE  | Yes                       | Yes                           | No                                   |
| Requests outside the configured endpoint    | None                      | None                          | None                                 |
| SSE-only server, typed `sse`                | Rejected, never contacted | `type` ignored with a warning | Supported (GET stream, POST message) |
| SSE-only server, given as a plain URL       | One POST, fails, skipped  | One POST, 404, skipped        | POST, then legacy GET at same URL    |
| Guessed `/sse` to `/mcp` substitution       | None                      | None                          | None                                 |
| Independent stdio server beside the SSE one | Still called              | Still called                  | Still called                         |
| Bearer token from an env var                | Only to its server        | Only to its server            | Only to its server                   |

Before `initialize`, Claude Code sends a `server/discover` request on both transports; the fixture
answers it with "method not found" and Claude carries on.

`pi mcp list` reports the SSE entry as `legacy SSE transport is not supported; use the streamable
HTTP URL`, exits 1, and still connects the stdio server. Pi suggests no URL of its own. Claude Code
falling back from an `http` entry to the legacy stream is a transport fallback at the same URL, the
backwards compatibility the MCP specification describes, not a different endpoint.

## Results: trust, overrides and names

| Check                                    | Pi                               | Codex                                     | Claude Code (`-p`)                                          |
| ---------------------------------------- | -------------------------------- | ----------------------------------------- | ----------------------------------------------------------- |
| Project config, no trust                 | Not started (`--no-approve`)     | Not started (no `trust_level`)            | Started and called                                          |
| Project config, trusted                  | Started and called (`--approve`) | Started and called                        | Started and called                                          |
| Same name in user and trusted project    | Project wins, user not contacted | Project wins, user not contacted          | Project wins, user not contacted                            |
| `bad name`, `bad.name`                   | Both rejected, listed as errors  | One `mcp__bad_name`; only `bad.name` runs | One `mcp__bad_name__echo_token`; both run                   |
| `my-tools` and `my_tools`                | Second rejected as a conflict    | Two hashed namespaces                     | Two names, `-` kept                                         |
| Tools `get-item`, `get_item`, `get.item` | Three hashed names               | Three hashed names                        | `get-item`, `get_item`; `get.item` collides with `get_item` |

Claude Code's own help says the workspace trust dialog is skipped in print mode, and the runs
show what that means for connectors: a project's `.mcp.json` server starts and its tool runs with
no trust record and no approval. Codex silently drops `bad name` (while `codex mcp list` shows it
as enabled), and Claude Code connects both under one tool name. None of the three changes a tool
name into another existing tool's name except Claude Code with `get.item`.

## Results: ADEA's launch code

| Path                                                       | Result                                                          |
| ---------------------------------------------------------- | --------------------------------------------------------------- |
| Claude lane, default                                       | No server started or offered, user or project                   |
| Claude lane, native settings, no Claude trust record       | User server started and called; project `.mcp.json` not started |
| Claude lane, native settings, Claude trust record          | Project server started and called                               |
| Pi lane through `pi-acp`, user `mcp.json`                  | Started and called, although ADEA sent `mcpServers: []`         |
| Pi lane through `pi-acp`, untrusted project `.pi/mcp.json` | Not started                                                     |

In each called case the token also came back through ADEA's own event mapping as a `tool_call`
update, so the transcript shows the result.

## Fix made from these runs

- The Claude lane with native settings dropped both isolation flags, so in print mode a project's
  `.mcp.json` servers ran in any folder ADEA opened, trusted or not, and the project's
  `.claude/settings.json` loaded with them (hooks were not exercised here). It now reads Claude's
  own trust record (`projects[<folder>].hasTrustDialogAccepted` in `~/.claude.json`, or
  `$CLAUDE_CONFIG_DIR/.claude.json`) for the folder, a folder above it, or the repository an ADEA
  worktree belongs to. With a record it loads everything as before. Without one
  it passes `--setting-sources user`, which loads the person's own settings and MCP servers and no
  project ones. ADEA never writes a trust record; home-folder trust does not count, as in Claude.

## Not covered here

- The installed, signed macOS app. That run is pending on the live certification of the installed
  app and is not claimed here.
- Codex through ADEA. ADEA has no structured lane for Codex; it runs in a terminal with Codex's own
  config, which the native runs above cover with `codex exec`.
- OAuth sign-in to a remote server, and any real third-party endpoint. Every server here is a local
  fixture; credentials were a bearer token from an environment variable.
- Pi's default `codemode` exposure. The fixtures use `direct` exposure so the tool is offered as is.
- A real model choosing to call a tool. The stub asks for it.
- Harness versions other than the ones above. The suite prints the versions it ran against.
