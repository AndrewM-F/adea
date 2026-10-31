# Artifact-reference sharing grants

An artifact-reference grant lets one audience workspace read one exact artifact
version from a granting workspace. The grant store
(`packages/db/src/artifact-reference-grants.ts`) is the only authority. The routes
below parse requests and map the store's typed refusals. They never supply
authority, and a grant is never restored by replaying a request.

## Routes

All routes are under `/api/v1/workspaces/:workspaceId`. The path workspace is the
caller's own workspace.

| Route                                       | Who may call it                          | Effect                                                                                                          |
| ------------------------------------------- | ---------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `POST .../artifact-grants`                  | owner or admin of the granting workspace | Registers a grant at revision 1. `201` when new; `200` with `outcome: "existing"` for an identical live replay. |
| `POST .../artifact-grants/:grantId/revoke`  | any member of either bound workspace     | Revokes the grant. Idempotent. The audience can renounce its own access this way.                               |
| `POST .../artifact-grants/:grantId/regrant` | owner or admin of the granting workspace | Restores a revoked grant at the next revision. Body carries the identity and `expectedRevision`.                |

Create and regrant bodies name `artifactId`, `audienceWorkspaceId`,
`checksumSha256`, `expiresAt` (ISO string or `null`), `grantId`, and `version`.
Regrant also requires `expectedRevision`. Unknown keys are refused. Versions and
digests must equal the artifact's canonical record. The path names the grant, so
a regrant body that names another grant is refused.

## What a caller sees

The granting workspace receives the grant's full identity: artifact, version,
digest, audience, expiry, revision, and revocation mark. The audience receives only
`grantId`, `revision`, and `revoked`. No response includes a file name, storage
location, or artifact content.

## Refusals

| Status | Code                                                   | Meaning                                                                                                                                     |
| ------ | ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------- |
| 401    | `workspace_unavailable`                                | No principal.                                                                                                                               |
| 404    | `workspace_unavailable`                                | Not a member, lacks the role, not bound to the grant, or the workspace is inactive. Outsiders and insufficient roles are not distinguished. |
| 400    | `invalid_request`                                      | Malformed body, unknown key, or a regrant body naming another grant.                                                                        |
| 404    | `grant_artifact_unknown`                               | The artifact is not in the granting workspace.                                                                                              |
| 404    | `grant_not_registered`                                 | The grant id is unknown, or revoke or regrant targets a grant that does not exist.                                                          |
| 409    | `grant_target_divergence`                              | The version or digest differs from the artifact's canonical record. Nothing is persisted.                                                   |
| 409    | `grant_identity_conflict`                              | A registered grant id presented with a different identity. Never a relabel.                                                                 |
| 409    | `grant_revoked_retry`                                  | Replaying a revoked grant. Access is restored only by regrant.                                                                              |
| 409    | `grant_revision_conflict`                              | Stale or wrong `expectedRevision`. Nothing changes.                                                                                         |
| 409    | `grant_artifact_deleted`, `grant_artifact_quarantined` | The artifact is not live.                                                                                                                   |
| 409    | `grant_artifact_retention_fenced`                      | The artifact's deletion is authorized, dispatched or evidenced (see the retention guide). Create, replay, and regrant change nothing.       |

## Message content visibility

Message-bound ContentRef reads, replica listing, and replica writes hold shared locks
on the current channel and participant row through their visibility decision. Roster
replacement takes the channel lock before deleting or inserting participant rows,
keeping these operations in channel-then-roster order.

Client caches are not invalidated by a revocation. Cross-workspace invalidation is a
separate feature, and no UI change is part of this slice.

## Not in this slice

- A read route for grant state.
- Changes to an existing grant's expiry. A new lifetime needs a new grant id.
- Interface work for issuing or revoking grants.

## Artifact-reference retrieval denials

Retrieval checks a current grant for the requesting audience and bound source
artifact before reading artifact evidence. It then takes shared locks on the
artifact and grant, in that order, and rechecks the grant before reading evidence
and again before the transaction ends. A concurrent revocation waits until that
decision commits; a revocation that commits before the locks are acquired is
observed by the recheck. The route constructs its response after the transaction,
so this orders the decision against revocation rather than the network delivery.
Unknown, foreign, expired, stale or revoked grants all return the existing
`artifact_reference_denied` envelope with `audience_not_authorized`. Previously
retrieval returned reasons such as `grant_revoked`; callers must treat the denial
as unavailable rather than infer grant state. Publication and grant-management
responses retain their existing reasons. A current grant for the bound artifact
still permits version and digest diagnostics. This source-level check does not
qualify deployed or native behavior.
