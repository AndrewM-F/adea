# Legacy local Agent archive projection (S02, migration boundary)

F04 establishes the split: the legacy store is retained read-only; while Pi Roam is on, new
conversations are created in Roam with native IDs. This module implements only the historic read
side, independently of native identity or production activation. It does not open a live store, query
Roam, deploy anything or authorize the current signed-in user to read an archive. Existing live local
Agent APIs are unchanged.

## Field-level map and deletion candidates

| Existing product row / field                                                                     | Historical projection                                                                                            | Future writer / deletion decision                                                                                            |
| ------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| channels: ID, kind, title, agent ID, visibility, version, lifecycle, sort, timestamps            | Same source IDs and values; active and archived history                                                          | Adapt native session discovery/metadata; only remove live channel CRUD when S01/F07/S02 consumers and rollback are qualified |
| channel_agents: IDs, order                                                                       | Ordered source agent IDs                                                                                         | Retain Adea group semantics if native session membership is not equivalent                                                   |
| project_channel_bindings: scope, project ID, primary                                             | Exact owner fence and project visibility; expose project ID and primary, not owner scope                         | Retain explicit product binding until native equivalent is verified                                                          |
| projects: workspace, ID, lifecycle, delete state                                                 | Existing project visibility rule (active, nondeleted, exact scope)                                               | Retain product project records                                                                                               |
| messages: ID, channel, sequence, sender, mentions, reply/thread, version, edit/delete timestamps | Same source fields, no ID remapping, ascending cursor and thread traversal                                       | Adapt native entries after edit/delete/thread parity is demonstrated; preserve legacy source                                 |
| messages: body_sealed                                                                            | Exact existing ciphertext and AAD; direct body is bound to visible ID; answer/conclusion uses original prompt ID | Retain old keys and context; no plaintext or replay, no re-sealing                                                           |
| messages: body_status                                                                            | Existing validated terminal-status record                                                                        | Retain where native representation differs                                                                                   |
| message_addresses                                                                                | Ordered addressed agent IDs                                                                                      | Retain group addressing semantics until qualified                                                                            |
| read_state                                                                                       | Stable marks and last sequence                                                                                   | Adapt native read marks where available; never change archived marks                                                         |
| idempotency keys                                                                                 | Not exported; messaging reserved channels excluded                                                               | Retain live uniqueness until native create/retry semantics qualify                                                           |
| lead_turns, admission, execution, receipt and external connector tables                          | Not exposed by historical reader; untouched in preserved snapshot                                                | Native session lifecycle candidate; do not delete or dispatch old pending turns                                              |
| agents, memory, tasks, messaging credentials/receipts, restored Home transfers                   | Untouched in preserved snapshot, not exposed as conversation history except an agent's name                      | Retain separately; no blanket table deletion                                                                                 |

Deletion candidates are conditional, not removed today: live channel/message writes, lead turn
admission/dispatch/status polling, and duplicate cursor/read-mark state. Their owners are S01,
F07/S02, and the relevant native runtime workstreams. Custom project bindings, product records,
policy/spend/identity, external channels, memory, sealed content handling and rollback remain
Adea responsibilities where no native equivalent is qualified.

## Archive contract

- A trusted host supplies one explicit archive-owner grant plus a closed, canonical, regular,
  digest-verified snapshot. Separate product scope and content-key workspace IDs are required.
  The grant binds both the scope and the exact snapshot digest. Offline device ownership can be provided without network; a Roam login is not a grant.
- This reader opens SQLite read-only, with query-only enabled and no create/schema/WAL setup. No
  sidecars, shared links, or hash mismatch are accepted. The archive is preserved as-is; no
  retention expiry, deletion, repair, re-encryption or writer is introduced.
- The reader accepts the original workspace-relative channel/message/read-state URLs. The caller
  selects the archive source using the local Agent dispatcher's reserved
  `/v1/workspaces/<original-workspace>/legacy-archive/<original-route>` namespace; the
  remainder of the historical URL, including query cursors, is unchanged. Only a host-injected
  bound reader can serve it. The desktop supplies one on every start (below). The dispatcher rejects aliases,
  mutations and unavailable sources locally; it never retries them through the live or native
  service. No public hosted API is enabled by this seam. The app's client (`readLegacyArchive` in
  `packages/api-client`) sends channel, message and read-state reads to this machine only, never the
  export route, and never retries an unavailable archive via the network.
- The per-channel archive-export route returns bounded pages including replies and tombstones.
  Original seals retain AAD and IDs. Export never includes dispatch state or idempotency keys.
  No key is copied or exported. Hidden messaging and foreign/deleted project records remain inaccessible.
- Limits: 1,000 channels and 100 messages per page. A store of any size can be read. A copy whose
  layout can't be brought up to date fails closed.
- Rollback is retention of the original verified copy and existing live code, not old-writer
  reactivation or native session replay.

## On the desktop

`archive-host.ts` makes the archive and serves it to this machine's owner, with no account, network
or agent host:

- The first read takes a closed copy of the conversation store into
  `<data folder>/local-agent/archive`, owner-only and read-only, and records its digest. It is copied
  again only when the store has changed, and one copy is kept. The store itself is never written,
  moved or deleted. A store from an older layout is brought up to date in the copy alone.
- When a new copy cannot be made (a full disk, a damaged or missing store), the last copy keeps
  being served, also after a restart. With no earlier copy, a store with a damaged part is copied as
  it is, and the conversations beside the damage stay readable.
- What the last copy has and a replaced store does not is kept in every new copy.
- What is not sound in one message (its seal's binding, status, sender or mentions) is left out of
  that message; the messages around it are served.
- Message bodies are opened on the device, with the key it already holds. Each message is served with
  `text`: what it says, or null when it was deleted, has only a status, or can't be opened with this
  device's key. The export route keeps the original seals.
- Each message also carries `replies`, the number of messages in its thread. An agent's message
  carries `senderName`, and a direct conversation carries `agentName`.
- While Pi Roam is on, Agent view lists them under **Earlier conversations**, in this computer's own
  workspace only. The list has active conversations with messages, except those already in Agent
  view's own list (`earlier-list.tsx` and `areas.ts` in `packages/workspace-ui/src/roam`).
- Project conversations stay hidden from anyone but their owner, and a workspace that is being
  removed closes at once.
