# Skills manager threat model

- Status: describes the code on `main` after !412 and !435, with the fixes from the independent
  review in #279 (!528, !530, !533, !546 and !547). Every control below names the file that
  enforces it. Gaps are listed at the end and are not claimed as controls.
- Scope: `apps/desktop/shell/src/dev-runtime/skills/**`, the `dev.skills.*` operations in
  [the Dev Runtime spec](../specs/dev-runtime.md), and Plugins › Skills
  (`packages/workspace-ui/src/skills-*.tsx`). Out of scope: running a skill (a harness does that
  under its own permissions), MCP servers and hooks, and downloadable graphical apps.
- Principle: skill content is untrusted input and never permission. A skill cannot approve its own
  install, widen its own scope or change what ADEA writes.

## Assets

1. Files in harness skill folders (`~/.agents/skills`, `~/.pi/agent/skills`, `$CODEX_HOME/skills`,
   `$CLAUDE_CONFIG_DIR/skills`, and the project equivalents). A changed skill changes what an agent
   is told to do.
2. The upstream lock files (`skills-lock.json`, `.skill-lock.json`) that other tools read.
3. ADEA's ownership manifest (`<data>/dev-runtime/skills/managed.json`).
4. The user's Git credentials, private repository contents, prompts and local paths.

## Threats and controls

- **Hostile `SKILL.md` or scripts (prompt injection, instructions to exfiltrate).** ADEA never
  executes a skill file and never reads a skill's text into a prompt. The preview says "Not
  reviewed by ADEA. Read a skill before you install it." and flags `Scripts`. No harness is
  preselected. (`preview.ts`, `skills-browse-pane.tsx`)
- **Malicious metadata and labels (control characters, bidi, HTML, links).** Search labels are cut
  to plain text without control, bidi or markup characters; the only URL a search hit carries is
  built on skills.sh. The Skills views render labels as text and use no `innerHTML`. (`search.ts`,
  the decoders in `packages/types/src/dev-runtime-skills.ts`)
- **Hostile Git URL or source (file URLs, embedded credentials, `..`, option injection,
  submodules).** Only https GitHub or GitLab URLs, `owner/repo[/path]` and absolute paths are
  accepted, and a ref must be a plain branch, tag or commit name. ADEA fetches a Git source itself:
  one commit, no submodules (`--no-recurse-submodules`, `submodule.recurse=false`), no tags and no
  LFS objects. Every git call ADEA makes carries `-c protocol.file.allow=never` and
  `-c protocol.ext.allow=never`, and `GIT_ALLOW_PROTOCOL` is removed from git's environment, so a
  hostile `.gitmodules`, alias or redirect cannot reach a local repository or run a command. The
  pinned upstream then reads the checkout as a local folder; its own clone, which initialises
  submodules with `file` and `ssh` allowed, never runs. Git runs with prompts off. A Git source is
  pinned to a commit before any copy. (`preview.ts`)
- **Archives, symlinks, special files, zip-slip style names.** Staged files are re-read: links,
  special files, unsafe names, more than 512 files or 8 MiB, and a missing or mismatched `SKILL.md`
  refuse the plan (`unsafe-path`). The upstream installer runs in strict mode (copy, duplicate
  names and symlinks refused). (`stage.ts`, `lifecycle.ts`)
- **Writing outside the intended folder.** Targets come from a fixed table per harness and scope. A
  skill name must be a single safe segment (no separators, drive letters or backslashes), and
  staged paths are checked again before apply. Targets and links are resolved through their real
  parent folders, and a project install whose folder links out of the project (a cloned repository
  can ship `.claude/skills` as a link) is refused. Apply checks the real location again, so a
  folder swapped for a link after the plan makes it stale. A rollback deletes a folder only when
  its digest is the one ADEA wrote. (`targets.ts`, `lifecycle.ts`)
