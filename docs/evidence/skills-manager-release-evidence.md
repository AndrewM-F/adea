# Skills manager release evidence

This is the acceptance packet for the skills manager (#273 to #279). It separates what has been
run, what only has a recorded MR result, and what is still an evidence gap. Nothing here claims
compatibility beyond what a row says. Skills and MCP connectors are separate: a passing skill test
says nothing about whether a connector's tools work.

- Upstream: `skills` 1.9.0 (MIT, vercel-labs/skills), pinned in `apps/desktop/package.json`,
  reached only through `apps/desktop/shell/src/dev-runtime/skills/upstream.ts`.
- ADEA revisions: !412 (inventory, search, preview; merged 2026-11-21), !435 (plan, apply, adopt and
  Plugins › Skills; merged 2026-11-21). This packet was written on `main` at `8f9dc2f8`.
  The independent review covered `main` at `ac73452e`; a delta review of its fixes covered `main`
  at `3b34493b`. What is left is tracked in #279.
- Companion tests (adea-ai/misc/test-suite, `projects/adea/...`): !139 (discovery, search, preview),
  !163 (install, update, removal, adopt, Plugins › Skills e2e).
- Related: [threat model](../security/skills-manager-threat-model.md),
  [upstream runtime record](skills-upstream-runtime.md), `NOTICE` for the MIT notice.

## Results by acceptance item (#279)

| Item                                                                                                           | Evidence                                                                                                                                                                                                                                                                                                                                                            | Status                               |
| -------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------ |
| MIT notice kept; per-skill license tracked separately                                                          | `NOTICE` carries the Vercel MIT text. Each skill's license is read from the skill and shown as MIT, Unknown or `<SPDX> (restrictive)`; it is not inherited from search metadata.                                                                                                                                                                                    | Done                                 |
| Threat model                                                                                                   | [skills-manager-threat-model.md](../security/skills-manager-threat-model.md)                                                                                                                                                                                                                                                                                        | Done                                 |
| Upstream telemetry off by default                                                                              | `upstream.ts` sets `telemetry: false` on every call; `scripts/skills-upstream-boundary.test.ts` keeps all other modules from importing the package and checks the pin against `bun.lock`                                                                                                                                                                            | Done                                 |
| No local private data attached automatically                                                                   | Errors pass `redactSecrets` (`errors.ts`). The app does not automatically attach local paths, skill contents or credentials; the text a person types is forwarded as `q` to the public search provider, and outbound search input is not redacted.                                                                                                                  | Done with stated scope               |
| Disposable HOME and project tests: fresh install, external detection, edit conflict, update, removal, rollback | `dev-runtime-skills-lifecycle.test.ts`, `dev-runtime-skills-inventory.test.ts`, `dev-runtime-skills-preview.test.ts` and the production-route `apps/web/e2e/plugins-skills.spec.ts` in !163; recorded result in !435: desktop suites 68 pass, 0 fail; e2e 4 pass, 12 of 12 with `--repeat-each=3`                                                                   | Done on a Linux container            |
| Offline, 429, cancellation                                                                                     | Mock-server search suite and pane unit tests (!139, !435). Not run against the live service in the browser                                                                                                                                                                                                                                                          | Covered with mocks only              |
| Restart across actual Pi, Codex and Claude Code                                                                | New Pi 1.6.1, Codex 0.172.0 and Claude Code 2.1.332 processes load what ADEA installs and drop what it removes, project and global, on Linux with a local model stub: [skills-harness-interop.md](skills-harness-interop.md). An open Pi session needs a new session; Claude Code and the Codex app-server pick changes up live. Not run on the installed macOS app | Linux CLI runs done; app run pending |
| Exact revisions, commands, outcomes retained                                                                   | This file and the MR descriptions                                                                                                                                                                                                                                                                                                                                   | Done for the rows above              |
| Independent review of the exact candidate                                                                      | [Review](https://gitlab.com/adea-ai/ade/adea/-/work_items/279#note_4327253841) of `ac73452e`: 2 high, 3 medium, 6 low. [Delta review](https://gitlab.com/adea-ai/ade/adea/-/work_items/279#note_4336432394) on `main` at `3b34493b`: all fixed (!528, !530, !552, !581, !589). A signed candidate must have no skills changes after `3b34493b`.                     | Reviewed at 3b34493b; candidate open |
| Packaging on the signed Electrobun macOS build                                                                 | Not run                                                                                                                                                                                                                                                                                                                                                             | Needs a Mac (#273, #279)             |
| Existing checks pass; no paid service, release or deployment                                                   | No paid service is used; search is anonymous; nothing was released                                                                                                                                                                                                                                                                                                  | Done                                 |

## Live endpoint evidence versus mocks

- Live: `ADEA_SKILLS_LIVE=1` runs one anonymous skills.sh search and one public Git preview
  (test-suite `projects/adea/apps/desktop/tests/live`). !435 records 2 passed. The endpoint is
  unversioned and its quota is not promised, which is why the provider is replaceable.
- Mocked: rate limiting, timeouts, oversized and malformed replies, offline.

## Interoperability (#277) as implemented

| Harness     | Global folder                                                                    | Project folder                 | Notes                                          |
| ----------- | -------------------------------------------------------------------------------- | ------------------------------ | ---------------------------------------------- |
| Pi          | `$PI_CODING_AGENT_DIR/skills` (default `~/.pi/agent/skills`), `~/.agents/skills` | `.pi/skills`, `.agents/skills` | project folders load only in a trusted project |
| Codex       | `$CODEX_HOME/skills` (default `~/.codex/skills`), `~/.agents/skills`             | `.agents/skills`               | shares `.agents/skills` with Pi                |
| Claude Code | `$CLAUDE_CONFIG_DIR/skills` (default `~/.claude/skills`)                         | `.claude/skills`               | ADEA links the shared copy into this folder    |

The table is ADEA's verified table in `skills/paths.ts` and `skills/targets.ts`, not an inference
from upstream's agent registry; every other agent is listed read-only as `other:<label>`. Install
never widens the harnesses a skill was installed for, and the plan names every harness that also
reads a shared folder (`alsoVisibleTo`) and the sessions to restart (`reloadRequired`). Duplicate
copies with different bytes stay apart in the inventory and name each other.

Real runs of Pi 1.6.1, Codex 0.172.0 and Claude Code 2.1.332 against folders ADEA wrote are in
[skills-harness-interop.md](skills-harness-interop.md): each shows the skill after install and not
after removal, project and global, with the config folder overrides, the shared `.agents` folder
and duplicate names.

Not yet evidenced, and therefore not claimed:

- The same on the installed macOS app. Path behaviour for harness versions other than the ones
  above is unverified, and the open-session behaviour is shown for Pi RPC, Claude Code
  stream-json and the Codex app-server, not their terminal UIs.
- The connector compatibility packet, now #293 (SSE-only negative fixture, a real Streamable HTTP
  tool call through the selected harness, a stdio baseline, trust and name-collision checks). It is
  outside the skills manager and needs real harness runtimes and an authorised endpoint.

## How to retain a real harness run

On a machine with the harness installed and signed in, using a disposable HOME and project:

1. Record `pi --version`, `codex --version`, `claude --version` and `bun --version`.
2. Install a harmless fixture skill through Plugins › Skills for the harness under test.
3. Start a new session and ask the harness to list its skills; keep the transcript.
4. Remove the skill, start another session, and keep the transcript showing it is gone.
5. Attach both transcripts and the versions to the issue.
