# M18 restoration limits for the destructive removals (REQ-177)

Records what can and cannot be restored after the removals that moved lead execution onto the
device. It closes the REQ-177 gap in the
[evidence map](1225-local-first-evidence-map-2026-10-31.md) ("no restoration-limits record
exists"). It authorizes no restore and runs nothing against production.

Sources: the merged commits named below, read on 2026-11-11 (adea GitLab `main` `937c3d8f`;
control-plane `main`).

| Removal                                                                                      | What was removed                                                                                                                                                                                                                                                         | Data dropped                                                                                                                                                                                                                                                                            | Restoration limit                                                                                                                                                                                                                                                                                                        |
| -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| adea #1818 (`4d47cc20e`), hosted lead paths                                                  | Hosted lead routes (prepare, dispatch, progress, children, child publication, child cancel, cancel), the CP child-receipt wake, the model-connections proxy and execution-target switch, the internal lead-product and execution-scope readers, `PI_LEAD_PRODUCT_TRUST`. | None. The commit changes no migration or schema; lead-turn records stay and are read through `GET …/channels/:channelId/lead-turns`.                                                                                                                                                    | Code only. Restoring means reverting the commit, but the Control Plane consumers it served are also gone (control-plane #1504, #1507), so a revert alone does not bring the hosted path back. Turn records were never deleted, so nothing needs data restore.                                                            |
| control-plane #1478 (`b574871dc`), LangGraph runtime, graph operations and checkpoint schema | The LangGraph runtime, graph operations and the hosted graph tool configuration.                                                                                                                                                                                         | Migration `0076_retire_langgraph.sql` drops `graph_definition_commands`, `graph_definition_versions`, `graph_tool_cancellations`, `hosted_graph_tool_configurations`, `checkpoint_blobs`, `checkpoint_migrations`, `checkpoint_writes`, `checkpoints`, `langgraph_legacy_drain_fences`. | Irreversible in place: the drop has no down migration. Graph definitions and checkpoints come back only from a database backup taken before 0076, restored into a fresh schema (the two recovery methods in [Railway PostgreSQL recovery](../guides/railway-postgres-recovery.md)), and no runtime remains to read them. |
| control-plane #1489 (`b42637cbe`), workflow worker and cloud Restate path                    | The Restate workflow worker and cloud resubmission path.                                                                                                                                                                                                                 | Restate's own journal lived in the Restate service, not in the Control Plane database. Its retention after the service was retired is not recorded in either repository.                                                                                                                | In-flight hosted workflows at removal time were not resumable after it. Whether any journal survives is an open question for the Control Plane owner.                                                                                                                                                                    |
| control-plane #1504 (`071b78fbb`), hosted-server deployment profile                          | The hosted-server deployment profile.                                                                                                                                                                                                                                    | None recorded.                                                                                                                                                                                                                                                                          | Configuration only; restoring needs a revert plus a redeploy, and hosted operations are post-MVP.                                                                                                                                                                                                                        |
| control-plane #1506 (`d395f534e`), hosted PostgreSQL reconciliation and tool rate limiter    | `PostgresReconciliationEffects`, `PostgresReconciliationSource`, `PostgresReconciliationCheckpointRepository`, `PostgresToolRateLimiter`.                                                                                                                                | The commit removes code that nothing composed; reconciliation runs on the device host over SQLite.                                                                                                                                                                                      | Code only. Any rows those classes wrote stay wherever the schema still holds them; this record does not establish whether a later migration dropped them.                                                                                                                                                                |

## A device profile restored from a file-level copy

A file-level copy of a profile, such as its SQLite stores copied into a new profile, does not
carry the device's canonical machine authority. This is by design: the authority is bound to the
paired machine and its keychain, never to files, so a copy cannot act as the machine that made it.
Observed on 2026-11-27 (Mac live cert, run 6): a lead turn in the restored profile was refused at
prepare with `PI_CANONICAL_AUTHORITY_REJECTED` (`resolve_intent`), and the machine's child
publication answered 503 "Child publication authority is unavailable".

What the person sees:

- The refused turn reads as a final refusal that nothing ran: the profile's machine authority is
  not valid on this machine, so pair the machine again or sign in again, then send the message
  again. It no longer sits at "Preparing".
- A child publication the machine keeps refusing is retried with a backoff (30 seconds, doubling to
  10 minutes) instead of on every children read.

Restoring the authority means pairing the machine again or signing in again in that profile. No
file restore can bring it back.

What this record does not establish:

- That any pre-removal backup exists or is retained. Backup retention is a production-operator
  fact, not a repository one.
- Any production restore drill. None was run.
- The Restate journal's fate (above), which needs the Control Plane owner.
