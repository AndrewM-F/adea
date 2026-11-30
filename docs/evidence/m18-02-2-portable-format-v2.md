# M18.02.2: portable export format version 2 (artifacts and offline bodies)

Evidence for [#1226](https://github.com/adea-ai/adea/issues/1226), a child of
[#1182](https://github.com/adea-ai/adea/issues/1182). It closes the first two implementation gaps
that [m18-02-2-f3-residual-acceptance.md](m18-02-2-f3-residual-acceptance.md) recorded, and does not
close either issue. The clause map is still [m18-02-2-export-residency.md](m18-02-2-export-residency.md).

## Why a new version

Version 1 deferred artifacts to #86 (object storage promotion). #86 was closed as not planned on
2026-10-31, so the deferral pointed at nothing, and a bundle could not say that a message had named
an artifact. Version 1 also reduced a content ref's availability to `local_authority` or `deleted`,
so a body that was pending on an offline device read the same as one that was available. The
version-1 ledger is frozen (its wording is part of the format), so both changes are a version 2.

## What version 2 carries

| Family                                         | Version 2                                                                                                                                                                                                                                                      |
| ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `content.artifacts` (new)                      | Each active artifact the requester may list (the `listArtifactsForUser` rule), whose task is exported or which has no task: id, name, media type, size, checksum, sensitivity, retention, location kind, availability at export, task and agent links, version |
| `messages[].artifactIds` (new)                 | The exported artifacts the message links to, ascending. Links to a deleted, hidden or unexported artifact are dropped; a tombstone links none                                                                                                                  |
| `contentRefs[].bodyAvailabilityAtExport` (new) | `available`, `offline`, `missing` or `deleted`, as the source recorded it. `deleted` exactly when `bodyState` is `deleted`                                                                                                                                     |
| Ledger                                         | `artifact_bytes_and_locations` becomes `metadata_only`; artifact reference grants are named under `authority_grants`; retired product names and closed issues are gone. Frozen as `portable-export-v2-ledger.frozen.json`                                      |

Never carried, by construction: the artifact's locator, provenance, execution reference, runtime node
id, external harness id, owner and source principals, source reference, and every artifact reference
grant. The export reads artifacts through an allowlisted column set, so those values never reach the
export's memory. A shared artifact (one granted to another workspace) travels as metadata like any
other; its grant is authority and is not exported, and a restore shares nothing again.

## What a restore does

A restore writes no artifact: the bytes did not travel, so a row would claim a location that holds
nothing, and the message artifact links need artifact rows. The import result lists every artifact
in `unrestoredArtifacts` and counts the bodies by their availability at export in `bodiesAtExport`.
Every undeleted body is `missing` in the destination, as before; `offline` says it was pending on a
source device that was unreachable when the export was taken.

The readback check compares the restored workspace with the bundle through
`portableRestorableContent`, which drops artifacts and artifact links and reads every undeleted body
as `missing`. Both sides go through the same projection, so the check is as strict as before for
everything a restore writes.

Version-1 bundles still validate against the frozen version-1 ledger and restore. They are upgraded
with no artifacts, no links and every undeleted body `missing`, which is what they always meant.
A version-1 document cannot carry the version-2 ledger or the artifact family, and the reverse.

The export final proof now also re-reads each exported artifact's deletion state, version and task
in the proof snapshot, so an artifact deleted or moved during an export denies it, the same as a task.

## Tests

| Claim                                                                                  | Test (file: name)                                                                                                                                                  |
| -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Artifact metadata travels, locators do not, links close                                | `packages/types/tests/portable-export.test.ts`: "artifact metadata travels without a locator, and every link closes inside the document"                           |
| Body availability is consistent with body state                                        | same file: "a body is deleted in its availability exactly when its state is deleted"                                                                               |
| The v2 ledger is frozen                                                                | `packages/types/tests/portable-export-v2-frozen.test.ts`                                                                                                           |
| A v1 document still validates and upgrades                                             | `packages/types/tests/portable-export-v1-frozen.test.ts`: "a version-1 document upgrades with no artifacts and every live body missing"                            |
| Mapper drops unexported artifacts and links, never emits locator canaries              | `packages/db/tests/unit/portable-export-content.test.ts`: "artifact metadata travels without its locator, and links follow what is exported"                       |
| Offline body stated at export                                                          | same file: "an offline body is stated as offline at export, and its body still never travels"                                                                      |
| A v1 bundle cannot borrow the v2 ledger, nor the reverse                               | `packages/db/tests/unit/portable-import-guards.test.ts`                                                                                                            |
| Artifact audience follows the task; deleted artifacts and links dropped                | `packages/db/tests/integration/portable-export.test.ts`: "an artifact follows its task's audience; a deleted one and links to it are dropped"                      |
| An artifact deleted before the final proof denies the export                           | same file: "an artifact deleted or moved before the final proof withdraws the export"                                                                              |
| Offline and pending state stated per record; restore reports it and writes no artifact | same file: "offline and pending state at export is stated per record, and the restore reports it"                                                                  |
| A v1 bundle restores                                                                   | same file: "a version-1 bundle written before artifacts travelled still restores"                                                                                  |
| Shared artifact: metadata travels, grant and locators do not, destination holds none   | `apps/web/test/integration/portable-export-residual-residency.test.ts`: "artifact metadata travels without locators or grants, and the restore writes no artifact" |
| Body counts in the import result match the bundle and the source                       | same file: "the withheld external domains are reported unavailable and the offline bodies are stated honestly"                                                     |

Mutation checks (each reverted): removing the artifact deletion check from the final proof fails the
final-proof test; exporting artifacts of unexported tasks fails the mapper test.

## Results (2026-11-07, PostgreSQL 16 on a disposable local instance)

All portable suites pass: `packages/types` portable files, `packages/db` portable unit files, the
seven `packages/db` portable integration files and the eight `apps/web` portable route-flow files,
plus `packages/workspace-ui` `workspace-portable-model.test.ts`. `bun run typecheck` passes. The
commands are the ones in [m18-02-2-export-residency.md](m18-02-2-export-residency.md#commands).

## Still open

- The settings UI accepts version-2 files but does not yet show the unrestored artifacts or the
  offline bodies after a restore. That is a UI change and starts on the App design canvas.
- Residency outside the product database (device runtime state, logs, inference, external tools,
  egress other than `globalThis.fetch`) still needs the packaged and live runs listed in
  [m18-02-2-export-residency.md](m18-02-2-export-residency.md#still-needs-a-live-or-packaged-run).
- `exportedBy` stays outside the digest. The digest is integrity, not authorship: anyone can
  recompute it, so covering the field would not authenticate it. The importer grants nothing from it.

## Device-local Home backup

[Adea #304](https://gitlab.com/adea-ai/ade/adea/-/work_items/304) uses a distinct
local format. In the desktop Home, open **Settings → Workspaces → Home →
General → Home backup**. Download the file with a new passphrase of at least 12
characters. Open the same Settings panel in a fresh Home profile and choose the
file and passphrase to restore. Reload Home to see restored conversations. Open
a restored Dev transcript in Home backup. Project repository identifiers
preserve the historical association. Reconnect each folder on the destination
to authorize filesystem access.

The version-1 JSON envelope contains `format: "adea-local-home"`, `version: 1`,
and base64url `salt`, `nonce`, `data`, and `tag`. It uses scrypt with a random
16-byte salt and AES-256-GCM with a random 12-byte nonce. The AAD is
`adea-local-home/1`. The shell checks the format, authentication tag, byte and
row limits, allowed fields and intra-bundle references before committing.
A mismatched passphrase, modified ciphertext, or unsupported version leaves
the destination unchanged. The file limit is 6 MiB.

The bundle carries selected local project and conversation metadata, message
text and threads, settled or observed lead history, and retained user and
assistant text projections from local Dev sessions. Device credentials, secure
store entries, absolute repository roots, runtime grants, execution requests,
tool payloads, and restricted transcript entries are outside the projection.
Recognizable credential values and absolute paths in copied text are redacted.
Treat the encrypted backup and its passphrase as private. The restored profile
seals message and transcript content with its own key. Restored turns and
Dev transcripts are historical records. The Pi host's existing checkpoint
and restore commands remain the recovery mechanism for its operational store.
