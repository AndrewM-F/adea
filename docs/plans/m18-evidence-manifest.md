# M18 evidence manifest (#1225)

`m18-evidence-manifest.json` maps the 24 requirement ids and A01–A40 named by
[#1225](https://github.com/adea-ai/adea/issues/1225) to evidence. The validator is
`scripts/evidence/evidence-manifest.mjs`; run it with `bun run evidence:manifest`.

- `--strict`: exit non-zero unless every id is candidate-compatible.
- `--json`: print the full report.
- `--repo <key>=<path>`: map a repository key to a local checkout. The home key `adea`
  defaults to the worktree root.

The default run prints the revision it checked, the counts, every invalid id, the
pending ids, and an explicit `certification:` line. Exit 0 means the manifest is
internally valid; it does not mean the criteria are certified.

## Current state

The committed manifest pins `adea` to `13e103ad…`, the source of the signed daily `v0.143.1`
(2026-11-27), with the identity root `52b1a9c9…` from the second history rewrite (earlier pins:
`2de0a369…` on 2026-11-20, `2aa27379…` on 2026-11-09, `173b007b…` and `ec8b8dcc…` on 2026-10-31;
only `2de0a369…` is still in the current history). The pin is the candidate's own source, so the
envelopes from the live and packaged runs on that build can count. The map that explains it is
[docs/evidence/1225-local-first-evidence-map-2026-10-31.md](../evidence/1225-local-first-evidence-map-2026-10-31.md).
All 89 execution receipts were regenerated at that head with Bun 1.4.5 and `bun test <file>
--reporter=junit --reporter-outfile=junit.xml`, plus the flags a file needs, and each envelope
records the exact command. `packages/data`, `packages/dev-view` and some `packages/workspace-ui`
files run from their package directory with the package's own test flags. Workspace packages were
built first so tests resolve their exports.

It also pins `control-plane` to `fcddfee0…`, the `workspace-v10.1.11` tag the candidate bundles as
pi-host (root `f4deb08e…`), read from its declared GitLab `remote`. Five control-plane receipts
there carry the cross-repo evidence for REQ-108, A13, A37 and A38 (2026-11-29; see the map's
[owner rulings and control-plane mapping](../evidence/1225-local-first-evidence-map-2026-10-31.md#owner-rulings-and-control-plane-mapping-2026-11-29)).

Twenty-six ids are `repo-verified`: `REQ-005`, `REQ-012`, `REQ-033`, `REQ-108`, `REQ-130`,
`REQ-131`, `REQ-154`, `REQ-176`, `A01`, `A02`, `A04`, `A05`, `A06`, `A07`, `A09`, `A10`, `A11`,
`A13`, `A14`, `A21`, `A27`, `A30`, `A31`, `A34`, `A35` and `A38`. The other 38 ids are `partial`
and list their gaps: 2 `repo-evidence` (A37, whose Codex and OpenCode isolation tests land after
the pin; REQ-177, accepted by the owner ruling but a document the validator cannot receipt), 17
`needs-live-run`, 16
`needs-packaged-candidate` and 3 `superseded` (disposed; see the map).
Nothing is certified: `certification: incomplete (0 of 64 candidate-compatible)`.

The 21 DB-backed integration suites have receipts. Regenerating them needs a disposable database
from `compose.yml` and `infra/postgres/init` under its own compose project (or a scratch PostgreSQL
initialised with the same roles), with `DATABASE_URL`, `DATABASE_URL_UNPOOLED` and
`DATABASE_MIGRATION_URL` pointing at its application and migration roles, and `database-health` and
`db:verify` passing first. The shared local database is not used for receipts.

A history rewrite orphans the pin: the receipts record the SHA they ran at, so they all have to be
regenerated at a new pin, and the manifest's `rootCommit` and the commits named in
`scripts/evidence/evidence-manifest.test.ts` move with it.

## Repositories and identity

`repositories` maps a key to `{ name, rootCommit, sourceSha, remote? }`:

- `rootCommit` is the immutable identity. A local checkout is accepted only if
  `sourceSha` is a commit in it and `rootCommit` is one of that commit's root commits.
- `sourceSha` is the single revision every reference to that repository must resolve at.
- `remote` (optional) is the clone URL for the authorized read when `name` does not resolve on
  GitHub; it must be an HTTPS `.git` URL on gitlab.com or github.com. Without it the read uses
  `https://github.com/<name>.git`.

## Entries

`entries[]` is `{ id, coverage, disposition?, gaps?, criteria?, repoEvidence[], candidateEvidence[], sourceReferences? }`.

- `coverage` is required. `partial` must list `gaps` and cannot carry candidates; its
  status is always `pending`. `complete` must list `criteria` and no `gaps`.
- `criteria` is `[{ text, tests: [{ repository, path, name }] }]`. A criterion is evidenced only if
  every listed test is a runner-verified `test-reference` with the same repository, path, and title.
  Repository identity is part of every match: the same path and title in another repository never
  matches.
- `sourceReferences` (`[{ repository, path }]`) are merged source files that must exist at
  `sourceSha`. They are context, not evidence.
- `disposition` (`{ state, note, liveRun?, supersededBy? }`) names where the evidence that would
  close the id comes from. It never changes the status. `state` is one of:
  - `repo-evidence`: exact repository evidence (file, test title, receipt command) at the pin.
  - `needs-live-run`: the in-app live run on the newest daily. `liveRun` lists distinct
    steps from `lead-turn`, `child-session`, `child-cancel`, `cap-and-alert`, `relay-approval`.
  - `needs-packaged-candidate`: a packaged or deployed candidate run.
  - `superseded`: no longer applies. `supersededBy` lists `{ repository, number, url, title }` for
    each GitHub issue or PR that replaced it, and the entry cannot claim `complete` coverage.

  The report counts dispositions (`dispositions`, with `unassigned` for ids without one) and the
  default output lists the ids in each state other than `repo-evidence`.

### References

- `{ kind: "test-reference", repository, path, name }`: the title appears in a `*.test.*`
  file at `sourceSha`. This is a source-text match, so comments and strings also match. It
  becomes runner-verified only through an execution-reference whose envelope lists it as
  passing.
- `{ kind: "execution-reference", repository, path, sha256 }`: one JSON envelope
  `{ schema: "adea.evidence.execution.v1", repository, sourceSha, executedAtHead, file, command,
  exitCode, status, ids[], summary, junit }`. The envelope binds the repository, the revision,
  and the file inside the hashed bytes, so a receipt copied from another repository or revision
  fails the binding check. `repository` must equal the reference's repository. `sourceSha` and
  `executedAtHead` must equal the pinned SHA. `status` must be `passed` and `exitCode` 0. `junit`
  is the runner's JUnit document, and its per-testcase counts must equal `summary`. A title
  counts only if it passes in every execution-reference for that repository and file.
- `{ kind: "candidate-reference", path, sha256 }`: one JSON envelope
  `{ schema: "adea.evidence.candidate.v1", candidateId, channel, contractVersion, repository,
  file, sources, ids[], exitCode, status, summary, junit }`. `sources` must equal the pinned SHA
  for every repository the id references, including the repositories of its `sourceReferences`.
  `repository` must be one of those repositories, and the envelope's JUnit must show every
  testcase passing. A candidate covers only the criterion tests it ran: same repository, same
  file, same title. Any criterion test it does not cover stays explicitly missing, and the id
  stays `repo-verified`.

Paths are repo-relative POSIX paths with no `..`, absolute prefix, or empty segment.
JUnit must be well-formed XML with `testcase` elements inside a `testsuite`;
document type declarations are refused. When `testsuites` or `testsuite` declares
`tests`, `failures`, `errors`, or `skipped`, each declared count must match its
parsed descendant testcases and outcomes. Comments and CDATA do not create
testcases. Repeated outcome elements count once per testcase in their category;
a testcase with multiple distinct outcome categories counts once in each declared
category and once in the overall failed-testcase summary. This structural check
does not authenticate a runner or establish test relevance.

## Statuses

| Status                 | Meaning                                                                                                                          |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `pending`              | No mapping, a partial entry, or an entry without repository evidence. Gaps are listed.                                           |
| `invalid`              | A reference is missing, unmapped, mismatched, unsafe, non-regular, oversized, or not passing, or a complete claim lacks support. |
| `repo-verified`        | A complete entry whose declared tests all passed at the pinned revision and whose criteria are evidenced.                        |
| `candidate-compatible` | A complete entry whose criterion tests are all covered by compatible, all-passing candidate envelopes.                           |

## File safety

- Git blobs must be regular (`100644`/`100755`). Symlinks, submodules, and trees are refused,
  and blobs over 1 MiB are refused.
- Working-tree records must resolve, after symlinks, inside the home root. Outside symlinks,
  directories, and files over 1 MiB are refused before they are read.

## Limits

- An execution envelope is a claim plus runner output in one hashed artifact. Both are committed
  by us, so it is not independent verification. Re-running the command at `executedAtHead` is the
  check.
- Envelopes embed bun's JUnit output with only the machine `hostname` attribute removed. The
  check scans committed artifacts for local paths.
- A `test-reference` proves the title is declared in source text and, with a receipt, that it
  passed. It does not prove the title covers the criterion; that judgement is in `criteria`
  and is human-authored.
- Local checkouts are trusted to be honest copies of the named repository. The root-commit
  check catches the wrong repository, not forged history.
- A shallow checkout (for example, CI's default depth) lacks the pinned root locally. Validation then
  reads the pinned commit from the declared repository through the git remote credentials the checkout
  already has, with no new credentials. The read fetches the commit graph only (`tree:0`), deepening in
  bounded steps (256, 1024, 4096, 16384 commits) until the declared root is found as a parentless
  ancestor, the history is complete, or the last step is reached. It never unshallows. Trees and blobs
  load lazily, and only at the pinned commit. A different repository, an unknown revision, a root that
  is not found within the bound, or a root with parents fails closed. `--local-only` turns the read off.
- Every git read has a deadline and an output limit. A timed-out or failed read is reported as a
  `git read failed` schema error and fails validation closed. It is never a pass, a skip or a missing file.
- The #1225 PRD and TDD (Google Docs) define the requirement and A-id text. They are not in this
  repository, so the manifest carries ids and gaps only.
