# M18.02.2: authorized export and end-to-end residency, clause map

Evidence for [#1226](https://github.com/adea-ai/adea/issues/1226), a child of
[#1182](https://github.com/adea-ai/adea/issues/1182). Acceptance: "Prove authorized portable
export/import and end-to-end residency without credentials or private-audience leakage." Traces to
TDD tests A27, A35, A36 and A38.

This page maps each clause to the automated test that proves it and the command that runs it. The
long-form account of the export surface, its read authorization, the exclusion ledger and the
residual limits is [m18-02-2-portable-export-residency.md](m18-02-2-portable-export-residency.md).
Format version 2 (artifact metadata, message artifact links and body availability at export) is
described in [m18-02-2-portable-format-v2.md](m18-02-2-portable-format-v2.md). This page does not
close #1226 or #1182. Criteria that need a packaged-app or live run are labelled
as such and are not marked passed.

## Sealed message bodies

Chat bodies are sealed end to end (`SealedMessageBody`, #1814). The server stores the ciphertext
and holds no key that opens it. On `main` before #1821, the portable mapper turned a sealed body into
an empty plaintext body, the document failed its own contract check, and every authorized reader of
a workspace holding one sealed message got `invalid_content`. Nothing leaked, but authorized export
failed for any workspace that had used a sealed prompt or answer.

#1821 adds a `sealed` body variant to the portable format. The export carries
`{ kind: 'sealed', sealed }` (the ciphertext, nonce, key version and binding, unchanged), and the
restore writes it back to `body_sealed`, so a restored workspace keeps its sealed history as
ciphertext. These tests are written against that behaviour; this leaf changes no product file.

The sealed fixture seals real plaintext with AES-256-GCM under a key that exists only in the test,
as a device would. The plaintext and the key are canaries that must appear nowhere: not in the
source database, not in any bundle and not in the destination. The ciphertext must appear byte for
byte in every bundle whose reader is in its audience, and in the destination after restore.

Mutation checks against the #1821 code (each reverted):

- Export rewrites the nonce of a sealed body: 2 of 9 fail ("a sealed body exports as its
  ciphertext and binding, byte-identical ..." and "the restored sealed bodies are the source
  ciphertext, unchanged ...").
- Import drops `body_sealed` and stores a placeholder text: 3 of 9 fail (readback digest, restored
  ciphertext, and destination residency).
- A `provider_api_key` column added to `app.agents`: "no app-schema column can hold a provider key
  or other raw reusable secret" fails and names `agents.provider_api_key`.

Open finding on #1821, reported and not fixed here: the contract, the import guard and
`importPortableWorkspace` accept a sealed body whose binding does not match its record. A bundle
whose `sealed.messageId` names another message, whose `sealed.workspaceId` names another workspace,
or whose `field` is `answer` on a user-sent message, with the digest recomputed, imports and is
stored as given. The product write path (`createMessage`) refuses each of these. No plaintext
leaks, since the device cannot open a mis-bound seal, but the restore stores bodies the product
itself would refuse.

## Clause map

Abbreviations for the files:

- `sealed`: `packages/db/tests/integration/portable-export-sealed-residency.test.ts` (new)
- `cred`: `packages/db/tests/unit/server-credential-residency.test.ts` (new)
- `content`: `packages/db/tests/unit/portable-export-content.test.ts` (one new test)
- `db-export`: `packages/db/tests/integration/portable-export.test.ts`
- `restore-clean`: `packages/db/tests/integration/portable-restore-clean.test.ts`
- `classify`: `packages/db/tests/unit/portable-export-classification.test.ts`
- `auth-path`: `apps/web/test/integration/portable-export-authenticated-path.test.ts`
- `routes`: `apps/web/test/integration/portable-workspace-routes.test.ts`
- `e2e`: `apps/web/test/integration/portable-residency-e2e.test.ts`
- `residual`: `apps/web/test/integration/portable-export-residual-residency.test.ts`
- `matrix`: `apps/web/test/integration/portable-export-revocation-matrix.test.ts`

| Clause                                  | Test (file: name)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | Status                |
| --------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------- |
| Authorized export                       | `auth-path`: "each requester receives only the audience they hold, with no credential, ciphertext, locator or native reference"; `routes`: "a member receives a valid, no-store export; outsiders and removed members get the same unavailable answer"; `db-export`: "an owner export holds the whole workspace as a valid, digest-bearing document"; `sealed`: "every authorized reader of a workspace holding sealed bodies receives a valid version-1 document", "a sealed body exports as its ciphertext and binding, byte-identical, with its links kept"; `content`: "a sealed body travels as its ciphertext and binding, unchanged, with its links kept" | Passed (automated)    |
| Authorized import                       | `auth-path`: "the owner restores through the authenticated route and the destination keeps only what the bundle permits"; `restore-clean`: "a bundle restores into an empty database and verifies with display-name snapshots"; `sealed`: "the owner bundle restores into a clean database whose readback digest matches"                                                                                                                                                                                                                                                                                                                                        | Passed (automated)    |
| Unauthorized caller refused             | `auth-path`: "every missing, malformed, wrong, expired, revoked or disabled credential gets one 401 and no data", "an authenticated non-member, an unknown id and a malformed id are not told apart from absence", "a revoked session cannot import a bundle it already holds", "an importer revoked in the destination cannot restore there"; `db-export`: "denies an outsider, and a removed member loses access until re-added"; `sealed`: "an unauthorized caller is refused and receives nothing; a removed member loses access"                                                                                                                            | Passed (automated)    |
| No credential material in exports       | `auth-path`: "none carries source secrets or any credential material, and every route answer was logged"; `e2e`: "no credential, ciphertext, locator, provenance or native reference appears in any bundle", "the canaries are in the source, so their absence from the bundles is a real exclusion"; `db-export`: "no export carries credentials, ciphertext, artifact locators, deleted text or invitations"; `classify`: "classifies every app table exactly once"; `sealed`: "no bundle carries the plaintext of a sealed body, the content key or any credential"                                                                                           | Passed (automated)    |
| Provider keys never stored server-side  | `cred`: "no app-schema column can hold a provider key or other raw reusable secret", "the session and invitation credentials the server does hold are stored only as digests", "the guard recognizes the column names a stored provider key or raw secret would take". Names only: a key typed into a message or a free-form JSON column is not caught here. That the device keeps the key out of every request is a device property (see A38 below)                                                                                                                                                                                                             | Passed (schema guard) |
| No private-audience leakage             | `auth-path`: "each requester receives only the audience they hold, ...", "the outsider restores their own bundle and no private audience content reaches the destination"; `residual`: "the private plaintext reaches the authorized reader and no one else"; `db-export`: "a member receives only the audience they are entitled to, with links to withheld records cleared"; `matrix`: all 25 scenarios; `sealed`: "the private audience reaches its members only: a member outside it receives neither the group, its text nor its sealed message"                                                                                                            | Passed (automated)    |
| Residency: product database             | `e2e`: "no credential, ciphertext, locator or native reference reaches the destination database"; `residual`: "the restored workspace lives in an enumerated set of stores and nowhere else"; `sealed`: "the restored sealed bodies are the source ciphertext, unchanged, and still serve to their audience", "residency: the destination holds no plaintext of a sealed body, no content key and no source credential"                                                                                                                                                                                                                                          | Passed (automated)    |
| Residency: external domains reported    | `e2e`: "the import reports every withheld external domain as unavailable, and restores none of them"; `residual`: "the withheld external domains are reported unavailable and the offline bodies are stated honestly"                                                                                                                                                                                                                                                                                                                                                                                                                                            | Passed (automated)    |
| Residency: no egress from export/import | `e2e`: "portable GET and POST response helpers make no global fetch calls"; `auth-path`: "authenticated GET and POST handlers make no global fetch call". `globalThis.fetch` only, not sockets or native transports                                                                                                                                                                                                                                                                                                                                                                                                                                              | Passed (fetch only)   |
| Residency: device, artifact store, logs | Native runtime state on the device, the artifact store (#86), logs, inference and external tools are not exercised by any automated test here                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | Needs live/packaged   |

## TDD tests

| Test | What it asks                                                                                                       | Automated evidence here                                                                                                                                                                                                                                                                                                                             | Status                                                                                                                                                   |
| ---- | ------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A27  | Delete or export with an offline executor and retained evidence: honest pending status; portable authorized export | Portable authorized export: the first four rows of the clause map. Device purge ownership: `apps/desktop/tests/workspace-local-data.test.ts` "retains a failed managed-clone recovery record and does not purge unrelated data"                                                                                                                     | Export part passed. Offline-executor pending status needs a live run with the desktop executor offline (#1221); not passed                               |
| A35  | Permanent deletion before trusted cleanup fails closed                                                             | `apps/web/test/desktop-workspace-deletion.test.ts`: "retains the cloud root until local cleanup is verified, then finalizes and does not wrap twice", "unsupported external cleanup preserves the root and asks the shell to cancel only after cloud proof", "restart retry preserves unverified pending receipts and never asks cloud to finalize" | Human path passed at unit level. The lead path and a packaged deletion against a real device are not covered (#1221); not passed                         |
| A36  | Preserve history and reconnect to supported state; no #193 expansion                                               | History: `packages/db/tests/integration/portable-restore-order.test.ts` (order, links, digest). No #193 expansion: replica ciphertext and keys never leave (`e2e`, `restore-clean`). Sealed history is preserved as ciphertext through export and restore, and no content key travels (`sealed`)                                                    | Export/restore part passed. Reconnect to supported state and cross-device history sync need a packaged run; not passed                                   |
| A38  | Secrets stay out of recovery, export, logs and context preparation                                                 | Export and import: credential rows above. Server schema: `cred`. Device: `apps/desktop/tests/dev-runtime-deny-policy.test.ts` "credential stores are denied anywhere in the tree, not only under $HOME"                                                                                                                                             | Export, import and server schema passed. Recovery, logs and context preparation on the device, with a real provider key, need a packaged run; not passed |

## Commands

The database lane is local PostgreSQL. `DATABASE_URL` is the lane database. The clean-restore
files also need `MIGRATION_SNAPSHOT_CAPTURE_DATABASE_URL`, an administrator connection on an
instance that may create and drop scratch databases (`bun run test:integration` provisions one
with Docker). Rebuild the dists the route tests consume first:
`for p in remote-content types auth db api-client state data; do bun run --cwd packages/$p build; done`.

```sh
export DATABASE_URL=postgres://postgres:pg@localhost:55432/adea_test
export DATABASE_URL_UNPOOLED=$DATABASE_URL DATABASE_MIGRATION_URL=$DATABASE_URL
export MIGRATION_SNAPSHOT_CAPTURE_DATABASE_URL=postgres://postgres:pg@localhost:55432/postgres

# packages/db: unit (no database) and integration, one file at a time
(cd packages/db && bun test tests/unit)
(cd packages/db && bun --conditions=react-server test --timeout 120000 tests/integration/portable-export-sealed-residency.test.ts)
(cd packages/db && bun --conditions=react-server test --timeout 120000 tests/integration/portable-export.test.ts)
#   likewise portable-export-isolation, portable-export-lock-ordering, portable-import-refusal,
#   portable-restore-clean, portable-restore-order, portable-export-channel-bounds

# apps/web route flows, one file at a time, from the repository root
bun test --conditions=react-server --preload @adea-ai/ui/testing/solid-transform --timeout 300000 \
  apps/web/test/integration/portable-export-authenticated-path.test.ts
#   likewise portable-residency-e2e, portable-workspace-clean-restore, portable-workspace-routes,
#   portable-export-residual-residency, portable-export-midstream-revocation,
#   portable-export-revocation-matrix, portable-import-body

# A35 and A38 device-side unit evidence
(cd apps/web && bun test --conditions=browser --preload @adea-ai/ui/testing/solid-transform \
  test/desktop-workspace-deletion.test.ts test/workspace-deletion.test.ts)
(cd apps/desktop && bun test tests/dev-runtime-deny-policy.test.ts tests/workspace-local-data.test.ts)
```

## Results (2026-10-31, branch `m18-residency-v2` on #1821, PostgreSQL 16.15)

| Run                                                        | Result                                           |
| ---------------------------------------------------------- | ------------------------------------------------ |
| `packages/db` unit (57 files)                              | 841 pass, 0 fail, run without database variables |
| `portable-export-sealed-residency.test.ts`                 | 9 pass, 0 fail                                   |
| `portable-export.test.ts`                                  | 25 pass, 0 fail                                  |
| `portable-export-isolation.test.ts`                        | 17 pass, 0 fail                                  |
| `portable-export-lock-ordering.test.ts`                    | 2 pass, 0 fail                                   |
| `portable-export-channel-bounds.test.ts`                   | 14 pass, 0 fail                                  |
| `portable-import-refusal.test.ts`                          | 1 pass, 0 fail                                   |
| `portable-restore-clean.test.ts`                           | 3 pass, 0 fail                                   |
| `portable-restore-order.test.ts`                           | 5 pass, 0 fail                                   |
| `portable-residency-e2e.test.ts`                           | 10 pass, 0 fail                                  |
| `portable-export-authenticated-path.test.ts`               | 17 pass, 0 fail                                  |
| `portable-workspace-clean-restore.test.ts`                 | 3 pass, 0 fail                                   |
| `portable-workspace-routes.test.ts`                        | 15 pass, 0 fail                                  |
| `portable-export-residual-residency.test.ts`               | 23 pass, 0 fail                                  |
| `portable-export-midstream-revocation.test.ts`             | 5 pass, 0 fail                                   |
| `portable-export-revocation-matrix.test.ts`                | 25 pass, 0 fail                                  |
| `portable-import-body.test.ts`                             | 4 pass, 0 fail                                   |
| `apps/web` deletion unit tests (A35)                       | 9 pass, 0 fail                                   |
| `apps/desktop` deny-policy and local-data tests (A27, A38) | 12 pass, 0 fail                                  |
| `bun run typecheck`                                        | 33 of 33 tasks pass                              |

One `packages/db` unit test, `migration-cutover-rehearsal-target.test.ts` "the populated rehearsal
rejects inherited connection options before connecting", fails by design when `DATABASE_URL` is
exported in the shell; run the unit suite without the database variables.

The lane here was PostgreSQL 16.15 on the local instance, not the `postgres:18-alpine` container
the Docker lane provisions.

## Still needs a live or packaged run

- A27: export or delete while the desktop executor is offline, with an honest pending status and
  retained evidence.
- A35: the lead permanent-deletion path, and deletion against a real device's trusted cleanup.
- A36: reconnect to a supported state and cross-device history sync with sealed bodies.
- A38: a real provider key on a packaged desktop app, checked absent from recovery files, logs,
  context preparation and every request the app sends to the server.
- Residency outside the product database: artifact store, device runtime state, logs, inference and
  external tools, and network egress other than `globalThis.fetch`.