- **Overwriting the user's own edits or another tool's skill.** A folder ADEA did not install is
  `external` and untouched. A managed folder whose digest changed is `modified` and blocks the plan
  until the person picks Keep mine, Replace mine or Install beside mine. (`lifecycle.ts`)
- **Time-of-check to time-of-use between plan and apply.** Apply re-checks every target and lock
  against the plan (`stale-plan`), runs one apply at a time, and plans expire after 10 minutes.
  (`lifecycle.ts`)
- **Crash or failure halfway.** Each step is journaled first. New and replaced copies wait in
  `.adea-skills-apply-<plan>` beside the harness skills folder, never inside it, so a harness
  started meanwhile sees no second copy. New folders are renamed into place, replaced ones are
  kept until the commit, and any failure or cancel rolls back. At start the runtime finishes or
  rolls back a left-over journal. (`lifecycle.ts`, `lock-writer.ts`)
- **Corrupting a lock another tool reads.** A lock that cannot be read as its schema stops the
  operation. Project lock writes and rollback restores take upstream's `skills-lock.json.lock`
  mutex; upstream takes none for the global lock, which ADEA writes atomically and checks again
  before apply. Writers keep every entry they do not own, and a removal drops an entry only while
  it still records what ADEA wrote (the folder digest, or the git tree id of a GitHub source).
  (`lock-writer.ts`, `locks.ts`)
- **Search service abuse or hostile replies.** 8 s timeout, redirects refused, 256 KiB cap, at most
  20 results, 5 minute cache, 429 backoff honouring `Retry-After`. The reply is decoded strictly.
  No bulk crawl. A failed search never blocks previewing a known source. (`search.ts`)
- **Credential and path leakage in logs, errors and queries.** Error messages are redacted of URL
  credentials and token shapes and bounded. A search sends only the query text the person typed.
  ADEA adds no credentials to Git; the machine's own credential helpers apply. (`errors.ts`,
  `search.ts`, `preview.ts`)
- **Upstream telemetry.** The package is called only through one wrapper that sets
  `telemetry: false` on every call and refuses any version other than 1.9.0. `DISABLE_TELEMETRY`
  and `DO_NOT_TRACK` are not set in the process environment, because every spawned harness
  inherits it. (`upstream.ts`, `scripts/skills-upstream-boundary.test.ts`)
- **A second unrestricted registry.** `dev.skills.*` are registered Dev Runtime operations. Reads
  sit under `dev.harness.read`, plan and apply under `dev.harness.manage`, so they go through the
  existing grants and deny policy. (`register.ts`, `docs/specs/dev-runtime-operations.json`)
- **Unknown or restrictive license treated as permission.** License is read per skill, from its
  `SKILL.md` `license` field or its own license file, and shown as "MIT", "Unknown license" or
  "<SPDX> (restrictive)". It is not taken from search metadata, and ADEA copies only the skills the
  person selected. (`preview.ts`, `skills-browse-pane.tsx`)

## Gaps (not claimed as controls)

- A skill that is installed is read by a harness under that harness's own permission model. ADEA
  warns about scripts; it does not sandbox what a harness later does with the skill.
- Git fetches use the machine's `git`, so a private repository works with the user's credential
  helper, and ADEA cannot prevent a hostile remote from serving large objects before the
  file-count and size limits apply to the copy.
- Submodules are not fetched. A skill whose files are in a submodule previews without them, and the
  preview says "This skill uses git submodules, which ADEA does not fetch." This is how ADEA
  mitigates upstream's submodule handling (`file` and `ssh` allowed), found in the independent
  review of `ac73452e`; upstream itself is unchanged, so handing it a Git source again would bring
  the risk back.
- Real runs that load an installed skill are retained for new Pi, Codex and Claude Code processes
  on Linux ([skills-harness-interop.md](../evidence/skills-harness-interop.md)). The installed
  macOS app is not covered yet. See
  [the release evidence](../evidence/skills-manager-release-evidence.md).
