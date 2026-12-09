# Dev view execution qualification (adea#336)

This is the release-gate record for milestone 4 (execution modes, machines, sandboxes and
onboarding: adea#325 to adea#338). It is a work map, not a pass report. A platform cell passes
only when it names a device run; until then it says `pending device run`. Combinations the product
does not offer say `unsupported:` (or `n/a:`) with the reason, and are never counted as passing.
`scripts/dev-runtime/dev-view-execution-qualification.test.ts` reads this file and fails when a row loses a
platform cell, a cell claims a result without a run id, or a test it names no longer exists.

- Spec and support matrix: [docs/specs/dev-runtime.md](../specs/dev-runtime.md) ("Execution
  modes", "Sandbox sessions", "Execution prerequisites", "Execution support matrix").
- The "Covered by" section lists the deterministic tests (fakes and fixtures, no device) that run
  in each package's own unit lane: `bun run test` in `apps/desktop`, `packages/dev-view`,
  `packages/types` and `packages/workspace-ui`, and `bun test scripts/*.test.ts`. They hold on every
  platform because each one sets the platform facts it needs.
- Device runs follow the milestone's device runbook (kept with the milestone notes, outside the
  repository). A completed run replaces `pending device run` with `device run <id>`, where the id
  names the run's log (for example `device run 336-omarchy-2026-12-08`).
- Real provider smoke tests and cross-host/session sentinel tests in the test-suite repository
  and CI are tracked separately; this file does not claim them.

## Cell vocabulary

| Cell                 | Meaning                                                                    |
| -------------------- | -------------------------------------------------------------------------- |
| `device run <id>`    | Passed on that platform in the named run.                                  |
| `pending device run` | Supported there; no device evidence yet.                                   |
| `unsupported: <why>` | The product refuses this combination, with the reason it shows.            |
| `n/a: <why>`         | The scenario does not arise on that platform (for example no legacy data). |

## Matrix

Platforms: macOS on Apple silicon (macOS 14+); Windows 11 x64; Ubuntu 24.04+ (VM 103 for
Sandbox); Arch Linux with the community AUR `docker-sbx` (omarchy); a remote or headless host that
this computer reaches over SSH (an SSH machine, Herdr Core installed there).

| ID  | Scenario                                                                                                             | macOS (Apple silicon)                     | Windows 11                             | Linux Ubuntu 24.04+            | Linux Arch (community sbx)         | Remote/headless SSH host                          |
| --- | -------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- | -------------------------------------- | ------------------------------ | ---------------------------------- | ------------------------------------------------- |
| Q01 | Fresh profile: Dev view setup (welcome, machines, mode, agents, first project)                                       | device run 336-mac-20261207               | device run 336-windows11-20261207      | device run 336-ubuntu-20261207 | device run 336-omarchy-20261207    | pending device run                                |
| Q02 | Existing profile: no setup shown, projects and sessions kept, old sessions read their mode from their checkout       | pending device run                        | pending device run                     | pending device run             | pending device run                 | pending device run                                |
| Q03 | One host: This computer only                                                                                         | pending device run                        | pending device run                     | pending device run             | device run 336-twomachine-20261207 | n/a: always a second machine                      |
| Q04 | Multiple hosts: This computer plus SSH and paired machines, same repository on two hosts                             | pending device run                        | pending device run                     | pending device run             | device run 336-twomachine-20261207 | device run 336-twomachine-20261207                |
| Q05 | Local mode: every session and pane in the project folder, never deleted                                              | device run 336-mac-20261207               | device run 336-windows11-20261207      | device run 336-ubuntu-20261207 | device run 336-omarchy-20261207    | device run 336-twomachine-20261207                |
| Q06 | Local with GitButler: a branch per session, turn-end commits                                                         | device run 336-mac-20261207               | unsupported: no GitButler on Windows   | pending device run             | pending device run                 | unsupported: GitButler runs on this computer only |
| Q07 | Worktree mode: one worktree per session from the chosen ref                                                          | device run 336-mac-20261207               | device run 336-windows11-20261207      | device run 336-ubuntu-20261207 | device run 336-omarchy-20261207    | unsupported: worktrees run on this computer only  |
| Q08 | Sandbox mode: create from the main checkout, panes in guest tmux, guest reads                                        | device run 336-mac-20261207               | device run 336-windows11-20261207      | device run 336-ubuntu-20261207 | device run 336-omarchy-20261207    | unsupported: Sandbox runs on this computer only   |
| Q09 | Sandbox on unsupported hardware or OS                                                                                | unsupported: Intel Mac or macOS before 14 | unsupported: Windows before 11, or Arm | unsupported: no /dev/kvm       | unsupported: no /dev/kvm           | unsupported: Sandbox runs on this computer only   |
| Q10 | Per-machine default and project override, session choice wins                                                        | device run 336-mac-20261207               | device run 336-windows11-20261207      | device run 336-ubuntu-20261207 | device run 336-omarchy-20261207    | pending device run                                |
| Q11 | Multiple agents and panes in one session reach only that session's resource                                          | device run 336-mac-20261207               | device run 336-windows11-20261207      | device run 336-ubuntu-20261207 | device run 336-omarchy-20261207    | pending device run                                |
| Q12 | Both tab layouts (horizontal tabs, vertical sidebar)                                                                 | device run 336-mac-20261207               | device run 336-windows11-20261207      | device run 336-ubuntu-20261207 | device run 336-omarchy-20261207    | device run 336-twomachine-20261207                |
| Q13 | Migration of the legacy Worktrees switch (`auto`/`on`/`off`, damaged values)                                         | device run 336-mac-20261207               | device run 336-windows11-20261207      | device run 336-ubuntu-20261207 | device run 336-omarchy-20261207    | n/a: no legacy switch there                       |
| Q14 | Disconnected host and reconnect: exact session, resource and panes, no fallback                                      | pending device run                        | pending device run                     | pending device run             | device run 336-twomachine-20261207 | device run 336-twomachine-20261207                |
| Q15 | Host or daemon lost mid-create: one session per key, no half-made resource, no fallback                              | pending device run                        | device run 336-windows11-20261207      | device run 336-ubuntu-20261207 | device run 336-omarchy-20261207    | device run 336-twomachine-20261207                |
| Q16 | Target-side auth and revoke (pairing grant, SSH key, Docker sign-in) while a session is open                         | pending device run                        | pending device run                     | pending device run             | device run 336-omarchy-20261207    | pending device run                                |
| Q17 | Install failure, Not now (defer) and resume, per machine                                                             | device run 336-mac-20261207               | device run 336-windows11-20261207      | device run 336-ubuntu-20261207 | device run 336-omarchy-20261207    | pending device run                                |
| Q18 | Safe cleanup: dirty, unpushed, leased or adopted work is never deleted silently                                      | device run 336-mac-20261207               | device run 336-windows11-20261207      | device run 336-ubuntu-20261207 | device run 336-omarchy-20261207    | pending device run                                |
| Q19 | Sandbox credential isolation: no SSH agent, token or host env in `sbx` children or panes; telemetry off              | device run 336-mac-20261207               | device run 336-windows11-20261207      | device run 336-ubuntu-20261207 | device run 336-omarchy-20261207    | unsupported: Sandbox runs on this computer only   |
| Q20 | Sandbox filesystem isolation: base checkout read-only to the guest, nothing reaches the host, refs cleaned on delete | device run 336-mac-20261207               | pending device run                     | device run 336-ubuntu-20261207 | device run 336-omarchy-20261207    | unsupported: Sandbox runs on this computer only   |
| Q21 | Docker Sandboxes daemon restart stops every sandbox: session reads stopped with Restart                              | device run 336-mac-20261207               | device run 336-windows11-20261207      | device run 336-ubuntu-20261207 | device run 336-omarchy-20261207    | unsupported: Sandbox runs on this computer only   |
| Q22 | #337 Machines settings group with its four pages                                                                     | device run 336-mac-20261207               | device run 336-windows11-20261207      | device run 336-ubuntu-20261207 | device run 336-omarchy-20261207    | device run 336-twomachine-20261207                |
| Q23 | #337 shared target selector, This computer first (local-first default)                                               | device run 336-mac-20261207               | device run 336-windows11-20261207      | device run 336-ubuntu-20261207 | device run 336-omarchy-20261207    | pending device run                                |
| Q24 | #337 independent host settings (each machine's default stored for that machine)                                      | pending device run                        | device run 336-windows11-20261207      | pending device run             | device run 336-omarchy-20261207    | device run 336-twomachine-20261207                |
| Q25 | #337 stale-response fencing (machine switch, slow replies, settings saves)                                           | pending device run                        | pending device run                     | pending device run             | device run 336-twomachine-20261207 | device run 336-twomachine-20261207                |
| Q26 | #337 offline and read-only machines                                                                                  | pending device run                        | pending device run                     | pending device run             | device run 336-twomachine-20261207 | device run 336-twomachine-20261207                |
| Q27 | #337 workspace provider and permissions semantics unchanged                                                          | device run 336-mac-20261207               | device run 336-windows11-20261207      | device run 336-ubuntu-20261207 | device run 336-omarchy-20261207    | device run 336-twomachine-20261207                |
| Q28 | #337 navigation, search and deep links (shortcuts open a machine's page)                                             | device run 336-mac-20261207               | device run 336-windows11-20261207      | device run 336-ubuntu-20261207 | device run 336-omarchy-20261207    | device run 336-twomachine-20261207                |
| Q29 | #337 consistency across onboarding, Settings and session or project shortcuts                                        | device run 336-mac-20261207               | device run 336-windows11-20261207      | device run 336-ubuntu-20261207 | device run 336-omarchy-20261207    | device run 336-twomachine-20261207                |
| Q30 | #338 every session tool routes through the session's context                                                         | pending device run                        | pending device run                     | pending device run             | device run 336-twomachine-20261207 | device run 336-twomachine-20261207                |
| Q31 | #338 pane detach and reconnect                                                                                       | pending device run                        | pending device run                     | pending device run             | device run 336-twomachine-20261207 | device run 336-twomachine-20261207                |
| Q32 | #338 archived and deleted resources                                                                                  | device run 336-mac-20261207               | device run 336-windows11-20261207      | device run 336-ubuntu-20261207 | device run 336-omarchy-20261207    | pending device run                                |
| Q33 | #338 permissions: view-only grants read, revoked grants stop every tool                                              | pending device run                        | pending device run                     | pending device run             | device run 336-twomachine-20261207 | device run 336-twomachine-20261207                |
| Q34 | #338 isolated file, Git and preview operations; cross-host and cross-session sentinels                               | pending device run                        | pending device run                     | pending device run             | device run 336-twomachine-20261207 | device run 336-twomachine-20261207                |
| Q35 | Chat View first run (#189) does not regress                                                                          | device run 336-mac-20261207               | device run 336-windows11-20261207      | device run 336-ubuntu-20261207 | device run 336-omarchy-20261207    | n/a: Chat View runs in the app                    |
| Q36 | Existing terminal and remote workflows do not regress                                                                | pending device run                        | device run 336-windows11-20261207      | device run 336-ubuntu-20261207 | device run 336-omarchy-20261207    | device run 336-twomachine-20261207                |

The reasons in full: Docker Sandboxes needs Apple silicon and macOS 14 or later, Windows 11 on x64
with the Windows Hypervisor Platform, and `/dev/kvm` on Linux (nested virtualization in a VM). The
Sandbox provider, Worktree mode and the GitButler integration serve the computer the app runs on;
an SSH machine runs Local sessions in its approved roots. GitButler has no Windows integration, so
Local runs without it there.

## Covered by

Deterministic tests per row (fakes and fixtures, no device):

- Q01: `packages/workspace-ui/tests/unit/dev-onboarding.test.tsx`, `packages/dev-view/tests/center-empty.test.ts`, `apps/desktop/tests/execution-mode-migration.test.ts`
- Q02: `packages/workspace-ui/tests/unit/dev-onboarding.test.tsx`, `packages/types/tests/execution-mode.test.ts`, `apps/desktop/tests/project-session-register.test.ts`
- Q03: `packages/dev-view/tests/machine-directory.test.ts`, `packages/dev-view/tests/execution-modes.test.tsx`
- Q04: `packages/types/tests/project-binding.test.ts`, `packages/dev-view/tests/machine-directory.test.ts`, `packages/types/tests/session-execution-routing.test.ts`, `apps/desktop/tests/peer-dev.test.ts`
- Q05: `apps/desktop/tests/execution-providers.test.ts`, `packages/types/tests/session-execution-routing.test.ts`
- Q06: `apps/desktop/tests/gitbutler-host.test.ts`, `apps/desktop/tests/gitbutler-session-branches.test.ts`, `packages/workspace-ui/tests/unit/source-control-settings.test.tsx`
- Q07: `apps/desktop/tests/execution-providers.test.ts`, `packages/types/tests/session-execution-routing.test.ts`, `packages/dev-view/tests/worktree-follow.test.tsx`
- Q08: `apps/desktop/tests/sandbox-execution-provider.test.ts`, `apps/desktop/tests/sandbox-sessions.test.ts`, `packages/dev-view/tests/sandbox-sessions.test.ts`, `packages/types/tests/sandbox-session.test.ts`
- Q09: `apps/desktop/tests/prerequisites-service.test.ts`, `apps/desktop/tests/sandbox-execution-provider.test.ts`
- Q10: `packages/types/tests/execution-mode.test.ts`, `packages/dev-view/tests/execution-modes.test.tsx`, `apps/desktop/tests/project-session-register.test.ts`
- Q11: `packages/dev-view/tests/session-execution-context.test.ts`, `apps/desktop/tests/execution-providers.test.ts`, `apps/desktop/tests/sandbox-execution-provider.test.ts`
- Q12: `packages/dev-view/tests/session-layout.test.ts`, `packages/dev-view/tests/sidebar-first-render.test.tsx`, `packages/dev-view/tests/execution-modes.test.tsx`
- Q13: `packages/types/tests/execution-mode.test.ts`, `apps/desktop/tests/execution-mode-migration.test.ts`, `apps/desktop/tests/gitbutler-host.test.ts`, `packages/workspace-ui/tests/unit/preferences.test.ts`, `packages/workspace-ui/tests/unit/source-control-settings.test.tsx`
- Q14: `packages/dev-view/tests/session-execution-context.test.ts`, `packages/types/tests/session-execution-routing.test.ts`, `apps/desktop/tests/execution-providers.test.ts`, `packages/dev-view/tests/machines-settings.test.tsx`, `apps/desktop/tests/lan-discovery.test.ts`
- Q15: `packages/dev-view/tests/chat-conversation-model.test.ts`, `packages/dev-view/tests/pending-starts.test.ts`, `apps/desktop/tests/sandbox-sessions.test.ts`, `apps/desktop/tests/project-session-register.test.ts`, `apps/desktop/tests/sandbox-failure-paths.test.ts`, `apps/desktop/tests/execution-providers.test.ts`
- Q16: `apps/desktop/tests/direct-pairing.test.ts`, `apps/desktop/tests/peer-dev.test.ts`, `apps/desktop/tests/ssh-config.test.ts`, `packages/types/tests/session-execution-routing.test.ts`, `apps/desktop/tests/sandbox-failure-paths.test.ts`
- Q17: `apps/desktop/tests/prerequisites-service.test.ts`, `packages/dev-view/tests/prerequisites.test.tsx`, `packages/workspace-ui/tests/unit/dev-onboarding.test.tsx`
- Q18: `apps/desktop/tests/execution-providers.test.ts`, `apps/desktop/tests/sandbox-execution-provider.test.ts`, `packages/types/tests/session-execution-routing.test.ts`, `apps/desktop/tests/project-session-register.test.ts`, `packages/workspace-ui/tests/unit/archived-sessions-settings.test.tsx`, `packages/dev-view/tests/archived-sessions.test.ts`
- Q19: `apps/desktop/tests/sandbox-execution-provider.test.ts`, `apps/desktop/tests/sandbox-sessions.test.ts`, `apps/desktop/tests/sandbox-failure-paths.test.ts`, `scripts/checks/check-privacy-children.test.ts`
- Q20: `packages/dev-view/tests/session-execution-context.test.ts`, `apps/desktop/tests/sandbox-execution-provider.test.ts`, `apps/desktop/tests/sandbox-sessions.test.ts`
- Q21: `apps/desktop/tests/sandbox-sessions.test.ts`, `apps/desktop/tests/sandbox-execution-provider.test.ts`, `packages/dev-view/tests/sandbox-sessions.test.ts`
- Q22: `packages/workspace-ui/tests/unit/settings-section.test.ts`, `packages/dev-view/tests/machines-settings.test.tsx`
- Q23: `packages/dev-view/tests/execution-modes.test.tsx`, `packages/dev-view/tests/machine-directory.test.ts`
- Q24: `packages/dev-view/tests/execution-modes.test.tsx`
- Q25: `packages/dev-view/tests/execution-modes.test.tsx`, `packages/dev-view/tests/prerequisites.test.tsx`, `apps/web/test/desktop-settings.test.ts`
- Q26: `packages/dev-view/tests/execution-modes.test.tsx`, `packages/dev-view/tests/prerequisites.test.tsx`
- Q27: `packages/workspace-ui/tests/unit/settings-section.test.ts`, `packages/dev-view/tests/permissions-model.test.ts`
- Q28: `packages/dev-view/tests/execution-modes.test.tsx`, `packages/workspace-ui/tests/unit/settings-section.test.ts`
- Q29: `packages/workspace-ui/tests/unit/dev-onboarding.test.tsx`, `packages/dev-view/tests/execution-modes.test.tsx`, `packages/workspace-ui/tests/unit/source-control-settings.test.tsx`, `apps/desktop/tests/execution-mode-migration.test.ts`
- Q30: `packages/types/tests/session-execution-routing.test.ts`, `packages/dev-view/tests/session-execution-context.test.ts`, `packages/dev-view/tests/sandbox-sessions.test.ts`
- Q31: `packages/types/tests/session-execution-routing.test.ts`, `packages/dev-view/tests/session-execution-context.test.ts`, `apps/desktop/tests/sandbox-sessions.test.ts`
- Q32: `apps/desktop/tests/project-session-register.test.ts`, `apps/desktop/tests/execution-providers.test.ts`, `apps/desktop/tests/sandbox-execution-provider.test.ts`, `apps/desktop/tests/session-archive-policy.test.ts`, `packages/dev-view/tests/dev-nav-runtime.test.ts`
- Q33: `packages/types/tests/session-execution-routing.test.ts`, `apps/desktop/tests/peer-dev.test.ts`, `apps/desktop/tests/dev-runtime-terminal-roots.test.ts`
- Q34: `packages/dev-view/tests/session-execution-context.test.ts`, `packages/types/tests/session-execution-routing.test.ts`, `apps/desktop/tests/sandbox-execution-provider.test.ts`
- Q35: `packages/dev-view/tests/center-empty.test.ts`, `apps/web/test/desktop-first-run-chat.test.ts`, `apps/web/e2e/desktop-first-run-chat.spec.ts`
- Q36: `apps/desktop/tests/dev-runtime-terminal-roots.test.ts`, `packages/dev-view/tests/machines-controller.test.ts`, `apps/desktop/tests/cli.test.ts`, `apps/web/e2e/dev-view-runtime-terminal.spec.ts`

## Known gaps found while mapping

These are not failures of a device run; they are open items the matrix makes visible.

- Q08, Q11: harnesses, opening a file's bytes, writes, staging, commits, watchers and the port
  forwarding UI are "Unavailable in Sandbox" (adea#329 scope); a Sandbox session runs shells only.
- Q15: Resources does not list sandboxes yet. A sandbox with no record at all (for example after an
  unreadable store file) is never removed by ADEA: another ADEA profile on the same computer may
  own it.
- Q19 on Windows: a pane's host launch has no `env -u` wrapper there; the device run checks that
  no SSH agent reaches the guest (`sbx` forwards the creating client's agent).
- Q16 on Windows: `sbx` reads its Docker sign-in only from the interactive desktop session, so a
  device run drives it through a scheduled task in that session. Device run
  `336-windows11-20261207` found `sbx` over SSH works once the desktop's Docker Sandboxes daemon
  is running (see the Windows 11 notes below).
- Q20 (gap G3 of the adea#329 feasibility study, kept on purpose): in clone mode Docker
  Sandboxes mounts the project's main checkout read-only at `/run/sandbox/source`, and the guest
  can read every file in it, including untracked and ignored files such as `.env`. The guest
  cannot write there and nothing it writes reaches the host. The windows11 rerun of ee157494 and
  05a2b5bd confirmed it (`.env` readable). Mountless mode, where the guest clones from the forge,
  is the way to keep such files out of a sandbox. A device run records Q20 as passing with this
  gap noted, not as a failure.

Windows 11 (device runs `336-windows11-20261207`, rounds on af2ac5a8, ee157494 and 05a2b5bd,
a4d4735c, and c240c4d0):

- Q15: passed on the b7c4f7c9 recheck. The c240c4d0 round had forced a Sandbox create failure
  (Docker Sandboxes restarted 5 s after New session): the half-made sandbox was cleaned up, but the
  center moved to another live session instead of "Session didn't start", and "Waiting for Docker
  Sandboxes" showed about 5 s in with nothing restarting. After the fix, the recheck showed "Session
  didn't start" for both a normal and a forced failure, with nothing left behind.
- Q18: archive keeps the sandbox and `refs/sandboxes/*`; the `sandbox-<n>` remote and
  `refs/remotes/sandbox-<n>/*` go with it. That is `sbx stop`'s own behaviour, not ADEA's: Restart
  (`sbx run -d`) puts the remote back, and Delete starts a stopped sandbox the same way before it
  exports the work. A restored session reads stopped with Restart. The omarchy run later found
  that Delete could lose an untracked guest file (see the Arch notes); that code is shared, so
  Delete is worth a recheck on windows11 too.
- Q32: passed for a Worktree session's archive.
- Q20: still `pending device run`; the run confirmed gap G3 above (`.env` readable at
  `/run/sandbox/source`).
- Q16: `sbx` over SSH works once the desktop's Docker Sandboxes daemon is running; the cell stays
  pending until the full sign-in and revoke scenario is run.
- Q25, Q26: not exercised: the run used a single machine profile. They stay pending for a
  two-machine run.
- Q06 is unsupported on Windows (no GitButler).
- Theme (Appearance) on Windows is a known gap owned by the app framework's appearance host, not
  by milestone 4; it is not counted against any row.

Closed since mapping:

- Q15: when Docker Sandboxes stops answering mid-create and the cleanup `sbx rm --force` fails as
  well, the provider now keeps the session's `creating` record. `reconcile` (on start and before
  each create) removes the half-made `adea-<hash>` sandbox once `sbx ls --json` answers, and drops
  the record only when the sandbox is proven gone; the same session's next create refuses until
  then (`apps/desktop/tests/sandbox-failure-paths.test.ts`).
- Q12: vertical sidebar session rows lead their name with the same mode mark as the horizontal
  session tab (`ExecutionModeMark`, through `WorkspaceNav`'s `leafMark`;
  `packages/dev-view/tests/sidebar-first-render.test.tsx`).
- Q10, Q13, Q24: the unused planner `planExecutionModeMigration` was deleted. It folded
  per-workspace legacy choices into project overrides, but the legacy Worktrees switch is stored
  once per device (`desktop-state/preferences.json`, or one browser storage key), so there are no
  per-workspace choices to fold. The migration is the lazy per-machine read
  (`machineDefaultExecutionMode`), which never rewrites the file.

Linux Arch on omarchy (device run `336-omarchy-20261207`, build 03a964a3):

- Test setup: the app ran on a private Xvfb display and was driven over DevTools. With the XDG
  folders isolated for the run, `sbx` started a second, empty Docker Sandboxes daemon, so the run
  linked the sbx state folders to the real daemon's. `PATH` cannot hide `sbx` from the app, so Q17
  hid it with a bwrap overlay instead.
- Q20: passed with gap G3 noted (above): the guest reads `.env` at `/run/sandbox/source`, cannot
  write there, and nothing reaches the host.
- Q10: passed, with a finding: with Local the machine default and GitButler on the checkout,
  Settings let a project override choose Worktree, and New session then failed ("GitButler manages
  this checkout"). Fixed after the run: Settings and the project's settings show Worktree
  unavailable for overrides, with the reason, while GitButler manages the checkout.
- Q18, Q32: passed on the recheck of main after the fixes (Delete names the guest's uncommitted
  and untracked files, exports untracked files as a tar beside the patches; a closed Worktree
  session is always archived). Before the fixes the first run had lost an untracked guest file and
  dropped the record of a closed dirty worktree.
- Q06: pending: the per-session GitButler branch is made on the first chat prompt, and the
  development build on omarchy has no Pi host to send one (macOS covered it, see below).
- Q03, Q04, Q14, Q25, Q26, Q30, Q31, Q33, Q34: see the two-machine run below.
- Found outside the matrix: the pane's Attach files (+) opened a GTK file dialog on the app's main
  thread, which hung every dev request, Settings and terminals until restart. Fixed after the run:
  Linux choosers run in their own process (`zenity`, else `kdialog`, else GTK through `python3`).

Windows 11 delete recheck (main c03510c0): Q18 and Q32 passed. Deleting a dirty Worktree session
confirmed the file counts, toasted "Work saved to" with the handoff folder and kept the branch;
deleting a dirty Sandbox session exported `untracked.tar` with the untracked guest file and left no
sandbox, `refs/sandboxes` or sandbox remote behind.

Two machines (device run `336-twomachine-20261207`, main c03510c0): omarchy (This computer, Arch)
with VM 103 (Ubuntu, headless) as an SSH machine. Every row passed. Findings, filed as follow-ups:

- Q03, Q04: the "not installed" line shows the whole ssh command where the host name belongs.
- Q14: while the host is unreachable, refusals read "command frame was malformed"
  (`invalid_state`) instead of saying the machine is offline, and the sidebar and pane kept saying
  Connected for about 55 s after Settings showed Offline (and "unreachable" for about 10 s after
  the pane already worked again). The pane came back with the same history and shell.
- Q15: a new terminal during the drop shows nothing for about 20 s; it finishes by itself after
  reconnect, with no duplicate.
- Q30-Q34: nothing crossed hosts; typing in the first 3 s or so after switching to the remote
  terminal arrives mangled (Enter lost).
- Q05 on the SSH machine: Worktree and Sandbox read unavailable with their one-line reasons.

macOS (device run `336-mac-20261207`, main c03510c0, macOS 27.2.1 on M2 Max, Docker Sandboxes
0.55.0 from Homebrew):

- Q02: pending, blocked: the install script finds no Daily (`channels/daily.json` answers 404),
  and an older `Adea.app` shares its bundle id with the installed app.
- Q06: a chat prompt created the session's GitButler branch; a prompt typed into the Pi TUI
  creates none.
- Q07: passed with a local origin. With an unreachable origin, Worktree start fails ("updating the
  base from origin failed") instead of starting from the local base.
- Q08: a harness pick in a Sandbox session is not refused; it types the harness command into the
  guest shell, which reports it missing.
- Q10: with GitButler on the checkout the project-level Worktree override is unavailable, as
  designed; after a one-shot Local pick under a Worktree default, tab labels did not match their
  panes.
- Q11: the Codex pane header reads "Terminal zsh"; split panes did not come back after a relaunch.
- Q17: with Homebrew present the install row offers an Install button (not run) instead of the
  command text; the deferral stays in `prerequisites.json` after the check reads ready.
- Q18, Q32: Delete from Archived sessions confirms with counts and saves the work; closing a tab
  archives without asking.
- Q20: passed with gap G3 noted.
- Q24, Q25, Q26, Q36: pending; the Mac run used This computer only.

Linux Ubuntu (device run `336-ubuntu-20261207`, main 5f794813, Ubuntu 26.04 on VM 103): the app
ran on a private Xvfb display with its own session bus and a throwaway keyring, driven over
DevTools; no desktop environment.

- Sandbox rows (Q08, Q15, Q19, Q20, Q21 and the Sandbox half of Q18, Q32): first blocked, because
  VM 103's login keyring stayed locked after a reboot and every `sbx create` failed ("the OS
  keychain is locked"); ADEA failed closed, with no fallback to Local and no half-made sandbox. With
  the keyring fixed and Docker Sandboxes signed in again they passed on main 7ca8586c: Q20 with gap
  G3 noted; Q15's mid-create daemon restart gave "Session didn't start" and left no orphan; Delete
  exported `untracked.tar` with the guest's untracked file and removed the sandbox, its refs and
  remote. Notes: a harness launch in the Sandbox session typed the command into the guest instead
  of refusing it (as on macOS); after Restart only one of two panes came back, and `sbx exec`
  warned that the `sandbox-<name>` remote was not ready; the archived row labels the session's
  branch `main`.
- Q18, Q32: the Worktree half passed too (confirm with counts, "Work saved to", handoff, branch
  kept).
- Q06: no GitButler on that host. Q16: skipped (signing back in needs a new device code). Q24:
  pending (no second machine added from VM 103).
- Q13 without GitButler: `auto` and `true` read Worktree, `off` Local, never Sandbox.
- Findings, filed as follow-ups: onboarding labels Local "With GitButler" with no GitButler
  installed; a locked spare worktree (`.adea-prepared`) shows before any Worktree session; after a
  relaunch the reattached shell's history is garbled at wrapped prompts (Q36).

SSH machine, more cells (device run `336-twomachine-20261207`, main 5f794813): Q12, Q22, Q24,
Q27-Q29 and Q36 passed for vm103. Q17 was skipped (Herdr Core already installed there). Not
passed, filed as follow-ups:

- Q11 fails: in a vm103 session, selecting the shell's pane tab kept showing OpenCode and sent
  input there (all panes did run on vm103). After the fix in !1209 (main 7ca8586c) switching was
  right every time before a relaunch, but after a relaunch 2 of 32 switches still painted an
  unselected shell while input went to the selected OpenCode pane; it stays failed until that is
  fixed. A stale `opencode serve` left by an earlier instance blocked new OpenCode tabs until it was
  stopped, and Codex on vm103 reported an incomplete local package.
- Q10: a one-shot Sandbox pick for a vm103 project silently does nothing; Worktree shows This
  computer's GitButler reason.
- Q23: both chevrons on a vm103 project open Execution for This computer.
- Q18, Q32: vm103 projects keep no session record, so there is nothing to archive or delete;
  removing the project keeps the folder but leaves its terminals running.
