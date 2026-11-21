# Skills upstream runtime (Bun)

The skills manager uses the MIT `skills` package (vercel-labs/skills) at exactly 1.9.0 through
`apps/desktop/shell/src/dev-runtime/skills/upstream.ts`. The package declares
`engines.node >=22.20.0`; the desktop shell runs on Bun. This record is the evidence for keeping
the package rather than a vendored adapter.

## Run on 2026-11-20, Linux x64 container, Bun 1.4.4 (the version `package.json` pins)

A probe imported the public API with `await import('skills')` and called it on a disposable
temporary tree, with telemetry off:

| Call                                                                              | Outcome                                                                                                                                                                                                      |
| --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `version`, public export names                                                    | `1.9.0`; `detectAgents, diagnostics, getSupportedAgents, installSkills, isDiagnostic, listSkills, removeSkills, resolveSource, version`                                                                      |
| `getSupportedAgents()`                                                            | 79 agents; `claude-code` `.claude/skills`, `codex` and `pi` `.agents/skills`, `universal` `.agents/skills`                                                                                                   |
| `resolveSource(<local path>)`                                                     | type `local`, one skill at `skills/hello`                                                                                                                                                                    |
| `installSkills(source, { agents: ['universal'], mode: 'copy', lockfile: false })` | copied to `<project>/.agents/skills/hello`, no lock written, no failures                                                                                                                                     |
| `installSkills(..., { lockfile: true })` (test-suite inventory test)              | `skills-lock.json` version 2 whose `computedHash` equals ADEA's `skillDigest` for the same folder                                                                                                            |
| `listSkills({ scope: 'project' })`                                                | the copied skill                                                                                                                                                                                             |
| `removeSkills(['hello'], { agents: ['universal'], lockfile: false })`             | removed, folder gone                                                                                                                                                                                         |
| `resolveSource('vercel-labs/agent-skills')`                                       | not exercised here: the container has no usable `git`, and upstream clones Git sources with the machine's `git` (the GitHub fast path needs a token). The test-suite live test covers it where `git` exists. |

Decision: the pinned package runs under Bun for every call ADEA makes on local sources, so no
fallback adapter is vendored. Git sources depend on the user's `git`, the same requirement ADEA
already has for repositories.

## Other checks in this change

- `gitTreeDigest` reproduces git tree ids: it matched GitLab's ids for
  `apps/desktop/shell/src/dev-runtime/skills`, `apps/desktop/shell/src/dev-runtime/channel` and
  `packages/types/tests` at `baafece5`, so a global lock entry that records a GitHub tree id can be
  checked against the folder on disk.
- The anonymous search endpoint (`GET https://skills.sh/api/search?q=react`) answered 200 with
  `{ query, skills: [{ id, source, skillId, name, installs }], count }` and no credentials.

## Still open

- Packaging on the signed Electrobun macOS build (the desktop target) has not been run. It needs a
  Mac and belongs to the evidence pass in #279.
