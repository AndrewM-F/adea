# Spec: workspace events and realtime delivery

How durable product state reaches clients: the event log, the authenticated
stream, and the client that turns events into cache refreshes. This page is the
contract to read before touching `packages/db/src/event-contract.ts`,
`event-log.ts`, `transactions.ts`, `apps/web/src/server/{event-cursor,workspace-event-stream}.ts`,
the workspace events route, or `packages/data/src/events.ts`.

**Changelog discipline:** a change to the behaviour described here lands in the
same commit as the update to this page (see `../../CONTRIBUTING.md`).

**Projects, not rooms:** [ADR 0011](https://adea.dev/docs/decisions/adea/adr-043-unified-workspace-projects/)
renamed the cloud room entity to projects in one migration (`0030`). The
`project` family (`project.created`, `project.updated`, `project.archived`,
`project.reordered`, `project.restored`, `project.deleted`) replaced `room.*`,
`task.room_changed` became `task.project_changed`, and `agent.room_assigned`
became `agent.project_assigned`. Explicit project-state promotion appends
`project.restored`; it emits `channel.restored` only for channels archived by
the project cascade (`archive_source = 'project_cascade'`), never for channels
archived individually (aggregate `channel`, payload `actorUserId`, `channelId`,
`projectId`; ids only, like `channel.archived`). The `room` aggregate type
survives in the database enum only so historical rows stay readable; no
current contract emits it, and a client that replays an old `room.*` event
treats it as an unknown family and refreshes the workspace.

**Sharing:** ADR 0012 (workspace memory, connections and sharing) made delivery
per principal. A `members` project, its agents, channels, messages, tasks and their artifacts are visible
only to its project members plus workspace owners and admins, so the stream classifies every event
for its subscriber before framing it ([per-principal filtering](#per-principal-filtering)). New
types: `project.visibility_changed`, `project.members_changed` (aggregate `project`, payload
`actorUserId`, `projectId`, and `visibility` or `userId`), and `workspace.member_invited`,
`workspace.member_joined`, `workspace.invitation_revoked` (aggregate `workspace`, payload
`actorUserId`, `invitationId`, and the joiner's `userId`). Invitation payloads carry ids only;
`email` joined the forbidden payload keys, so an address cannot enter the log.

## The log is authoritative; delivery is not

`workspace_events` is append-only product state. Clients synchronize from it and
recall it after a disconnect; no transport is a source of truth, and no client
state is authoritative. Channel/Message rows plus ContentRef
state remain the canonical conversation history — the event log says _what
changed_, never the body of a conversation.

**Per-workspace sequence.** Every event carries `workspace_sequence`, allocated
inside the caller's transaction from the `workspace_event_sequences` counter row
(an upsert that takes a row lock). Concurrent writers to one workspace serialize
and receive distinct ordered sequences; a rolled-back mutation releases its
increment with the rest of the transaction, so committed events have no gaps a
client could read as missing work. `(workspace_id, workspace_sequence)` is
unique, and the sequence is positive by check constraint.

Managed mutations that can append durable events acquire this counter row after
their sorted domain-row locks and before the effect-time Control Plane authority
recheck. This is a non-incrementing lock; `appendWorkspaceEvent` still allocates
the sequence when it writes. Project archive and promotion therefore keep the
project → channel → sequence lock order while avoiding a sequence-row wait after
the current-authority check.

**One publication path.** `appendWorkspaceEvent(transaction, { workspaceId,
eventType, payload })` resolves the contract, validates the payload, allocates
the sequence, inserts the event, and writes its publication record
(`workspace_event_dispatches`). Domain modules call it inside their own
transactions; none of them insert into the log directly.

## The event contract

`WORKSPACE_EVENT_CONTRACTS` registers every durable type with its payload schema
version, aggregate type, and the payload key holding the aggregate id. An
unregistered type is refused, which is how transient presentation signals —
`message.delta`, typing indicators, cursors, camera and animation frames — stay
out of durable history, and why conversation correctness never depends on
replaying a token stream.

Payloads are validated on the way in and fail closed. A payload may not carry
Message or Task body content, prompts, provider output, ciphertext, key
envelopes, credentials, signed locations or URLs, or transient token/data
streams, and it is bounded in size. Events also record the aggregate, the acting
principal (derived from the payload's `actorUserId`/`ownerUserId`), and an
optional correlation id. A job publication (a system-sender message written by
job outbound release, #1217) records no acting principal: its `message.created`
payload carries no `actorUserId`, because the original actor exists only in the
publication binding, which delivery reads and history never shows.

### Explicit Agent profile changes

Structural workspace-lead provisioning emits the existing `agent.created` event exactly
once, in the identity transaction. Concurrent retries return the same Agent without a
second event or model call. Exactly one designation exists per workspace
(`agents_workspace_lead_unique`): other workspaces provision independently, and a direct write
cannot designate a second lead. Provisioning never rewrites custom Agent rows, profile pins,
placement or their `agent.created` attribution. Lead designation, a missing structural profile,
provider authentication and execution acceptance remain separate state. New direct topics use the
same `channel.created` event; they preserve the canonical channel audience rather than
copying a previous conversation's messages or participants. Changing who is in a group appends
`channel.updated` with its new version, so someone just added sees the group at once.

Explicit `leadTurn: true` message admission commits the ordinary `message.created`
event, canonical message and a server-owned blocked dispatch intent in one transaction.
Failure rolls all three back; retries retain the same message/intent and do not append
another event. The UUID intent pins lead/profile/channel/audience references without
copying message bodies or model credentials. A saved message event proves persistence;
it does not prove runtime acceptance, dispatch or public child outcome delivery.
Ordinary direct project/session message writes create no lead intent.

Preparation separately retains exact canonical execution, attempt and selection pins;
it does not start inference or mint a second session store. An explicit start requires
the prepared funding confirmation and current authority. Status/progress reads and
recovery never imply a start. Runtime progress is a bounded metadata projection rather
than a durable token stream. Completed output publication commits its canonical Agent
message/event and idempotent publication receipt together, under locks checking the
current audience, original sender, pinned profile and runtime binding, plus a fresh
trusted publication grant. A withheld or unknown outcome remains retained without a
public append. Missing runtime composition remains unavailable.

`agent.profile_changed` schema version 2 records `actorUserId`, `agentId`,
`previousProfileId`, `previousProfileVersion`, `profileId`, `profileVersion`
and the new `profileRevision`. The reference change, revision increment and
publication record commit atomically. Profile definitions, instructions and
credential material stay out of the log. Version 1 events remain historical
records; the client invalidates the Agent query for either version.

Public profile adoption resolves an exact `prf_`/`pfv_` pair through the pinned
SDK catalog and `profile.resolve` APIs before the mutation. Adea does not pick
latest versions or compile profile/Skill policy. The database rechecks an
owner/admin membership while holding its row, and serializes Agent changes
with a row lock and expected revision. The opening form snapshot survives
refetches: stale edits return a conflict instead of replacing another pin.
The additive `profile_revision` column starts existing rows at zero.

Presentation and project-placement edits (`PATCH .../agents/:agentId/presentation` and
`POST .../agents/:agentId/project`) carry the Agent `revision` they opened. The database locks
the active Agent row, refuses any other revision with `AGENT_REVISION_CONFLICT` (409) without
writing, and advances `revision` by one in the same transaction as the change. This counter is
separate from `profile.revision`: a rename never invalidates a profile pin, and a re-pin never
invalidates a placement opening. Archive is a lifecycle transition rather than a revision-checked
edit, and a designated lead cannot be archived or placed under a Project. Migration
`0045_agent-edit-revisions.sql` adds the counter with a nonnegative check; existing Agents start
at zero. The `agent.presentation_updated` and `agent.project_assigned` payloads are unchanged.

This increment establishes explicit pin adoption only. Submission must still
snapshot the pin in its own transaction and record the immutable ExecutionPlan
and Skill manifest actually used; changing an Agent is never proof of a running
execution's configuration or current compatibility.

## The stream

`GET /api/v1/workspaces/:workspaceId/events` returns `text/event-stream`.

- **Authorization happens before the first byte**: the subscriber is
  re-resolved and re-authorized every 30 seconds while the stream is open, so a
  removed membership (`membership-revoked`) or a revoked session or device
  (`session-revoked`) ends delivery within that window instead of at the next
  reconnect. The ending frame names which authorization changed. Denials answer
  identically for unknown and unauthorized workspaces. Both the first check and
  the recheck use `workspace.events.read` — the catalog permission for this
  surface, held by every role that can read the workspace.
- **Cursor v1** is opaque, versioned, HMAC-signed, workspace-bound, and expires.
  The key is derived from the deployment's auth cookie secret with a
  domain-separation label; without a usable secret the route refuses to sign and
  answers `resync_required`. Frames carry the cursor in `id:`, never the
  sequence.
- **Start position.** A fresh subscriber receives current state plus live events
  from the head. Its first frame is `event: workspace.position` with
  `data: {"workspaceSequence": n}` (the head) and a signed cursor for it in `id:`,
  so its next reconnect replays what it missed instead of starting cursorless at
  a later head. Without a usable secret the frame is omitted. A cursor inside the retained window replays every missed event
  in sequence order before live delivery. A cursor outside the window, expired,
  foreign, or ahead of the head produces `resync_required` with its reason and a
  fresh cursor — never a silent gap.
- **Retention.** `pruneWorkspaceEventsBefore` drops a workspace's oldest events
  in bounded batches and cascades to their publication records. Nothing schedules
  it yet: the retained window is an operator decision (how far back a client may
  resume), and the stream already answers a cursor from before the window with
  `resync_required`.
- **Disconnect notification.** The Cloudflare Worker explicitly enables
  `enable_request_signal`. When the runtime reports an incoming abort, the
  existing route stops delivery and future polls, releases the connection slot,
  and closes the retained request-scoped database client after in-flight work
  settles. Native local disconnect detection is write-driven: an idle client may
  not be noticed until the next heartbeat. No immediate TCP notification or
  hosted latency bound is promised. A direct-native host regression verifies
  idle and active disconnects, one original database-connection close, and three
  settled ten-second windows without SQL; its no-flag control must still poll.
- **Frame budget.** The server refuses a serialized workspace event frame larger than
  65,536 UTF-16 code units, including its terminator. The client applies the same
  per-frame bound to all incoming frames, including incomplete ones, cancels an
  oversized stream and reconnects with normal backoff from the last applied cursor.
  The 8 KiB payload budget is separate; an oversized historical event is not
  skipped and requires operator investigation if it prevents replay. The server logs
  the workspace id and sequence, without event contents or cursor, on that refusal.
  A transport chunk may contain any number of individually bounded frames; decoding
  is incremental even for a single large chunk.
- **Liveness.** Heartbeats every 15 seconds, `retry: 1000` guidance, bounded
  catch-up reads (a lost wake-up loses no event) every second while the stream is
  active, backing off one second per two empty reads to a ten-second ceiling when
  idle (the ceiling is reached after 90 seconds of empty reads) and returning to one
  second on the next delivery, so the scheduled wait before the next read of an idle
  stream is at most ten seconds. Each read is a database statement against the
  Hyperdrive daily query quota, which is why an idle stream backs off this far. That bounds the poll delay, not total delivery
  latency, which adds the read, classification and cursor signing on top of it. A full
  page is followed by an immediate read. Heartbeat, reauthorization and lifetime
  deadlines are tracked independently of the read interval, and
  reauthorization runs before a read that falls due with it. They share one serial loop,
  so they are not hard real-time guarantees: a slow awaited operation delays whatever
  falls due behind it. The stream also has a deliberate 30-minute lifetime and a bounded
  number of concurrent streams per workspace. That bound is per server instance: a global limit needs
  shared state.

## Per-principal filtering

The log stays one shared, ordered history per workspace; filtering happens at delivery.
`classifyWorkspaceEventsForUser` (`packages/db/src/event-visibility.ts`) takes each page the
stream is about to send — replay and live alike — and the subscriber's **current** project and channel access,
and gives every event one of four outcomes:

- **deliver**: sent as logged. `project.reordered` is narrowed to the project ids the subscriber can
  see.
- **redacted**: the event changes what the subscriber can see but concerns a project hidden from
  them — `project.visibility_changed`, `project.members_changed`, `task.project_changed`, and agent
  events naming a hidden project. The frame keeps the type, so the client refreshes, but drops the
  payload, aggregate id, actor and correlation id.
- **audience_changed**: a version-2 `channel.updated` records a change from workspace visibility
  to participant visibility, or names the subscriber in `removedUserIds` (a group's roster change or
  a revoked audience grant), and current channel access denies the subscriber. If its project is
  still visible, the stream sends `event: workspace.audience_changed` with only
  `data: {"workspaceSequence": n}` and the signed cursor. No channel, actor or content identity
  travels. To anyone who was not removed, private-from-creation channels remain withheld, and so do
  transitions in hidden projects. `removedUserIds` stays on the server: it is dropped from the event
  a remaining member receives.
  The client cancels pending queries and erases resident workspace and account data before
  refetching. It clears channel/thread selection and invalidates retained transcript generations;
  late query or mutation responses cannot restore the cleared conversation cache. Direct runtime
  session selection and other workspaces retain their own authority.
- **withheld**: everything else that touches a hidden project, a participant-only channel whose
  current audience excludes the subscriber, or a missing/foreign referenced resource. The stream sends
  `event: workspace.withheld` with `data: {"workspaceSequence": n}` and the usual signed cursor in
  `id:`. The client advances its sequence without refreshing anything and without reading the skip
  as a gap. The frame reveals only that the shared sequence advanced, which any later event would
  reveal too.

How an event maps to a project: the payload's `projectId`; the aggregate id of `project` events;
the channel's project for `channelId`; the message's channel for every `messageId`, even when a
`channelId` is also present; the task's project for `taskId`; an artifact's task; and a content ref's task or
message channel. A task the lead recorded is also listed only to the people in its conversation and its
creator ([who a Task is listed to](tasks.md#who-a-task-is-listed-to)), and so are its artifacts and
content refs. Lookups use current state, so a task moved into a hidden project is hidden in
replay too, and a removed project member stops seeing the project's history on the next page.
Channel, message, thread/reply and content references also require current channel audience access.
A group message event must also lie within the subscriber's effective join-point history window (or
an authorized earlier-history share). Current admission after a removal and rejoin does not make
pre-join message events visible again; reply and thread-root ancestry use that same history window.
A thread reply also requires its thread root to be visible to the subscriber under the same rules: a
reply whose root is a job publication the subscriber is no longer authorized for is withheld, live and on
replay, exactly as the publication itself is. The replies stay stored; they are delivered again when
current authorization permits, and their watermark is never reset.
A `replyToMessageId` is independently checked even when no thread root is present. A message that
references a publication or thread the reader can no longer see is withheld. Direct ContentRef reads
apply the same current message visibility, so knowing the ContentRef id
does not preserve access after the publication grant is revoked.
A job publication message also requires current publication authorization for the subscriber: the
same gates history and delivery apply (the artifact grant, the original actor's source authority, the
subscriber's destination membership, and the channel roster at the bound revision). A publication the
subscriber is not currently authorized for is withheld, live and on replay, and the frame names nothing.
Workspace owners and admins retain their project privileges but cannot bypass a participant-only
channel's audience. Removing a participant therefore withholds that channel's replay events as well
as future events; archived conversation history follows the same current audience check.
A task the lead recorded for one of its jobs is named after the conversation that asked for it, so its
`task` events, like its board entry, search result and export record, also require current read access
to that conversation and, in a group, to the message that started the turn. Tasks people create stay
governed by their project alone.
Roster replacement locks the channel before changing participant rows. Message-bound ContentRef
visibility reads hold shared locks on the channel and participant row, so they take the same
channel-before-roster order.

Each page classification runs in one read-only repeatable-read snapshot when the caller supplies a
root database connection. Membership, project scope, current group grants, and referenced content
therefore come from one database view: a revoke committed before the snapshot denies the page; a
revoke committed after it cannot mix an old grant decision with newer references. The next page or
fresh read observes the revocation. A caller-owned transaction is reused with its locks intact only
when its isolation is `REPEATABLE READ` or `SERIALIZABLE`; weaker isolation fails before page
classification runs.

**Never via resync.** `resync_required` frames carry only a fresh cursor; the client then refetches
current state through the query layer, which applies the same project and channel access. Cursors carry no
access decision.

**Membership.** If the subscriber is no longer a workspace member when a page is classified, the
stream ends with `membership-revoked` straight away rather than at the next 30-second recheck.

**Cost.** Every page that has events costs one or two indexed reads for the access scope
(membership plus the workspace's `members` projects with the subscriber's rows), and one indexed
group-admission/grant read for channel audience checks. Each page adds at most five batched
reference lookups (channels, messages, tasks, artifacts, content refs) keyed by the ids in the
page, never one query per event. Channel audience checks use indexed participant existence
projections in those lookups, including for owners and admins. A page containing only project events
needs only the access-scope and group-standing reads. Idle polls read nothing extra.
The job publication and reply ancestry gates run in bulk for the page, so their reads are fixed per
page rather than one evaluation per event. A page containing only project events needs only the
access-scope and group-standing reads. Idle polls read nothing extra.

**Client refresh.** `project.visibility_changed` and `project.members_changed` refresh the whole
workspace scope, because access to the project's channels, tasks, read state and search changes
with them; they also refresh the account-wide inbox, whose rows include visible project channels.
Agent-family events refresh both workspace Agent queries and the account-wide directory. Channel
events, new and deleted messages (except a held, already-read sender's own message, whose send
and read mark already refreshed it), and the reader's own read marks refresh the account-wide inbox
because channel membership, titles, recency and unread state are projected there. A detected
sequence gap or `resync_required` refreshes both account page families along with the workspace
scope, except the Control Plane catalog and model-connection subtrees, which no event describes
and which keep their own staleness. These are prefix invalidations: each
mounted directory/inbox walk rebuilds successor cursors from refreshed predecessors, preserving its
loaded depth unless the refreshed results are exhausted. Its search and action controls stay
mounted and retain focus while the keyset pages rebase. `workspace.member_invited` and
`workspace.invitation_revoked` refresh the invitation query; `workspace.member_joined` also
refreshes the member, Project member and account directory queries.

## Verifying it locally

The stream's guarantees are checkable against a running host without special
tooling:

- **Replay and cursors**: bootstrap a guest, open the stream, create a Project, then
  reconnect with the cursor printed in the earlier frame's `id:` — only events
  after it are replayed.
- **Recovery**: present a cursor from another workspace, a tampered one, or one
  from before the retained window; each answers `resync_required` with its
  reason rather than a gap.
- **Revocation**: delete the workspace membership row (or the temporary session
  row) while a stream is open; the stream ends within 30 seconds with
  `membership-revoked` or `session-revoked`.
- **Cross-instance**: start a second host on the same database and secret and
  reconnect there with a cursor minted by the first; the cursor verifies and the
  missed events replay, because neither the cursor nor replay depends on
  instance state. The only per-instance state is the connection counter.

## The client

`createWorkspaceEventSubscription` consumes the stream over `fetch` plus a small
SSE parser, so cookie-authenticated web sessions and bearer-authenticated
desktop sessions share one path, and the cursor travels explicitly.

- Events apply by `workspace_sequence`; duplicates and replays are ignored and
  the cursor is kept, so a restarted subscription (a workspace switch and back,
  a hidden document, a remount) resumes where the previous one stopped. The
  hosted provider keeps it in memory per query client and principal; a reload
  starts fresh. Malformed event frames stop the stream before their cursor or any
  later cursor is accepted; reconnect starts from the last applied frame.
- A connect without a cursor starts at the server's head, so an event committed
  between a list read and the connect is never delivered. After such a connect
  the client refreshes, once, the active event-covered workspace queries whose
  data predates the connect or is still being read; the `workspace.position` frame then gives later
  reconnects a cursor.
- Every connect also repeats the event-covered reads that failed while the server
  was away: a refresh that failed behind older data, and a first read that never
  landed because the window opened offline. A first read the server refused (4xx)
  is not repeated.
- A change that arrives while a query is still on its first read has that query
  read once more when the answer lands: the answer may be from before the change.
- Each event family maps to the query groups it changes, narrowed by the
  payload's ids when it carries them; without them a family keeps its broad
  mapping, and an unknown family refreshes the workspace rather than being
  dropped. A `message.*` event refreshes the message pages and addressed turns of
  its channel only (`payload.channelId`, or for updates and deletions the
  channel of a cached page holding `payload.messageId`; a message no cached page
  holds refreshes no page), plus the message-activity cue
  (`['workspaces', id, 'channels', 'activity']`), a local query that asks no
  server and that Virtual view watches to re-read lead turns. The channel list
  carries nothing a message changes (`latest_message_sequence` is not part of a
  channel summary), so message events no longer read it. New and deleted
  messages also refresh read state: for a known channel, only that
  conversation's (`GET /read-state?channelIds=`), merged into the cached read
  state at the end of the stream chunk, one request per chunk for every changed
  conversation in it. The merge falls back to re-reading the whole read state
  when there is no settled cache to merge into, the read fails, or a whole read
  started or landed meanwhile; a chunk that already refreshes the whole read
  state (a gap, a resync, a `channel.*` event) reads nothing extra.
  A new message the cache already holds is not read again: only the channel's pages
  that do not hold it refresh (once per chunk, however many messages it brings),
  and read state is skipped when settled cached read state already counts that
  top-level message as read. This is the sender's own window, whose send refetched
  the page and whose read mark answered the read state. A held, already-read new
  message also skips the account summary, whose unread counts that message cannot
  change; a sender's own message skips the account inbox too, while another
  member's message still refreshes the inbox for its recency.
  Message events never refresh Tasks: a message that reopens a Task appends its
  own `task.*` event. `channel.*` events refresh the channel list and read state,
  never transcripts or Projects. Read marks (`channel.read`, `channel.unread`,
  `thread.*`, `workspace.read_all`) refresh only read state and its account
  projections, and only for the reader who made them (`payload.actorUserId`); the
  reader's own mark is skipped when settled cached read state already shows it,
  which is the case after the read-state mutation wrote the server's answer.
  `workspace.updated` (a member changed the name, logo, accent or Virtual world)
  refreshes only the workspace list and detail queries, which sit outside the
  per-workspace key prefix; the other `workspace` lifecycle events also refresh
  the workspace. New and deleted messages (except a held, already-read new
  message), channel events and the reader's own read marks also refresh the
  account summary (`['account', 'summary']`, see below), which sits outside that
  prefix too. The bootstrap query
  establishes the session and is never refetched by an event. Refreshes are coalesced:
  the keys a stream chunk produces are deduplicated and invalidated once per
  chunk, so a burst of events costs one refetch per group, not one per event.
- **Bounded list reads.** The channel list is read a page at a time:
  `GET /channels?limit=n&after=id` answers `{ channels, nextAfter }`, at most
  256 channels in id order after `after`, with `nextAfter` null on the last
  page (`listChannelsForUserPage`). The client reads every page and keeps the
  order the unpaged list used (`sortOrder`, then id). `GET /channels` with no
  query still answers the whole list as a bare array, for older clients and the
  desktop's local workspaces, which answer that way to the paged request too;
  the client takes a bare array as the only page. Any other query is refused
  (400). `GET /read-state?channelIds=a,b` (at most 256 ids, no repeats) answers
  the same shape as `GET /read-state`, narrowed to those conversations and their
  threads; a named conversation missing from the answer is one the reader can
  no longer see, and the client drops it.
- **Owner lead approvals.** Home's lead-approval sweep (the notifications'
  Needs you) reads `GET /lead-turns?state=awaiting_input` once: each active
  conversation's latest lead turn that is dispatched and `awaiting_input`, at
  most 20, most recently active conversations first, each passing the same
  proof as that conversation's own lead-turn list read
  (`listAwaitingLeadTurnsForUser`, one transaction). Only the waiting turns'
  events are then read from the machine. It replaces up to 20 per-conversation
  lead-turn reads per sweep, so the sweep reads on every list change, after each
  answer a lead turn takes in this window (`leadDecisions`) and once a
  minute while the window is attended, without per-conversation change
  tracking.
- **An open Tasks view.** It follows its In progress tasks with one request
  (`GET /lead-turns?state=active&channelIds=a,b`, at most 24 ids,
  `readFollowedLeadTurns`): the active turns, each with its `state`, and
  `latest`, each named conversation's latest turn (`null` where it has none; a
  conversation the reader may not read is left out). One statement proves the
  reader's own direct conversations together; any other is proven on its own.
- A `stream_unavailable` frame naming `session-revoked` or
  `membership-revoked`, or a 401, 403 or 404 answer that is not a web page, stops the subscription
  (diagnostic `stopped`) instead of retrying a credential that cannot succeed. A
  revoked membership also refreshes the workspace list. The document becoming
  visible again or an explicit `reconnect()` makes one new attempt, since the
  credential may have been refreshed. `draining` reconnects with normal backoff. A 401, 403 or
  404 that is a web page comes from a proxy or a network's sign-in page, not from Adea, and
  retries with backoff.
- A connection silent for 60 seconds (four missed heartbeats, or no answer to the connect) is
  dropped and reconnects with its cursor: one that died without closing never ends by itself.
- A sequence gap or `resync_required` refetches authoritative current state
  while still advancing the cursor. A server resync resets the local sequence
  baseline so live events after an ahead-of-head cursor are not ignored. The
  client never invents missing events.
- `runtime_node` events refresh the registered-host and connection-discovery
  group under `['workspaces', workspaceId, 'runtime-nodes']`. They do not imply
  execution acceptance or change canonical Message/history availability.
- Reconnects back off 1s→30s with jitter, reset after a stable connection, and
  never faster than the server asks. A connection that brings nothing for 60 seconds
  (heartbeats come every 15) is dropped and resumed from its cursor, at once when the person
  returns after a sleep. Hidden browser documents, and visible ones
  nobody has used (no pointer, key, wheel, touch or focus input) for ten minutes,
  cancel the stream and pending retry; visibility or the next input resumes one
  stream from the retained signed cursor, so an always-open but unattended window
  holds no stream polling the hosted database. Pausing changes no authorization or replay decision. A stale cursor
  still receives the server's ordinary resync response.
- One subscription is mounted in the workspace navigation shell — above view
  switching — only while the workspace is hosted. Device-local Home has no
  hosted event log: it opens no cloud event request, reads no cloud credential
  for this subscription, and schedules no reconnect. Switching to a local scope
  stops the previous hosted subscription; returning to a hosted scope starts one.
  Browser and hosted desktop workspaces retain the same authenticated stream.
- The hosted subscription stays above view
  switching — so conventional, spatial, and dev surfaces read the same query
  state without reconnecting on each surface change, and transient UI
  coordination stays in the Solid workspace store (`solid-js/store`; decision
  [0007](https://adea.dev/docs/decisions/adea/adr-039-solid-tanstack-start/)).

## The account summary

Only the active workspace has a stream. Leaving a workspace keeps the cached
queries of the two most recently left workspaces, so returning paints from the
cache while stale entries revalidate on mount and the stream resumes from its
cursor; older ones are released (`releaseWorkspaceCache`). Unread status for the other
workspaces comes from a counts-only account summary instead
([ADR 0011](https://adea.dev/docs/decisions/adea/adr-043-unified-workspace-projects/), "Counts-only
cross-workspace status").

- **Route.** `GET /api/v1/account/summary` resolves the caller with
  `resolveWorkspacePrincipal` and answers `{ workspaces: [{ workspaceId,
  unreadChannels, mentions }] }` with `cache-control: private, no-store`. No
  workspace permission is checked: `accountWorkspaceSummaries` starts from the
  caller's own memberships, so a workspace they do not belong to never
  appears, and archived (soft-deleted) workspaces are left out. Rows follow the
  member's own workspace order. Nothing in the payload names a channel,
  message, or person.
- **One grouped query.** Channel visibility matches read state: active
  channels that are workspace-visible or list the caller as a participant.
  `unreadChannels` counts those with a top-level message the caller can see past
  `channel_read_states.last_read_sequence` (missing state reads as 0), or that
  are marked `manually_unread`. A job publication is seen only while the caller
  is authorized for it under the publication gates; a hidden publication is not
  unread (#1217). A channel with no ordinary or manual unread is checked for an
  unread publication the caller may still see, in pages of 200 in message
  sequence order, and the check stops once each such channel has one. Thread-only
  replies do not make a channel unread here; the in-workspace read state still
  counts them, but only for threads whose root the caller can see (below). `mentions`
  counts live, unread top-level messages in those channels that mention the
  caller (`message_mentions`, indexed by `message_mentions_user_idx`).
- **Threads follow their root.** A reply is shown in history and read
  state, and counted in thread and inbox unread, only while its thread root is
  visible to the caller under the publication gates (#1217). A thread whose root
  is a job publication the caller is no longer authorized for, or a root that is
  missing, not top-level, or malformed, is omitted whole: no root id, reply or
  count from it reaches the caller. Its replies stay stored, and its watermark is
  not written by a direct mark or by mark-all. Authority that returns shows the
  same replies under the same ids, unread past the stored watermark. A revoked
  audience (for example a moved roster revision) does not return them. A new
  reply into a hidden thread is refused as a missing message. The check is
  one root read and one publication gate per page, not per thread.
- **Changes follow visibility.** Editing or deleting a message the caller cannot see is refused as
  `Message unavailable` before any version check, so a wrong version reveals nothing and nothing
  changes. An edited message keeps its sender's name, so only that sender may edit it; anyone else,
  an owner or admin included, gets the same refusal. A lead turn on a message the caller cannot see is `Lead turn unavailable`.
- **The server does not search messages.** Workspace search (`searchWorkspaceForUser`,
  `packages/db/src/search.ts`) matches projects, conversations, agents, tasks and artifacts by name
  under the caller's access scope. Message text is searched on the reader's own device, over the
  history it has opened.
- **The frontier column.** `channels.latest_message_sequence` (migration
  `0031`) is the newest live top-level message sequence, 0 when there is none.
  It is the stored starting point only: the frontier a reader is shown, and the
  watermark mark-read writes, is the newest top-level message that reader can
  see (#1217). A hidden publication at the top is walked past to the newest
  visible message; the walk costs the hidden publications at the top of that
  channel, in batches of 64 indexed rows, each batch gated in one bulk pass.
  Hidden unread publications are counted per channel in keyset pages of 200 on
  the globally unique message sequence, each page gated in one bulk pass. Every
  publication gate reads its facts for the whole page at once, so statements
  grow with pages, not with publications.
  `createMessage` advances it with `GREATEST` in the insert transaction, so
  out-of-order commits never move it back; a thread reply leaves it alone.
  `deleteMessage` of the current newest top-level message moves it back to the
  newest remaining live one, in the delete transaction; deleting an older
  message leaves it. It is not part of the channel `version` and does not
  touch `updated_at`. In-workspace read state (`listReadStateForUser`) reads
  it as `latestTopLevelSequence` and counts top-level unread messages only
  when it is past the read frontier, so both surfaces share one frontier.
- **Client.** `accountSummary()` in `/api-client`; `useAccountSummaryQuery`
  in `/data` polls every 60 seconds and on window focus, under
  `['account', 'summary']`, which a workspace switch keeps. The active stream's
  new and deleted messages (except a held, already-read new message), `channel`
  events, the reader's own read marks and the read-state mutations invalidate it,
  so the active workspace is current immediately and the others within a minute.

## Control Plane execution event privacy boundary

`apps/web/src/server/control-plane-events.ts` decodes the pinned public
`AgentHqExecutionEventEnvelopeSchema` from `@adea-ai/contracts`. This is
a prerequisite for #39's inbox, not the inbox or an authenticated delivery
endpoint. Only its test imports it today. Raw Control Plane events are never
WorkspaceEvents or Messages.

The encoded envelope is capped at 24 KiB before UTF-8 decoding. Structural
preflight refuses `__proto__` keys and caps depth at 16 and visited values at 512 before the public recursive
JSON schema or canonical hasher runs. Source data is capped at 16 KiB and the
final projection at 8 KiB. Unexpected envelope/correlation fields, unsupported
event names, contract majors other than 1, and payload schema versions other
than 1 are refused. Additive contract minors use the same explicit projection.
Sequence and count metadata must remain safe integers; timestamps are bounded.

The caller supplies an independently resolved workspace/project/Task/Agent/
execution scope. Every corresponding public identifier must match. The source
payload SHA-256 is verified using the public canonical JSON serializer before
private fields are removed; `projectionHash` covers only the retained `data`,
not the envelope headers. Neither data hash identifies a complete event. Future
inbox deduplication must also compare the qualified event identity and its
coordination headers. Both hashes are metadata, not authorization or execution
acceptance.

The accepted `data` fields form Adea's bounded cloud projection inside the
public envelope's otherwise unrestricted JSON data:

| Field                           | Retained metadata                                                                             |
| ------------------------------- | --------------------------------------------------------------------------------------------- |
| `state`                         | Fixed execution-state vocabulary; a state-bearing execution/attempt type cannot contradict it |
| `availability`, `providerState` | Fixed availability classifications, never provider text                                       |
| `failure`                       | Fixed failure classification and optional retryability; no free-form code/message             |
| `progress`                      | Nonnegative safe `completed`/`total` counts, with completed no greater than total             |
| `usage`                         | Public usage counts and bounded amount/currency; no provider output                           |
| `artifactRefs`                  | At most 32 public Artifact IDs, versions, digests and sizes; no locator or media label        |

Unknown data fields are removed, including prompt/response/ContextPackage,
provider material, native paths, result locators and transcripts. Malformed
recognized metadata is refused rather than coerced. Header and usage fields
are explicitly copied, so a future public schema addition is not automatically
forwarded into persistence. The isolated projection is recursively frozen.
Errors expose only fixed reason codes and no input or schema diagnostics.

The public envelope does not carry selected host/location identity. Authenticated
delivery and retained acceptance metadata must establish that binding before
inbox admission. A caller cannot derive the expected scope from this same input.
Artifact references still need authorized resolution; no content access is
granted by decoding one. No inbox row, Task transition, Message, Artifact or
usage attribution is written by this decoder. Durable scoped deduplication,
ordering/gap handling, atomic application, replay tools and canonical Conversation
Service mapping remain required by #39.

`apps/web/test/control-plane-events.test.ts` pins the public-schema content-leak
canaries, scope/hash/schema refusals, bounded work, metadata projection and
immutability. The client bundle denylist keeps this server boundary out of
browser code. These tests require no Control Plane checkout or service.

## Pinned by

- `packages/db/tests/integration/workspace-events.test.ts`: atomicity with the
  domain mutation, rollback with no sequence gap, concurrent writers,
  replay/cursor behavior, cross-workspace isolation, retention, a lost wake-up,
  redaction and oversize refusal, conversation create/update/delete events,
  artifact availability, and two clients converging on the same history.
- `packages/db/tests/integration/sharing.test.ts`: per-principal classification
  (withheld, redacted, narrowed reorder) for outsiders, viewers, editors, admins
  and owners, replay after removal, and the end of delivery for non-members.
- `apps/web/test/event-stream.test.ts`: cursor round-trip and every rejection
  reason, wire frames and their exact field set, the withheld and position frames, the
  replay decision table, the
  revalidation outcome (allowed, session-revoked, membership-revoked), and
  stream-connection accounting.
- `packages/data/tests/unit/events.test.ts`: frame parsing, family-to-query
  mapping, withheld frames advancing without a gap, backoff, apply-once semantics with cursor persistence, gap and resync
  recovery, and the server-retry floor. `events-refresh.test.ts` counts the
  refetches one incoming message causes against a real cache, the reader's own
  read-mark skip, the cursorless-connect refresh and position cursor, revocation
  stopping retries, and gap recovery leaving uncovered subtrees alone.
- `packages/db/tests/integration/event-audience.test.ts`: current channel audience and archived
  replay, ID-free visibility narrowing, and private/hidden/missing reference denial.
- `packages/data/tests/unit/events-audience.test.ts` and `mutations-audience.test.ts`: real
  QueryClient observers lose revoked data before denied refetch; cancelled late queries and
  accepted late mutations cannot repopulate it. Malformed audience frames cannot advance cursors.
  `conversation-audience-resource.test.ts` mounts the real Solid query resource and rejects an
  old successful page during its delayed resource update using the request's audience generation.
  State tests cover channel/thread reset while preserving direct sessions. Conversation surface
  audience tests pin source guards; they do not qualify mounted UI or browser behavior.
- `packages/db/tests/integration/account-summary.test.ts`: the frontier on
  insert, thread reply, idempotent retry and delete; counts across three
  member workspaces in exactly one query; a non-member workspace never
  appearing; private-channel visibility and participant removal; read marks
  and manual unread; archived workspaces dropping out.
- `packages/db/tests/integration/read-state-counts.test.ts`: in-workspace
  read state against a message-level oracle through thread reads, manual
  unread, and deletions; hidden-project channels left out; a fixed four
  queries whatever the channel count.
- `packages/data/tests/unit/account-summary.test.ts` and `events.test.ts`:
  the summary's key, polling and focus refetch, its invalidation by the
  unread-changing families and read-state mutations, and its survival of
  `releaseWorkspaceCache`.
- `apps/web/test/start-client-denylist.json`: the server stream modules cannot
  appear in a browser bundle.
- `packages/db/tests/integration/agent-edit-revisions.test.ts`: presentation and placement
  revision conflicts without writes, one winner for concurrent openings, profile and presentation
  revisions advancing independently, and lead edits conflicting on a stale opening.
- `packages/db/tests/integration/workspace-leads.test.ts`: one lead per workspace, cross-workspace
  independence, direct-write refusal by constraint name, lead placement and archive refusal, and
  custom Agent row and `agent.created` attribution preservation.
- `packages/db/tests/integration/lead-identity-migration.test.ts`: applies the reviewed 0042 and
  0045 SQL to realistic old-shape copies and requires every pre-existing column of Agents,
  channels, participants, messages, mentions, read states, memberships and events to survive.
- `apps/web/test/agent-edit-request.test.ts`: strict revision, field and placement parsing.

Visibility suspension preserves an already pending reconnect deadline. Showing
or manually reconnecting before that deadline re-arms only the remaining delay,
including the server retry floor; hidden time counts toward the deadline. An
active stream aborted by hiding has no pending retry and resumes immediately.

Local project lifecycle mutations have no hosted SSE to announce their primary
conversations. Successful create, archive, restore and delete mutations therefore
invalidate the affected workspace's channel and read-state queries alongside
project queries. Mounted chat lists refresh without remounting; unrelated
workspaces and task collections are not invalidated.
