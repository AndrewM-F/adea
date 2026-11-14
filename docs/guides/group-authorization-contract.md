# Group authorization contract (M15, #1178)

This is the HTTP contract the group Agent view (#1825) and the manage-group dialog build on. It covers who can
see and act in a group, and the routes that read and change that. The roster routes themselves (create a group,
replace its roster from a selection) are described in [group-audience-ui.md](https://adea.dev/docs/reference/adea/).

All routes live under `/api/v1/workspaces/{workspaceId}` and use the session cookie. The typed client methods are
in `packages/api-client/src/index.ts`.

## Rules every surface can rely on

- **Tenant-bounded.** A group belongs to one host workspace. Humans must hold a live membership there. An Agent
  from another workspace can be enlisted only by someone who can update that Agent's own workspace, and that
  authority is re-proven under a lock whenever the roster is saved.
- **Stable identities.** Members are `{kind: 'user', userId}` or `{kind: 'agent', agentId}`. Agents are selected
  as `{agentId, workspaceId}` pairs, so two Agents with the same name are never confused. Nothing resolves by name.
- **Join point.** A member reads from the sequence at which they joined. Earlier messages and summaries stay
  hidden unless a manager shares them explicitly, one scope at a time (`earlier_history`, `earlier_summary`). One
  scope never implies the other.
- **A share belongs to one admission.** If a member is removed and added again, they start at a new join point and
  any share they held before no longer applies. What was said while they were out stays hidden.
- **Revocation is immediate.** After a revoke commits, the member's next read, post, turn and standing read get
  the uniform 404. Jobs they already started keep their own lifecycle. A result that arrives after the
  revocation is held by the publication gate instead of being posted.
- **Addressing an Agent needs runtime authority.** A group grant lets a member read and post. Asking an Agent
  (the lead included) to run takes `runtime.invoke` in the host workspace, which only owners and admins hold; a
  grant never adds it. Without it, `POST /channels/{channelId}/turns` answers `403` with
  `{"code": "turn_runtime_not_permitted"}` and records nothing. Someone else's message still answers `404`.
- **No grant tokens on the wire.** Clients never send or receive grant ids, revisions or issue instants. They name
  members; the server resolves the stored grant and stamps every instant from its own clock.
- **Uniform refusal.** A missing group, a non-member, a revoked member, a missing member and a caller without
  authority all get the same `404` (or `401` with no session). Malformed bodies get `400`.

## Routes

### Read member standing

`GET /channels/{channelId}/standing` (`client.getGroupStanding`). Any in-force member.

```json
{
  "standing": {
    "channelId": "…",
    "members": [
      {
        "participant": { "kind": "user", "userId": "…" },
        "state": "effective",
        "inForce": true,
        "joinedAt": "2026-11-07T18:00:00.000Z",
        "joinedSequence": 1,
        "expiresAt": null
      }
    ]
  }
}
```

`state` is `effective`, `revoked`, `expired` or `not_yet_issued`. Show "joined at" from `joinedAt`, "access ends"
from `expiresAt`, and treat `inForce: false` as "can no longer read or take turns". A revoked member stays on the
roster until a manager removes them.

### Revoke

`POST /channels/{channelId}/revocations` (`client.revokeGroupGrant`). Workspace owner or admin.

- `{ "participant": {…} }` revokes the member's participation.
- `{ "participant": {…}, "scope": "earlier_history" }` revokes only that share.

Answers `{ "revoked": true }`, or `{ "revoked": false }` when it was already revoked. To bring someone back,
remove them and add them again through the roster route; that issues a fresh grant and a fresh join point.

### Share earlier material

`POST /channels/{channelId}/shares` (`client.shareGroupHistory`). Workspace owner or admin. The member must be on
the roster now.

```json
{
  "participant": { "kind": "user", "userId": "…" },
  "scope": "earlier_history",
  "expiresInMs": 3600000
}
```

`expiresInMs` is required: 1 ms to one year, or `null` for no expiry. Any other key (`issuedAt`, `revision`,
`grantId`, …) is a `400`. Answers `{ "shared": true }`. Sharing the same scope again replaces the window.

### List foreign-Agent candidates

`GET /group-agent-candidates?sourceWorkspaceId=…&sourceWorkspaceId=…` (`client.listGroupAgentCandidates`). Any
member of the host workspace; 1 to 16 source workspaces.

```json
{
  "status": "available",
  "grantsEnlistment": false,
  "candidates": [{ "agentId": "…", "name": "…", "workspaceId": "…" }]
}
```

Only sources where the caller can update the workspace contribute; others add nothing and are not named. The
host workspace's own Agents come from the normal Agent list, not here. `status: "unavailable"` means the read was
refused or failed, not that there are no candidates. A listing never enlists: saving the roster re-proves
authority.

## Tests

- `apps/web/test/integration/group-grant-routes.test.ts`: routes against Postgres (standing, revoke, share,
  readmission, candidates, refusals).
- `apps/web/test/group-grant-requests.test.ts`: strict body and query parsing.
- `packages/db/tests/unit/group-participation-policy.test.ts`: a share issued before the current admission
  unlocks nothing.
