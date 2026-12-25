# Spec: local content authority

The encrypted local store for private Task and Message content. This page is the
contract to read before touching
`apps/desktop/shell/src/commands.ts`; the decision behind it is
[ADR 0003](https://adea.dev/docs/decisions/adea/adr-035-local-private-content-authority/).

> **Implementation note (2026-09-12):** the desktop shell is now Electrobun
> (Bun; the system webview on macOS, CEF on Windows and Linux); see [ADR 0006](https://adea.dev/docs/decisions/adea/adr-038-browser-lanes-and-desktop-shell/).
> Rust module paths under Health and Pinned by refer to the previous shell. The shell implements the
> `local_content_*` commands in `apps/desktop/shell/src/commands.ts` over a
> file-backed AES-GCM store; the client reaches them through
> `apps/web/src/lib/desktop-bridge.ts` (module
> `apps/web/src/lib/desktop-local-content.ts`).

## Current implementation and target limits

The current command registry stores an `index.json` and individually sealed
content files under `local-content`. It uses the shared `desktop-state/device.key`
file for AES-GCM encryption. It does not implement the SQLite tables, OS keyring
master keys, or resumable rotation described in the target sections below.
The installed-app acceptance lane requests a named WKWebView partition for
testing. Cookie and website-storage isolation remains unverified until an
installed-artifact run proves it. This browser partition does not relocate this
app-owned `local-content` store or its shared `device.key`.

The signed shell channel checks the calling window. `local_content_authorize_workspace`
is a compatibility no-op; it does not grant authority. Create, read, update,
delete and search require the requested workspace to match the shell's current
workspace scope and retain the workspace cleanup fence. The shell supplies the
retained identity selection, not a fresh membership check on each local-content
command. Selection can use a cached membership while offline; a later revocation
or expired cache does not itself clear the retained scope for this command family.
This scope match is therefore not proof of current cloud membership. Dev Runtime
commands have a separate membership gate; see [desktop authentication](./desktop-auth.md#device-workspace-scope).
Reads, updates and deletes also require the stored record to belong to that workspace; updates
and deletes require the current positive revision; a missing record is a revision
conflict for those mutations. In one shell process the check and file writes
are synchronous, so another command cannot interleave between them. This is not
a cross-process lock or a crash-atomic storage transaction: each file write is
atomic on its own (temporary file, fsync, then rename, or a hard link for a new
sealed file), so a crash leaves the previous or the new `index.json` and
ciphertext, never a truncated one, but a create, update or delete can still stop
between its ciphertext and index writes. A delete removes the ciphertext first; the next start
drops the record of one that stopped there. Temporary files a killed save left are removed at a start once an
hour old, and by a workspace data cleanup at once. A malformed `index.json` is logged by
name and moved aside as `index.json.corrupt-<time>` instead of being silently
treated as empty and then overwritten. The records still whole in it, and those in
`index-copy.json` (the same records, written after every change of the index), are used
again when their ciphertext is there. A sealed file does not name its workspace, so one
whose record is lost from both stays on disk and is shown to no workspace. An `index.json` that cannot be read refuses
every operation, so no write replaces the records it holds. Create refuses an existing
content ID rather than replacing it; an existing orphaned ciphertext file also
blocks creation. A create whose index write fails removes its own ciphertext, so
it can be retried. An update has both its files on the disk before either takes its place, so one
that finds no room keeps the old text and the old revision. Search returns at most the caller's `limit` (100 when absent or
larger) and stops decrypting once that many results match. If scope selection is
unavailable, those operations fail closed. Record creation currently leaves
`digestSha256` empty, and `local_content_health` returns a constant successful
result rather than checking the repository and key.

`local_content_rotate_key` fails closed with `local_content_rotation_unavailable`.
The file-backed store has no recoverable key migration, so it cannot safely rotate
the shared key. These are source-level implementation gaps; the target
requirements below must not be treated as verified current behavior.

**Changelog discipline:** a change to the behaviour described here lands in the
same commit as the update to this page (see `../../CONTRIBUTING.md`).

## Local chat attachment boundary (#1392)

The Dev Runtime attachment provider is a separate scope/session/generation-bound
local authority, described in [Dev Runtime attachments](./dev-runtime.md#local-chat-attachments-1392).
It does not extend the transitional `local_content_*` lookup API or reuse its
content-ID authorization gaps. It reads the existing owner-only device key,
derives a scope-specific key, and seals display metadata and bounded UTF-8 bytes
under authenticated associated data in an owner-only SQLite database below
`dev-runtime/attachments`. It never creates or rotates device credentials.
Authoritative transcript records contain opaque references only. Missing keys,
unsupported content, foreign scope and stale generation fail closed.
The owner-proven workspace data cleanup validates and purges these records with
other native workspace data while retaining sibling scopes and device keys.
This adds neither OS-keyring storage nor a cloud attachment service.

## What is stored

This section describes the target contract, subject to the current limits above.

`local-content.sqlite3` in the app data directory, opened with WAL and foreign
keys. Three tables:

- `local_content_records`: one row per content item: `content_id`,
  `workspace_id`, `content_type`, optional `task_id`/`message_id`, `revision`,
  `digest_sha256`, the product metadata (`sensitivity`, `storage_policy`,
  `synchronization_policy`, `availability`), `schema_version`, `key_version`,
  `nonce`, `ciphertext`, timestamps, and `deleted_at` for tombstones.
- `local_content_metadata`: schema and current key version.
- `local_content_rotation`: the resumable rotation row (old/new version, last
  migrated content ID, start time).

Content types are `message_body`, `task_objective`, `task_input`,
`private_field`, and `memory_entry` (workspace memory, below). Identifiers are
canonical UUIDs, never row IDs or paths.

## Encryption

This section describes the target contract, subject to the current limits above.

Each record is encrypted independently with AES-256-GCM under a random 256-bit
master key. The 96-bit nonce is per write and never reused. Authenticated
associated data binds `schemaVersion || keyVersion || workspaceId || contentId ||
contentType`, so ciphertext cannot be moved between records or workspaces.

Target master keys live only in the operating-system credential store under service
`com.adea.desktop.local-content`, entry `master-key-v{version}`, and are never
written to SQLite, returned to the renderer, or logged. A missing or unreadable
key is an explicit unavailable state, never a fabricated plaintext.

## Key rotation

This section describes the target contract, subject to the current limits above.

Rotation is resumable and bounded to 500 records per batch. A durable row records
the old and new versions; each batch commits ciphertext and progress atomically;
the old key is deleted only after every live row authenticates and its digest
verifies under the new key. `local_content_rotate_key` resumes from the row.

## Workspace memory

[ADR 0012](https://adea.dev/docs/decisions/adea/adr-044-workspace-memory-connections-sharing/) adds the
`memory_entry` content type: short plain-text notes owned by exactly one
workspace and injected into harness sessions that launch there
([dev-runtime.md](./dev-runtime.md), "Initial prompt delivery"). This section
describes the shipped implementation, not the SQLite target.

**Record.** One owner-only (`0600`) JSON file per entry under
`local-content/memory/<id>.json`, written atomically (temp file plus rename).
The entry shape is `{ id, workspaceId, text, source, status, createdAt,
updatedAt, revision, origin }` (`WorkspaceMemoryEntry` in `@adea-ai/types`): `id` is a
random canonical UUID, `source` is `user` or `agent`, `origin` is the verified
creator (see Provenance), `status` is `active` or
`pending`, and `revision` starts at 1. Only the text is sealed: AES-256-GCM
under the device key with a fresh 96-bit nonce per write, and associated data
`schemaVersion || keyVersion || workspaceId || contentId || contentType`
(`\u001f`-joined, content type `memory_entry`). Id, workspace, source, origin, status,
timestamps and revision are workspace metadata stored beside the ciphertext.

**Workspace binding.** Every read authenticates under the workspace the caller
is authorized for, never the workspace the file claims. A record copied or
re-labelled into another workspace therefore fails authentication; it is
counted as `unreadable` in the list result and is never shown, injected or
promoted. A record file too damaged to say which workspace it belongs to stays
on disk and counts as `unreadable` in every workspace. When the folder itself
cannot be read, the list refuses with `memory_unavailable` instead of reading as
empty. Lookups by id that name another workspace's entry read as
`memory_not_found`, so existence never leaks across workspaces.

**Provenance.** `source` is fixed for the entry's lifetime: `user` for notes
the owner wrote, `agent` for harness proposals. Accepting a proposal is an
explicit promotion that changes only `status` and `revision` (`pending` to
`active` at exactly the observed revision); a call that presents another
provenance, another workspace, a stale revision or an already-handled entry
refuses with a stable store code (`memory_invalid_input`, `memory_not_found`,
`memory_stale_revision`, `memory_invalid_state`) and leaves the entry exactly
as it was. Nothing else in the device — a profile/persona change, a connection
binding or the injection switch — rewrites an entry or changes which
workspace's launch receives it.

**Origin.** `origin` says who created the entry and is derived by the shell
from the trusted path that wrote it, never from an argument, a proposal body
or note text. `memory_create` always records `{ kind: 'user' }`.
`dev.memory.propose` records `{ kind: 'agent', provenance: 'recorded',
harnessId, agentProfileId, runtimeSessionId, runId }`, read from the live
harness run the host resolved for the bound session (`harnessId` is the
installation's family, or `null` when the host cannot name one). The store
rebuilds the origin from exactly those four fields, each a short printable id,
and refuses a malformed trace with `memory_invalid_input`. An agent entry
written before origins existed, or whose stored origin is malformed or
disagrees with `source`, reads as `{ kind: 'agent', provenance: 'unknown' }`;
it is never assigned a session or run afterwards, and a user note without a
stored origin reads as `{ kind: 'user' }`. Accept, edit, the injection switch
and a profile, persona or connection change all leave the origin exactly as
it was, and promotion refuses `memory_provenance_mismatch` if a different
origin is presented. The workspace's Memory settings state the origin on each agent entry
(a recorded session and run, or "Origin unknown"). The origin is
workspace metadata beside the ciphertext, authenticated no more than `source`
and `status` are; it is a display and audit record, not a grant, and it
widens no audience.

**Bounds.** Entry text is trimmed, 1–2,000 UTF-16 code units, and contains no
NUL; `\r\n` normalizes to `\n`. A workspace holds at most 200 entries
(active plus pending) and at most 20 pending proposals; the next write refuses
`memory_limit_exceeded`. The compiled launch preamble is at most 16 KiB
(`workspaceMemoryLimits` in `@adea-ai/types`).

**Commands.** The trusted shell command family, registered in
`apps/desktop/shell/src/commands.ts` behind the signed legacy invoke gate:

| Command                  | Arguments                                            | Result                                      |
| ------------------------ | ---------------------------------------------------- | ------------------------------------------- |
| `memory_list`            | `workspaceId`                                        | `{ entries, injectionEnabled, unreadable }` |
| `memory_create`          | `workspaceId`, `text`                                | the new `active`, `user` entry              |
| `memory_update`          | `workspaceId`, `entryId`, `expectedRevision`, `text` | the entry at `revision + 1`                 |
| `memory_delete`          | `workspaceId`, `entryId`, `expectedRevision`         | `null`                                      |
| `memory_accept_proposal` | `workspaceId`, `entryId`, `expectedRevision`         | the entry, now `active`                     |
| `memory_reject_proposal` | `workspaceId`, `entryId`, `expectedRevision`         | `null` (the proposal is deleted)            |
| `memory_injection_save`  | `workspaceId`, `enabled`                             | `{ injectionEnabled }`                      |

Entries list newest first (creation time, then id). Accept and reject apply
only to `pending` entries (`memory_invalid_state` otherwise), and every
mutation is revision checked (`memory_stale_revision`).

**Authorized workspace.** Unlike `local_content_authorize_workspace` (a no-op
in this registry), memory commands are gated by the shell itself: the named
`workspaceId` must equal the workspace of the shell's active Dev scope
(`DesktopIdentityAuthority.currentScope()`), or the command refuses
`memory_workspace_unauthorized`. A command surface built without that
authority fails every memory command closed. The harness launch path reads the
same store with the session's own `scope.workspaceId`, so the settings UI and
injection always address the same workspace.

**Injection switch.** `local-content/memory-settings.json` keeps a
per-workspace `memoryInjection` flag; absent means on. Turning it off stops
launch injection and deletes nothing. A damaged file reads as off for every
workspace until its person chooses again (`others: false` records that once the
next change has moved the damaged file aside as
`memory-settings.json.corrupt-<time>`). A file that cannot be read, or that a
newer version wrote, also reads as off and stays where it is: a change is
refused with `memory_unavailable`.

**Proposals.** Agent-written entries arrive through the Dev operation
`dev.memory.propose` ([dev-runtime.md](./dev-runtime.md), "Command catalog")
and are stored `pending` with source `agent`; pending entries are never
injected. A rejected proposal is deleted, not tombstoned.

**Errors.** Refusals carry only a stable code — `memory_invalid_input`,
`memory_not_found`, `memory_stale_revision`, `memory_limit_exceeded`,
`memory_invalid_state`, `memory_workspace_unauthorized`, or
`memory_unavailable` for any filesystem or cryptographic failure — and never
entry text, paths or key detail.

**Not yet shipped.** Memory entries are `local_only` in this implementation:
publishing them as `adea_e2ee_sync` ciphertext replicas (ADR 0012) needs
the cloud content-ref schema to admit `memory_entry` and lands separately.
`local_content_rotate_key` refuses until a recoverable migration exists; it does
not remove the shared key or alter memory records.

## Queued follow-up content

Dev Runtime #1393 stores bounded generation-fenced queued text in sealed
scope-digest files under `dev-runtime/harness/follow-ups/`. It reads the existing
`desktop-state/device.key` without creating, rotating, overwriting, or chmodding
key material. AES-256-GCM nonces are fresh per write; AAD binds format, full
account/workspace/node scope, session, and generation. Prompts and idempotency
receipts are encrypted together; queue events expose only IDs, ordering, byte
counts, state and outcome metadata. Authorized snapshots may return text to
their own workspace. Missing key and authentication failures are explicit;
they never create new keys or a plaintext fallback.

The existing workspace deletion receipt and pause/idle gates own removal. Its
data plan authenticates the queue's exact scope and refuses active mutation
locks or unreadable ciphertext before any workspace data is deleted. Purge
removes only that scope's queue file, preserving sibling data and the reusable
device key. Retained corruption copies or stranded writes also block queue use
and deletion after the original file has gone; missing data is not mistaken
for a fresh empty queue. The precise bounded queue, replay, Stop and delivery semantics are
in [Dev Runtime](./dev-runtime.md#authorized-queued-follow-ups-1393). This is
transitional device-key storage, not the OS-keyring/SQLite local-content target.

## Manager device relay state

Every manager device's shell checks for relay approvals after five seconds. Empty or failed
rounds back off for at most thirty seconds before the next five-second timer tick
(up to thirty-five seconds after completion, plus network time); handled requests
restore five-second polling. An empty queue does not fetch workspace members. Pending approvals still
read current membership and require fingerprint confirmation. The separate
sixty-second member-revocation check is unchanged. Stopping or switching the
workspace stops its poller; hiding the window does not imply the shell stopped.
This behavior ships in the desktop artifact, not just the web Worker.

An approved browser on the hosted Octy conversation page may choose a workspace
machine for its next lead turn. Chat and Approvals share the connection. A
machine change clears the former command drivers before reconnecting. If the
selected machine is unavailable, the picker retains the choice and reports it.

A requesting desktop shows its own pending device fingerprint in Settings ›
Machines for the active workspace. The view hides expired codes while the shell
renews the request. A workspace switch or a stopped host clears the displayed
request. The view reads the pending request already held by the shell.
The Machines list distinguishes registration, approval and relay presence using
the latest verified keyring and the matching registered device.
An unanswered machine request stays visible in the matching workspace through
a count in Settings › Machines and a review button beside the composer’s machine
selector.
Any manager device signs an explicit denial for the exact request, workspace,
principal and device key; Adea keeps it only when a current manager of the
stored keyring signed it. The relay keeps the decision briefly for the
requester. Automatic enrollment reuses that request while it is retained. A
desktop that verified a denial waits for Retry before asking again. Request
expiry, a failed verification and an unavailable relay carry no denial.

Every manager device keeps the workspace's signed sender keyring in
`<workspace>.keyring.json`, a last-good copy in `<workspace>.keyring.json.bak`, the
head of the newest keyring it accepted in `<workspace>.keyring.json.head.json`
(see the CLI spec, "Manager devices"), and
its content-key versions (no key, only version numbers, rotation time, the revoked
key ids already excluded, and which versions each recipient received) in
`<workspace>.keyring.json.content-keys.json`. Every one of these files, and the
synced-folder state files, is written in full to a temporary file in the same
directory, flushed, and renamed over the old one (`shell/src/durable-file.ts`), so
a crash leaves either the old file or the new one.

The last-good keyring copy is written before the keyring itself, so it is never
older than the file. A keyring file that is damaged or missing falls back to a
copy that still verifies against the pinned genesis key, and the file is restored
from it; with both unusable the genesis machine refuses every keyring round rather
than sign a new first revision. A genesis machine that kept a head signs a first
revision never again: with its keyring files lost it reads the newest one back
from Adea, which must extend the head.

A new content-key version is a random key. A manager recovers each version from
the wraps addressed to its own keyring key, so the versions a manager knows come
from Adea's wraps, checked against the managers' signatures, not from its state
file; a missing or damaged state file is rebuilt from them and never restarts the
versions. A manager starting a version names it (`?creates=<n>`); Adea keeps the
first manager's and answers the next with 409 `RELAY_CONTENT_KEY_VERSION_TAKEN`,
and that manager reads the winner back and wraps it instead; under a version 2
keyring Adea keeps a new version only when it is so named. Each version made under
a version 2 keyring records the keyring revision it was made at
(`createdInRevision`, carried by every wrap of it). A revocation starts a new
version unless the newest one was made at the revocation's revision or later
(`revokedInRevision`; another manager already rotated). Times are compared only for
a version made before version 2 keyrings, against revocations from then, which the
genesis machine alone signed; a backdated revocation time never stops a rotation.
A version is also rotated after 30 days.
The genesis machine re-derives the versions it made from its seed before managers,
up to `derivedThrough`.

Adea checks every wrap before it keeps it, against the keyring it stores: signed by
a device that manages that keyring now, for a live key it lists, sealed to that
key's current encryption key. One wrap that is not refuses the whole publication
with 403 `RELAY_CONTENT_KEY_WRAPS_REFUSED`; the manager records nothing and
publishes again on its next round. So a workspace owner's or admin's sign-in, without
a manager key, can neither replace a member's wrap nor take a version number. Wraps
stored before this check are still handed out, but one that no manager signed takes
no number, and goes at the next publication when it is newer than every real version.
The check runs in the relay's Durable Object, beside the stored keyring.

Cloud API requests from pairing, the keyring, content keys and device sync go
through `shell/src/cloud-fetch.ts`: each credentialed request has a 15-second
deadline (`CLOUD_FETCH_TIMEOUT_MS`) and refuses redirects; a presigned object
transfer, which carries no credential, has a 10-minute deadline. A request that
runs out of time fails like an unreachable server.

The shared `desktop-state/device.key` is minted the same way (a flushed temporary
file linked into place, which never replaces a key another process minted first),
is refused unless it is exactly 32 bytes, and is remembered in memory per path
while the file's identity (device, inode, size, mtime) is unchanged.

## Group conversations and the workspace content key (#388)

Workspace owners and admins ask a group's agents on the workspace's machines. A plain member asks
them on a machine they paired themselves, and on no other (#503). The signed sender keyring carries
that limit as the `own` scope, on the member's browser session and on their machine:

- A session listed with `own` commands only machines whose keyring entry names the same person.
- A machine listed with `own` takes work only from sessions and machines of its own person, so an
  owner's or admin's key does not command it.
- Each machine checks this itself, against the signed keyring, for sealed relay commands
  (`RELAY_SENDER_OTHER_MACHINE`) and for commands over a direct connection. Adea cannot widen it.
- The `content` scope still means reading history only. No machine takes commands from it.

Adea Desktop before 0.172.0 cannot read `own`
(`KEYRING_OWN_SCOPE_MINIMUM_SOFTWARE_VERSION`). While any live machine in the workspace runs an
older version, or an unknown one, a manager lists a member's session with `content` and denies their
machine without asking its person, and the app does not offer the member to connect a computer.
The version is read again just before the new keyring is signed.

A member in a group also adds the model keys of a computer they paired themselves, and picks its
model, because that machine answers only them. The shell checks that Adea lists this machine as
theirs, so signing in on somebody else's computer gives no say over its keys.

A person still approves each session and machine, and the request says what it will be able to do.
Approving `own` never makes a manager. When someone stops being an owner or admin, the next signed
revision limits their browsers and machines to `own`, and they go on without asking. While a live
machine cannot read `own`, those keys are revoked instead: a browser asks again with a new key, but
a machine's key comes from the machine and is never listed again. When a member becomes an owner or
admin, a browser asks again for the wider access; their machine keeps running only their own work.
Someone who leaves the workspace loses all their keys.

Once the keyring holds an `own` entry, an older release could not read it at all. A machine on one
that asks to join waits, still listed and without a prompt, until it is updated.
A member who becomes an owner or admin asks again from the same browser; once a person approves it,
the same key is listed without that limit. A browser whose key was removed asks with a new key,
because a removed key is never listed again.
A direct conversation that becomes a group loses its name, which came from a message the new members
cannot read.

Group message bodies, prompts, answers and a group turn's `lead-context` are
sealed under the same workspace content key versions as every other channel.
There is no per-group key: every workspace member whose session was approved for
the keyring can unwrap every version (fetching one's own wraps needs only
`workspace.read`). A group turn's context is composed and sealed on the
addresser's own session from the history that session already opened, and only
from the sequence every person now in the group reads, because the answer is
posted to all of them; Adea never sees it. A linked external agent's group
history starts at the same sequence. When that sequence cannot be read, no
history is sent.

An agent's host keeps one durable session per direct conversation, and in a
group one per person who asks. A direct conversation that becomes a group
starts new sessions, so what its agent was told before the others joined never
answers them.

A person's newer message in a group withdraws the turns they asked for that have not answered yet, and
cancelling a turn withdraws it too. The asker's open window tells the machine to stop the run, and the
server withholds an answer that still arrives, unless another live request waits for the same run.

What keeps a removed group member out today is the server, not the key:

- Every group read (history, search, replies, addressed-turn replay) is gated
  on the reader's current group admission and join point, plus any history
  sharing grant, and redacts references to messages outside that window.
- Every group write and every group agent turn re-checks the actor's admission
  at decision time, and a late result is published only after the publication
  re-checks (actor admission, the agent's retained grant binding) pass; a result
  that fails them is held, never published.
- Taking a person out of the group ends their live turns there, so nobody keeps seeing them as
  running. The run itself stays theirs, on their own machine.

The limitation: removing someone from a group who stays in the workspace does
not rotate the content key. They keep the key versions they already held, so
sealed bodies they copied before removal stay readable to them, and any sealed
group body they obtain later outside Adea's read gates (a leaked export, a
compromised server) would open with a key they hold. A new content-key version
starts only on a keyring revocation or after 30 days (see "Manager device relay
state" above), and it is wrapped again for every approved recipient still in the
keyring, group or not. Per-group keys, or rotation on group removal, are not
implemented and need their own reviewed design.

## Cloud boundary

The cloud holds `ContentRef` metadata only: identity, digest, policies and
bounded revision metadata, never a body. The local store remains the plaintext
authority and keeps its master key private. There is no cloud replica store:
the legacy `content_replicas` table and its route were removed unused (#1868),
so publishing `adea_e2ee_sync` revisions to the cloud needs a new,
separately reviewed contract. Local-only content continues to report an
explicit unavailable state when its authority is offline.

The synchronized policy was spelled `agent_hq_e2ee_sync` before the product
became Adea. Migration 0080 renamed the Postgres enum label in place, and every
reader still accepts the old spelling (`normalizeContentSynchronizationPolicy`
in `@adea-ai/types`): the content-ref API maps it on input, and the desktop's
`local-content/index.json` maps it on read. Portable export documents
(versions 1 and 2) keep the old spelling as their wire value so older readers
accept new exports; the importer maps it back.

## Guest links of one conversation (adea#409)

A guest link shows someone outside the workspace a snapshot of messages the owner picked. It is a
narrow exception to the boundary above; its threats and the code that stops each are in the
[guest access threat model](./guest-access-threat-model.md). Every route answers 404 unless the
deployment sets `ADEA_GUEST_SHARES=enabled`. Production sets it (`apps/web/wrangler.jsonc` and
`cloudflare.config.ts`) after two internal security reviews of the design and its code (December
2026); unsetting it turns the feature off again. A workspace's owners and admins can also turn
guest links off for their workspace alone (below).

- **Who may share.** A signed-in (not temporary) account that can write the conversation, by the
  same check a message write passes (`authorizeConversationWriteEffect`: the workspace write role
  or a members-only project's editor), in a workspace that is neither archived nor waiting for
  deletion. The owner's writes (create, revoke, decide) must come from this origin or a trusted
  desktop window and, when they carry a body, be JSON.
- **What leaves the device.** The owner's window builds the snapshot (display labels, text and
  times only: no ids, workspace, project, file or machine metadata), seals it with AES-GCM under a
  fresh 256-bit key with associated data `adea-guest-snapshot-v1`, and sends only the ciphertext. A
  snapshot that seals past 400,000 characters is refused in the window, before anything is sent.
  The key stays in that window's storage (`adea.guest-share-keys.v1`, with its share's conversation
  and expiry), and is dropped when the share expires or its conversation's list shows it ended. Octy
  on phones and the web shares the same way, and signing out there drops the keys.
- **The link.** `https://<cloud>/guest#<share id>.<token>.<key>`, or on the guest origin when the
  deployment sets `ADEA_GUEST_ORIGIN` (below). The relay makes the 256-bit
  capability token, answers it once and stores only its SHA-256 (`conversation_guest_shares`,
  migration 0088). Token and key ride in the fragment, so neither reaches a server log, a Referer
  or the relay's history; the page clears the fragment on load and sends `no-referrer`. The page
  answers with its own Content-Security-Policy (scripts from this origin or with the response's
  nonce, fetches to this origin only, `frame-ancestors 'none'`, `base-uri 'none'`,
  `form-action 'none'`) and `X-Frame-Options: DENY`.
- **Guest origin.** With `ADEA_GUEST_ORIGIN` set to a bare `https` origin on a host of its own
  (for example `https://guest.octy.ink`, routed to the same Worker), a create answers that origin
  and the owner's window builds the link on it, but only when it is under the app's own domain
  (`guestLinkOriginFrom`). The app's session cookies are host-only, so that host never receives
  them; the Worker drops any `Cookie` header there, sets none, and answers 404 for everything but
  the guest page, `/api/guest-shares/open`, `/api/guest-shares/feedback`, framework endpoints and
  files (`guestOriginRequest`). Unset, links open on the app's origin as before. On either origin
  the page forgets the kept fragment and its binding as soon as the link answers 404.
- **One browser.** A browser that never opened the link shows "Open shared conversation" first,
  so a link scanner that loads the page binds nothing. The first open binds the share, atomically,
  to the SHA-256 of a secret the guest's browser makes and keeps, and the owner's list shows when
  it was first opened. Any other browser, a forged token, an expired or revoked share, and an owner
  who can no longer read the conversation (or whose workspace is archived or waiting for deletion)
  all get the same 404; refused opens past `GUEST_SHARE_REFUSED_OPENS_MAX` revoke the share. The
  page's minute re-checks are sent as `recheck`: they never bind and are not counted as opens.
- **Limits.** 1 hour, 24 hours or 7 days. At most 5 live links per conversation, 20 live per
  person and 50 live per workspace; at most 30 made per person and 100 per workspace in any 24
  hours, revoked ones included. A create holds the workspace row and the owner's membership
  `FOR SHARE`, so an archive, a deletion request or a removal racing it either waits and then
  revokes the new link or wins and refuses the create; the counts and the insert run under the
  workspace's and then the owner's advisory lock, so concurrent creates cannot pass a cap together.
  The unauthenticated `/api/guest-shares/*` routes allow 30 calls a minute per address, an IPv6
  address counted by its /64 (the Workers rate-limit binding `GUEST_SHARE_LIMITER`, keyed by a
  digest of the address; this isolate's own count where the binding is absent or fails), answering
  429 past it.
- **Lifetime and revoke.** Revoke drops the stored ciphertext and the waiting suggestions at once;
  archiving the workspace, asking to delete it, and removing the owner from it revoke the owner's
  links there, and deleting the owner's account revokes all of them. The guest page re-checks every
  minute while it shows, so it stops showing within a minute. What the guest already read or
  copied cannot be recalled, and the owner's dialog says so.
- **Expiry and retention.** The Worker's hourly cron (`17 * * * *`, production only) sweeps a
  bounded batch at a time until a batch comes back short, and the owner's list sweeps one batch
  too: it drops expired ciphertext, the suggestions of ended shares and the ones the owner already
  decided, and deletes share rows 30 days after they ended
  (`GUEST_SHARE_RETENTION_MS`). A guest's open of an expired share drops that share's ciphertext
  itself.
- **Suggestions.** Only when the owner allowed them, from the bound browser, while the owner still
  reads the conversation, sealed with the same key under `adea-guest-feedback-v1`, at most 10
  waiting. They sit in `conversation_guest_feedback` until the owner uses (a draft in their
  composer, unsent, quoted under "Guest suggestion, from outside the workspace:" so the message it
  becomes shows a guest wrote it) or dismisses them; listing and deciding re-check that the owner
  still reads the conversation. A guest never sends to the conversation or to an agent.
- **Workspace switch and audit.** A workspace's owners and admins see Settings › Workspace ›
  General › Guest links (`GET`/`POST /api/v1/workspaces/:id/guest-share-policy`; anyone else
  gets 404). Turning links off (`workspace_guest_share_policies`, migration 0090; no row means on)
  revokes every live link in the workspace and drops their suggestions in one transaction that
  holds the workspace row `FOR UPDATE`, so a create racing it waits and is refused; until it is
  turned on again, creates answer 403 `guest_shares_disabled`, the conversation offers no sharing
  and every guest call answers 404. Turning it on revives no link. The audit trail
  (`conversation_guest_share_events`) records each link made, first opened, revoked (by its owner,
  an admin's switch, or a workspace or account change) and closed by refused opens, and each
  switch, with ids, the people involved and a time only; it outlives the share's row and the sweep
  drops it after 90 days (`GUEST_SHARE_EVENT_RETENTION_MS`).
- **No events.** Guest shares write no workspace events; the owner reads their list on demand.

## Who may call it

This section describes the target contract, subject to the current limits above.

Two independent checks, both required:

1. **Trusted window**: the call must come from the app's own window. In the
   Electrobun shell this is the M10 channel gate
   (`apps/desktop/shell/src/dev-runtime/channel/`): the window authenticates
   with a single-use launch bootstrap at `dev.runtime.handshake.v1` and signs
   every request, so loopback presence, a rebinding host, or a cross-origin
   page never reaches a handler. A pop-out window (adea#404) is one of the
   app's own windows: each of its document loads gets a single-use bootstrap
   of its own, and every window shares the one shell workspace scope (see
   [desktop authentication](./desktop-auth.md#pop-out-windows-adea404)).
2. **Authorized workspace**: the renderer first calls
   `local_content_authorize_workspace` with the workspace ID that bootstrap just
   authorized. The store holds a single active workspace: authorizing another
   clears the previous one, and every other command re-checks membership.

Content identifiers are canonical ids, never paths: every command that turns
an id into a filename validates it against the minted id shapes (128-bit hex
or canonical UUID) first, so a hostile `contentId` is rejected instead of
resolving outside the content directory.

Inputs are bounded: 2 MiB of plaintext per record, UUID validation everywhere,
parameterized SQL, and bounded search results. Returned errors are generic and
carry no plaintext, key material, or cryptographic detail.

## Health

This section describes the target contract, subject to the current limits above.

`LocalContentState::store_health()` is the single answer to "is the store
usable": an open repository whose key is readable. The `local_content_health`
command reports it for an authorized workspace, and the capability snapshot
reports the same flag as the `localContent` capability, so the two views cannot
disagree.

## Pinned by

The Rust tests below describe historical evidence for the target contract.
Current shell channel and command-boundary tests cover their stated boundaries;
they do not establish the missing SQLite, workspace, health, or rotation behavior.

- `local_content.rs` unit tests: ciphertext-at-rest with cross-workspace and
  AAD substitution attempts, workspace scoping, search bounds and no plaintext
  index, idempotent create, revision-checked update and tombstone, resumable
  rotation with key retirement, error messages that do not echo plaintext.
- `window_trust.rs` unit tests: packaged, lookalike, and navigated origins.
  (The Electrobun lane's equivalent lives in
  `apps/desktop/tests/shell-channel.test.ts`: origin/rebinding refusals,
  bootstrap single use, and content-id traversal rejection.)
- `scripts/checks/desktop-ipc-boundary.test.ts`: the `local_content_*` and `memory_*`
  command surface, its grant, and the client's calls.
- `apps/desktop/tests/workspace-memory-store.test.ts`: encrypted round trip,
  cross-workspace refusal (including a re-labelled record failing
  authentication), revision checks, bounds, the proposal lifecycle, the
  injection switch, and the authorized-workspace gate on every `memory_*`
  command.
- `apps/desktop/tests/workspace-memory-launch.test.ts`: launch injection and
  `dev.memory.propose` over the real channel gate (see dev-runtime.md).

### Workspace deletion cleanup

The shell's `workspace-local-data.ts` verifies ownership before deleting indexed
`local-content/<id>.sealed` ciphertext and workspace memory records. Memory
records authenticate their workspace-bound AES-GCM associated data before purge;
malformed ownership, symlinks, an unreadable record or another device/account scope
for the same workspace refuses cleanup. The memory injection override is removed.
Ciphertext is unlinked before its index entry so interrupted cleanup can retry.
The signed-window cleanup protocol persists completed phases and never reports an
unknown filesystem state as complete. Deletion fences also check the stored owner
of legacy content read/update/delete commands, so a forged renderer workspace ID
cannot bypass a pending or completed deletion fence. Account-wide keys and other
workspace content are retained.

The persistent personal workspace is excluded from deletion proof and preparation; its memory and local content remain after renaming or changing settings. Additional-workspace cleanup preserves all personal and sibling scope data.

Active permanent workspace deletion is blocked until the server can verify native
cleanup completion. A prepare/pending timestamp never authorizes local ciphertext
or memory removal. Native recovery cleanup requires fresh proof that a historical
cloud root is already deleted; interrupted pending/restart/retry retains local data.

## Local project conversation ownership

The local conversation SQLite store adds `project_channel_bindings` without
rewriting legacy direct chats or sealed bodies. Each new project chat binds to
the native account/workspace/runtime-node triple plus project id. The first
project conversation fixes that project's local conversation owner; another
triple cannot adopt it even with the same workspace id. Native admission checks
eligibility, cleanup state and the full current scope after awaits. All project
chat projections and mutations check that binding and the retained active project
metadata. Project archive/delete hides these chats without deleting their
content; restoring the same project restores its existing primary chat.

Message encryption and device-derived content keys are unchanged. Project chats
do not acquire lead-turn execution rights or support sharing through this local
adapter. Existing direct-chat ownership behavior is outside this change.

Project content bridge reads also resolve each retained message's channel binding.
Before returning plaintext after async decryption, they repeat native eligibility
admission and recheck the original scope, cleanup fence and project lifecycle. An
optimistic message that becomes project-owned during crypto fails closed and must
retry under its new binding. Retained ciphertext alone grants no later access.

## External messaging conversations (#408)

The shell reads the paired account's private Telegram chat over the official Bot API. The
OS keychain holds the bot token. SQLite holds the binding, delivery metadata and sealed
conversation bodies. A one-time pairing link binds the bot, Telegram sender and chat to
one owned agent in the device workspace. The connector sends only plain-text replies to
that binding. It checks read and post consent separately. It expires updates after one
hour, ignores attachments and group messages, and retains an in-flight send receipt
before calling Telegram. An ambiguous send is reported and is never retried automatically.

A connection has its own durable Pi session. Messaging intents use a reserved scope and
conversation namespace, admitted only by a Pi host that advertises the message-only
capability. They omit agent memory and carry the instructions and enabled skills of the
agent's profile, because only the paired person sees the replies. The Pi host omits
retrieved context and host tools. Each turn uses the existing model and budget authority.
Removing the binding prevents new admission and withholds replies still in flight.

While `roamTurns` is on, a new connection's conversation runs in this computer's Pi Roam instead,
with the model new Roam chats start with. Its session is closed before each message: it takes
nothing from the workspace but that model's provider, it is private, and it gets no memory server,
so its agent has no tools and no other session's agent can read it or write to it. If Roam shows
that anything else still applies there, nothing is sent and the turn fails. A connection stays on
the engine its conversation began on. One whose agent has its own model begins on the Pi host,
as does every one in a workspace that pays for its Roam chats: Roam answers chat apps only on
the person's own keys.

A signed-in workspace's agents can be reached the same way from a desktop in it (#493). The
connection belongs to that account in that workspace. Its bot token, delivery metadata and
conversation stay on the computer that made it and never reach the hosted service, so the
conversation does not appear in the workspace. The shell runs its turns on this computer's
Pi host while the host is paired by the current session, sealed with the workspace content
key that device was given. Adea's agent list, read as the signed-in person, decides whether
the agent may still answer; a connection of an archived or deleted agent is removed.
Signing out, or changing account or workspace, stops the connections at once, and another
account neither sees nor can use them. The device workspace's connections stop while a
signed-in workspace is in use and resume after it. One bot has one owner on a computer.

## External agents in signed-in workspaces (#387)

A Grok Bot or OpenAI dot linked on a desktop can be a named agent of a signed-in workspace.
`external_agent_bindings` (migration 0089) ties one workspace agent to one of the person's
relay links: one agent per link, deleted with the agent, the workspace or the link. The agent
row is pinned to the device lead profile and takes no lead turns. Agent reads project
`external` for it (`provider`, the link's `state`, `webhookSet`, `sharedContext`, `groups`, and
`ownerUserId`, whose account it answers on).

- `POST /api/v1/workspaces/:ws/external-agent-bindings` `{connectionId, name}` needs
  `workspace.update`, and the caller must own the link, unrevoked and not bound yet.
  It answers 201 `{agent}`, 404 `not_found` or 409 `already_bound`.
- `POST .../external-agent-bindings/:agentId/setup` `{}` needs membership and the link's
  owner. It answers 200 `{agent}`.
- `POST .../channels/:ch/external-replies` `{agentId, replyId, id, bodySealed}` passes the
  message write check. The caller must own the bound, unrevoked link, and the channel must
  be that agent's `direct_agent` chat or a group that asked it (below). The body must be sealed as `body` for message `id`.
  The message is written as the agent under idempotency key
  `external-reply:<connectionId>:<replyId>`. It answers 201 `{message}`. A repeated reply id
  answers 200 with the message first written, even when the desktop sealed it again under
  another id.

Text never reaches the server readable. The linking desktop's renderer holds the workspace
content key. It opens the person's sealed messages and hands their text to the shell, which
delivers it to the provider as in signed-out mode. The reply comes back through the relay,
sealed to that device. The renderer seals it under the workspace content key and posts it.
The shell then acknowledges the relay, so a restart before the post loses nothing.

### A group's other agents (#506)

A machine takes one turn per message id, and the message that asked is the lead's. So the asker's
session seals the message's prompt again, under a fresh id, for each other agent it asks, and sends
that seal with the address request (`promptSealed`). Adea never opens it. The turn runs on the
machine under that id, and its answer and events are sealed to it.

- **Who answers.** The workspace's lead, and any active agent of the same workspace that is outside
  a project and has the profile every machine runs. An agent of another workspace, one filed in a
  project, or one with another profile stays silent, and the group says why. Another workspace's lead
  in the group does not stop this workspace's lead from answering.
- **Same authority.** The asker, their admission, the agent's enlistment, the audience and the
  group's version are proved for each step exactly as for the lead's turn. A request without the
  second seal keeps its claim and starts nothing.
- **Separate sessions.** Each agent keeps its own session per person who asks, apart from the lead's.
- **Removal.** Deleting the message deletes the seals made from it.

### In a group (#388)

A linked agent can be one of a group's agents, and answers beside the group's lead. It never takes
a lead turn: its addressed turn goes from `claimed` to `dispatching` with no intent, and turn reads
add `external` (`delivery`, `failureCode`, `late`) from the relay's own record of the delivery.

- **Who can ask.** Only the person who linked it, because it answers on their account and with its
  one memory. Anyone else's address request reads `unavailable`, and a direct claim is refused with
  403 `turn_external_not_owner`. Being in the group, or managing the workspace, does not change it.
- **What the provider receives.** The owner's desktop reads the group's turns and hands over the
  message that asked the agent with up to 20 earlier messages the owner can read, the group's title
  and its agents' names. The owner reads "Person" and other people read "Coworker". A group is its
  own `conv_` reference per agent, so none of the agent's direct chats is ever in it. The provider
  keeps one memory across chats, which the group header says.
- **What is posted.** `external-replies` accepts one answer per turn, as a reply to the message that
  asked. It refuses with 409 `turn_ended` once the turn was cancelled or answered, or once the
  agent's grant is not the one the turn was claimed under; a person no longer in the group is
  refused with 404. The desktop then drops the answer. Nothing an agent posts asks another agent.
- **Steering.** A newer message does not withdraw the turn, because a message handed to a provider
  cannot be taken back. Cancelling the turn keeps a later answer out of the group.

### A group of this computer on Pi Roam (#460)

With `roamTurns` on (off by default), a group kept on this computer answers from Pi Roam, here or on
the paired machine an agent is set to run on. Each agent has a Roam session of its own on each
machine, and Roam knows nothing of the group, so the order and the shared
context are kept here (`local-agent/roam-group.ts`).

- **Order.** The agents one message addresses answer in the order it names them, each reading the
  answers before its own. One that fails, is refused or is stopped is passed over. After ten minutes
  the rest answer side by side. One agent takes its turns one at a time, and different messages to
  different agents run side by side. A waiting turn goes on by itself, also with no window open and
  after a restart.
- **Context.** A turn's prompt holds the group and what its agent has not read there yet. What a
  stopped or failed turn was told is told again, since it may never have arrived.
- **Stopping.** `POST channels/:ch/turns/:id/cancel` stops one agent, and the next one goes on.
  `POST channels/:ch/turns/cancel` stops the whole group. A stopped turn is never sent afterwards.
- **Members.** Such a group has one person, its owner. Members' limits belong to signed-in groups,
  below.

Tests: `tests/roam-group.test.ts`.

### A signed-in group on Pi Roam (#460)

The window seals every step of a signed-in turn to the machine through Adea's relay, and Adea takes
only answers that machine signed. With `roamTurns` on, the desktop app opens an envelope before the Pi
host gets it and answers the steps of a turn that runs in Roam, signed as the same machine
(`pi-device/roam-relay.ts`). The window, the server and the database are unchanged. Every other
envelope goes to the Pi host as it came. With the setting off, and no such turn kept, nothing is
opened.

- **Which turns.** Those of a group. The text the window seals beside the prompt says who is in it.
  What does not read exactly like it goes to the Pi host, as do direct chats and turns with a chosen
  model.
- **With other people, agents only answer.** A group with other people, one somebody else asks in, and
  every group of a shared workspace runs in a closed session (`local-agent/roam-closed-session.ts`):
  no tools, files, memory or other chats, checked again before each message. Nothing is sent when it
  can't be closed. The keys and the model are this computer's owner's, also when another admin asks.
  Each asker has a session of their own. A conversation that was closed once stays closed, and an open
  one that gets another person goes on in a new session, which knows nothing of the one before.
- **A shared workspace.** Roam then runs the place of the owner's personal workspace, once that was
  set up here, for closed sessions only (`closed` in `pi-device/roam-owner.ts`). The window, phones
  and backups see no Roam there. A workspace that pays keeps its groups on the Pi host.
- **One engine for each conversation.** Where the agent has answered on the Pi host before, the
  conversation stays there. One that leaves Roam because the setting was turned off stays with
  the Pi host too. A turn that already runs in Roam is still answered from
  there.
- **Checks.** The same as the Pi host's: the newest keyring this machine verified, an envelope runs
  once, a sender starts turns only as themselves, an events page is read only by the message whose
  turn it is, and an intent has an age limit.
- **Order.** The agents answer side by side, as on the Pi host: the window writes what each one reads
  before it starts.
- **Whose turn.** Only its asker can read or stop it. The group's people can follow the answer of a
  closed one by its message, as on the Pi host.
- **Not yet.** Following up a running turn.

Tests: `tests/roam-relay.test.ts`, which runs the window's own client on one side and Adea's own checks
on the other.

## Device-local Home backup

Home backup is admitted by the native Home workspace scope and rechecks that
scope before returning an export or committing a restore. The backup carries a
passphrase-encrypted projection. The destination validates and reseals it for
the destination profile and commits the Home records in one transaction. Project
channel bindings are reminted for the destination scope. Repository authority
requires a new local grant. Restored lead turns are read-only.

A Home of at most 10,000 rows per list and 4 MiB of text is written as format
version 1. A larger one, up to 100,000 rows and 64 MiB of text, is compressed
and written as version 2, which older apps refuse as too new. A backup file
holds at most 32 MiB. The app sends it to the shell in parts, because one
control request holds 256 KiB.

## Encrypted synced-folder change detection

The coordinating manager device (the first manager the keyring lists) may
register encrypted sync checkpoints and rewrap heads; the others leave it to it.
A device folds the log under the authority of every current manager and every
former manager whose entry is still live, so a checkpoint or wrap a since-demoted
manager wrote keeps opening. It may register them only when
`ADEA_SYNC_CHECKPOINTS=on` and `ADEA_SYNC_CHECKPOINT_READER_VERSION` names the
first released version known to adopt them. Versions through 0.139.0 predate
the reader. Every unrevoked device must report a valid version at or above the
configured version; missing, malformed, or older versions close the gate. The
gate is checked again before a pending checkpoint is appended or registered,
including after a restart. A device acknowledges a checkpoint or log cursor
only after its state is durably saved. Leave the reader version unset until a
release containing the reader has shipped.
The version check is not an atomic enrollment fence: rollout must prevent
older readers from being paired while checkpoint writing is enabled.
Sync-object downloads reject a declared size beyond the protocol maximum and
stop reading if the body exceeds its declared size. A checkpoint part's
declared sealed size must also match its signed plaintext size before the
object store is contacted.
Checkpoint adoption records pending local removals with the advanced cursor, so
a restart completes them before the next pull. A file edited before recovery or
before its removal batch flushes is retained as a local edit and sent again.
A file whose item another machine deleted is noted as being removed (`removing` in
the state file) before it goes. After a crash in between, the missing file is that
removal, never a delete by the person, which would also replace an edit of theirs
still to come back as a conflict copy.
Conditional checkpoint removal keeps a local recovery copy instead of unlinking
the file. Each removal is moved into `.adea-sync-recovery/<id>/content/` under
the synced folder, with its original relative path in `original-path.json`.
The directory is excluded from sync and automatic temporary-file cleanup. Its
copies remain until the user manually removes them; they consume local space and
may contain sensitive plaintext. The recovery record is flushed before the move,
and the directories are flushed where the platform supports it. A raced edit is
retained; when a changed identity, size or modification time is observed and
its original name is free, it is also linked back for the next sync.
An editor holding an open descriptor can keep writing to the recovery copy even
after the move. Directory flushes remain best effort on filesystems that do not
support them; this is not a power-loss guarantee on those filesystems.

The durable sync outbox counts a replayed change once only after its replacement
row exists. A replay marker without that row means replay preparation stopped;
the original stays visible as pending or refused until recovery queues the
replacement. Only the server's append answer marks the original landed.
Explicitly dismissing a refused replay removes it and its linked originals in
one outbox transaction, including earlier replay generations. A restart must
not recreate a dismissed change or remove unrelated queued writes. Automatic
cleanup after a newer change lands or supersedes a refusal removes the same
linked originals, so older content cannot return as a new replay.

The Pi synced folder keeps its existing pairing, workspace key and signed/encrypted
sync-client authority. Native recursive watching is a latency hint, not a reliable
journal. The desktop also reconciles local metadata independently of native event
delivery, without changing the 60-second periodic remote pull cadence.

The reconciler reads no file bodies and makes no network requests. Each complete
snapshot records accepted relative file paths and local device/inode, mode, size,
nanosecond mtime and ctime facts. It preserves the sync path/noise exclusions and
rejects symbolic-link traversal, replaced directory identities, and a changed root
identity. Partial, failed or over-limit traversals never become empty/clean snapshots.
The sync engine remains the sole authority for interpreting changes and publishing
sealed content; the observer only requests the existing serialized sync round.
The sync round's own `scanFolder` likewise fails on missing or unreadable
root/nested directories instead of silently omitting them: `pushLocal` obtains a
complete listing before publishing any local puts or deletions. A read failure
therefore preserves remote versions and recorded local file identities for retry;
it is not evidence that files were deleted. Native-only and periodic rounds use
the same guard.

`scanFolder` walks the folder with the asynchronous filesystem calls, a batch of
64 stats at a time, so a large folder does not block the desktop's main thread
for the length of the walk. The engine writes its state file only when its
content changed: once at the end of each step of a round, and between the
network writes of a step at most once per second (`PI_SYNC_CHECKPOINT_MS`). A
crash inside that second loses only `sent` markers, which the next pull restores
by adopting the landed write's file. An untouched conflict copy is recognised by
its recorded stat identity before its bytes are read and hashed again.

A version pulled from another machine replaces only the file the round looked at.
A download can take minutes, so each write and removal checks the file's stat
identity again right before it happens; a file a person changed or made since
stays, and is sent beside the version that arrived. A change is sent as based on
the version its file came from (`made` in the state file) while a newer version
is known but not in the folder yet, for example after a failed download: the
version nobody on this machine saw is then kept as a conflict, never replaced.

The synced folder carries a mark: a random id in `.adea-sync-folder/.adea-sync-id`,
kept in the state file too. No scan enters that directory, so it is never synced,
listed or carried by a folder bundle. A folder without the mark and with recorded
files missing is the empty place of a drive that is not connected, or a network
drive that lists nothing: the round fails with `SYNC_FOLDER_MISSING`, the status is
`folder_missing`, and nothing is written there, sent or read as deleted. The mark is
checked when a round starts, after the pull, after the folder was listed, and before
and after files are put in place, so a drive pulled out during a round stops it too;
the next round goes on from the state saved before that. A folder that is not there
at all pauses the same way when it was on another drive than what is left of its
path; one the person deleted is filled again at the next start.
A person who deletes every file leaves the mark, so that stays a delete everywhere.
A mark removed while all the files are there is made again. Without a known mark (the
first start after an update, or a folder that cannot be written to), sync pauses when
every recorded file is gone, and no mark is written there. Choosing the same folder
again in Settings while it is missing fills it from the log and deletes nothing.

Resource limits are in `PI_RECONCILE_LIMITS`: one traversal at a time, one open
directory handle with a 32-entry buffer, a yield every 128 entries, and a hard
10,000-entry budget including ignored entries. The next scan starts one second
AFTER completion, not on an overlapping interval. Slow filesystem calls cannot be
interrupted, but cancellation is checked between awaits and late results cannot
schedule work after Stop. Traversal failures retain the previous complete baseline,
log a code only (`SYNC_RECONCILE_LIMIT`, `SYNC_RECONCILE_UNAVAILABLE`, or
`SYNC_RECONCILE_ROOT_CHANGED`), and retry after 60 seconds. Over-limit or unavailable
trees therefore retain ordinary native/periodic behavior, not a promise of rapid
reconciliation. No path, signature or file content is logged.

A first complete snapshot requests one reconciliation to close startup races.
Subsequent identical snapshots request no sync. With reconciliation enabled,
native callbacks are hints for the next bounded metadata scan, not direct cloud
requests: a late callback for an already-reconciled edit is quiet. Hints arriving
during a scan remain pending for its successor; they never start overlapping or
faster scans. If the scan fails or exceeds its cap, a pending native hint still
requests the existing coalesced sync. Native events during scanner error backoff
also retain that fallback without shortening the 60-second scanner retry delay.
If reconciler initialization fails, native watching still uses its original
coalesced path. With reconciliation explicitly disabled, that native-only path
is also unchanged.
Changed snapshots and unverifiable native hints share the existing two-second
coalescing window, anchored to the FIRST event so continuous writes cannot
postpone syncing indefinitely. Events during a round queue
one trailing round; rounds never overlap. For a small accessible folder, missing
native delivery is normally detected in one scan interval plus traversal and the
coalescing window. This is not a hard network-completion guarantee or a repair of
native event delivery.

The engine persists the same metadata identity only in its existing owner-only local
state, never in the wire payload. A changed identity triggers content hashing even
when size and mtime match, so same-size atomic replacements with preserved mtime are
not missed. Older state without identity is verified and upgraded on the next round
without generating a duplicate remote version. Edits that preserve every observed
metadata field remain outside a metadata-only detector's guarantee.

`pi-sync-reconcile.test.ts` covers traversal limits, identity, exclusions, cancellation,
error backoff and sustained coalescing. `pi-device-sync.test.ts` separately covers
production-default and disabled-native reconciliation, quiet trees, Stop, legacy
state and same-mtime replacement. Its existing native-only acceptance explicitly
disables reconciliation, with its original deadline and assertions unchanged: a
fallback pass is not native qualification. Git status watcher limits and native
qualification are unchanged by this Pi-only resilience change.
