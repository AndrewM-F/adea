# Spec: desktop authentication

The native shell's half of the desktop sign-in handoff: what it accepts, what it
stores, and what it refuses. The cloud half (endpoints, the auth service, digest
storage) lives in [Authentication boundary](https://adea.dev/docs/reference/adea/authentication/); this page is
the contract to read before touching the desktop flows in
`packages/auth/src/desktop.ts`, the shell command family in
`apps/desktop/shell/src/commands.ts`, or the client runtime in
`apps/web/src/lib/desktop-runtime.ts`.

[ADR 0011](https://adea.dev/docs/decisions/adea/adr-043-unified-workspace-projects/) adds the
membership-checked device workspace scope for the Dev runtime (see
[Device workspace scope](#device-workspace-scope)). It does not change the
sign-in handoff below.

> **Implementation note (2026-09-13):** the desktop shell is Electrobun (Bun;
> the system webview on macOS, CEF on Windows and Linux); see [ADR 0006](https://adea.dev/docs/decisions/adea/adr-038-browser-lanes-and-desktop-shell/).
> The shell implements the
> auth command family in `apps/desktop/shell/src/commands.ts`
> (`desktop_auth_start` opens the URL in the system browser;
> `desktop_auth_take_callback` is a single read-and-clear). The single web UI
> runs in the shell through `apps/web/src/lib/desktop-runtime.ts` and
> `apps/web/src/components/desktop-workspace-entry.tsx`; the shell serves the
> web app's SPA build on loopback
> (`apps/desktop/scripts/client.ts` → `apps/web/dist-desktop/client`), and
> the client's in-app cloud calls ride the shell's same-origin `/api` proxy
> (`apps/desktop/shell/src/cloud-proxy.ts`). The packaged `adea://auth/callback`
> receiver is carried by the shell
> (`apps/desktop/shell/src/auth-callback.ts` validates and queues the callback;
> `apps/desktop/shell/src/auth-callback-channel.ts` subscribes to Electrobun's
> `open-url` event), and the scheme is declared for packaging in
> `apps/desktop/shell/electrobun.config.ts` (`app.urlSchemes`). That
> declaration reaches the built bundle: the generated macOS app carries
> `CFBundleURLTypes` → `CFBundleURLSchemes` = `adea` in its
> `Contents/Info.plist` (pinned by
> `apps/desktop/tests/packaged-scheme-target.test.ts`). Making macOS hand a
> callback to an INSTALLED app still belongs to the signed packaging/release
> lane; the shell carries the source configuration, the receiver, and the
> bundle's registration entry, not the live registration.

## Current storage boundary

The Electrobun command registry keeps the user session, pending authorization
attempt, and temporary workspace credential in the operating-system credential
store under the service `com.adea.desktop`, through
`apps/desktop/shell/src/desktop-auth-store.ts`. macOS uses `/usr/bin/security`;
Linux and Windows use the Secret Service and Credential Manager through
Bun.secrets, under the same service and account names. An unavailable, locked,
or denied store fails closed and a file is never a fallback. A locked Secret
Service answers a read as if nothing was there, so a start that finds it locked treats every
credential port as unavailable, and a key is only generated once a throwaway item could be stored
and the slot still reads empty. Values written before this adapter
(`desktop-state/{session,auth-attempt,temporary-workspace}.sealed`, AES-256-GCM
under the local `device.key`) are migrated on first read: the legacy value is
decrypted, validated, written to the OS store, read back for exact equality, and
only then retired, so any failure leaves the legacy value intact. Local content
and workspace memory still use the shared `device.key` file (see
[Local content](./local-content.md)); the Dev Runtime credential vault is
separate.

The installed-app acceptance profile is separate from the user's sign-in
state: only acceptance mode selects a named native WKWebView partition, and
that mode does not copy or alter Keychain credentials. See
[Installed-app native profile isolation](./installed-app-native-isolation.md)
for the platform gate and evidence limits.

`local_content_rotate_key` fails closed with `local_content_rotation_unavailable`.
It leaves the shared key and saved values unchanged because recoverable key
migration is not yet implemented. This refusal is not evidence of safe credential
or content rotation. The shell's callback receiver routes an OS-delivered
`adea://auth/callback` into the handoff; the bundle's `adea` scheme entry is
pinned, but live URL-scheme delivery to an installed app still belongs to the
signed packaging/release lane. Cloud broker and client validation tests do not
establish either native storage protection or packaged callback registration;
the packaged scheme entry and the bundle's recorded build target are pinned
separately, by `apps/desktop/tests/packaged-scheme-target.test.ts`.

**Changelog discipline:** a change to the behaviour described here lands in the
same commit as the update to this page (see `../../CONTRIBUTING.md`).

## Device-local identity (guest mode)

Launch first reads `desktop_identity_startup_scope` and opens the shell's
already-authorized guest/device workspace without hosted guest provisioning or a
network membership refresh. This read does not clear an existing device selection,
so a still-authorized legacy guest workspace retains its project/session scope.
The local Agent adapter also serves the workspace/lead summary, preventing
onboarding from waiting on a hosted `getWorkspace` request. Local conversation
storage and identity survive a restart independently of Adea credentials. This
local admission precedes loading or refreshing a saved Adea login. A successful
local launch leaves saved credentials untouched and does not switch the active
workspace when a delayed cloud refresh completes. Explicit sign-in remains
available. If local admission is refused, the existing session restore flow runs;
stale startup completions cannot override an authorization callback or newer
workspace request.

This is not a migration of expired cloud-scoped data: existing membership expiry
and paired-cloud binding rules remain enforced. A paired cloud scope stays on its
existing flow. Hosted-only services are not made local by this startup change.

The unactivated Roam read-only pilot composition reuses this same desktop
scope authority. Only the verified local launch owner's exact scope passes
`assertCommandScope` and `assertLocalNodeEligible`; a paired cloud binding
is refused rather than falling through to a cloud request. The profile-isolated
native sign-in slot binds the actual native person's sign-in to that scope and
instance, with a launch-generation and identity-transition fence around
in-flight reads and handoffs. The verified host-owner composition additionally
re-observes the selected instance at eligibility boundaries before native reads
and after native replies or durable handoff writes, failing closed when the
owner is unavailable or the observation no longer matches the launch. This
does not start a Roam host, expose a renderer sign-in command or grant Control
Plane execution authority. The profile's owner-private `roam-identity/handoff-v1.json`
contains only a non-secret attempt identifier and its pending/committed/cleared
state. The pending marker precedes an OS slot write, and the committed marker
follows live ownership, scope and durable credential readback checks. An
unmarked, mismatched or pending credential is refused, even on a new process;
clearing the marker precedes local credential removal. Marker loss or corruption
requires explicit fresh sign-in. No credential, person, scope or host is stored
in the file, and a committed marker never replaces same-link identity proof.
The marker is a restart admission fence, not a transaction spanning the OS
store and filesystem. Real OS keychain interruption/recovery qualification and
Windows owner-ACL support remain separate gates; no production activation.

The opt-in desktop read-pilot composer validates the packaged companion and
refreshes the exact selected host before opening the profile's native sign-in
slot. A trusted backend handoff and explicit workspace association each
present the same selected-host snapshot observed when the operation began.
The association is volatile and tests the released SDK's same-link native
role discovery through a visible session row; an empty list cannot establish
workspace access. Routes stay unavailable until this proof succeeds. The
mapping cannot move to a different product scope, instance, launch generation
or port; observed eligibility/owner changes retire it. A reconnect to the same
launch re-verifies native identity and live read authority. A restart requires
explicit re-association. A single in-flight slot spans
mapping transitions; refused or stale reads cannot reach legacy or cloud
routes. No renderer handoff, automatic workspace association or ordinary
desktop startup registration is provided by this composition.

The signed-out desktop's project metadata routes are served locally by
`local-agent/projects.ts`. Names, icons, source kind, ordering and lifecycle are
stored in workspace-keyed SQLite rows. Existing Core-only bindings seed missing
metadata under their original ids; explicit metadata and tombstones are never
overwritten. Core still owns the repository binding
and sessions under the same project id. The native adapter admits only the
shell's current guest/device workspace, checks local eligibility and the cleanup
fence, and rechecks scope after asynchronous admission. A renderer registration
alone grants nothing. Paired cloud scopes, expired device memberships and other
workspace ids fail closed. Unknown project operations do not fall through to a
hosted service. This does not migrate hosted project metadata, implement sharing
or task storage, or change Core's session/harness ownership.

Project conversations are stored locally alongside the project metadata. Listing
channels creates a single primary chat per active local project; explicit topics
are idempotent and retain sealed messages across restart. New project chats carry
an immutable account/workspace/runtime-node binding. Native admission and the
current full scope gate every project-chat read, search result, read state and
mutation; a different owner cannot adopt a retained project chat. Expired, paired
cloud, cleanup-paused and retired project scopes fail closed. Existing direct
conversation rows are not migrated or erased. Unsupported project chat operations
return a local refusal rather than falling through to the network. This adds no
lead-turn or Core execution authority: project chats retain the existing product
conversation contract, while Pi lead conversations remain direct-agent chats.

Sign-in is an upgrade, never a gate. The shell mints a durable device-local
identity on first boot — a guest scope triple (account, workspace, runtime
node) of random UUIDs persisted owner-only at `dev-runtime/identity/local.json`
in the shell data directory — and every Dev Runtime command authorizes against
it when no cloud binding exists. The identity is created by the shell, never
asserted by the renderer, so the "renderer never self-asserts a scope" rule
holds with no account in the picture; a command naming any other scope is
refused `channel_unauthorized` exactly as before. The guest scope is never
rotated or deleted: projects, sessions, worktrees, and history keyed to it
survive restarts and every sign-in/sign-out cycle. `local-copy.json` beside it
holds the same record and stands in when `local.json` is damaged. A damaged
binding, membership or selection file is set aside (`.corrupt-<time>`) and the
shell starts without it; the next selection proves it again.

Because everything local is keyed to it, the shell keeps a second copy in
`dev-runtime/identity/local-copy.json`. When `local.json` is damaged or missing,
the same identity is restored from the copy and the damaged file is kept aside.

Cloud sign-in supersedes the guest scope until sign-out. `desktop_identity_bind`
keeps its full cloud verification (credential liveness, workspace membership,
node pairing); a successful bind notifies the composition, which revokes every
channel minted under the guest scope. Sign-out (`desktop_identity_unbind`)
drops the cloud binding, revokes its channels, and returns to the SAME
device-local scope — the signed-out surface is alive, not stranded.
`ensureNodeEligible` re-proves against the cloud only while a cloud binding is
active; the device-local node is the shell's own machine, where the shell is
the eligibility authority.

`desktop_identity_scope` therefore always answers with the active scope, and
`identityKind()` reports `guest` or `cloud` — surfaces read that to keep
sign-in an optional entry point for features that genuinely require an account
(remote linking, mobile companion), not a first-run wall.

#### Signed-out work follows a sign-in

Projects and sessions made signed out belong to the person, so signing in moves
them into the account's own workspace (`dev-runtime/carry-over.ts`). The
destination is always the workspace the account server names as the person's
personal one, also while a shared workspace is open: signed-out work is never
put where others can see it. A temporary workspace credential, a paired cloud
binding and a client-only app carry nothing.

- **When.** While the host is composed for a scope: the one before it is
  retired by then, and nothing else writes the records. Selecting the workspace
  that is already active composes the host again when signed-out work waits, so
  an account that was signed in before this existed gets its work too.
- **What.** Project bindings, sessions with their history, archive and groups,
  folder permissions, repositories, worktrees and leases, project folders,
  synced folders, project actions, runs and their events, waiting messages,
  saved credentials and session browser sign-ins. Only `workspaceId` changes;
  the local account and node stay, and so do all ids, checkouts and running
  terminals. Herdr Core's labels are rewritten when the new host adopts a
  terminal. Signed-out Home chats, tasks and workspace memory stay signed out,
  and a project whose Home chat or tasks hold something stays listed there too.
- **Same folder twice.** When the account's workspace already has the folder,
  its project, repository and checkout ids win and the sessions join them.
- **Safety.** All stores are read before the first write; one that cannot be
  read stops the carry with nothing changed. The plan is saved first
  (`identity/carried-over.json`), each step can be repeated, and an interrupted
  carry is finished by the next start with the same plan, signed in or out. A
  carry that failed is tried again at the next start.
- **The window's part.** `desktop_identity_carried` tells the client which
  stored layouts, drafts and notes to rename and which projects the account's
  service does not have yet. The client creates those under the same ids and
  answers `desktop_identity_carried_settle`. It waits at most ten seconds
  before it opens the workspace; what is left is asked for again next time.

Legacy Pi host PID files do not prove process ownership and never authorize a signal.
Before a host starts, the shell checks the exact SQLite store for open handles. A confirmed
empty listing is clear; a holder with a live parent or an unknown identity keeps the store held.
The only automatic signal path is a parentless process that holds this exact store, runs the
pinned Pi host bundle, listens on loopback and answers `/health` with an instance id. The shell
waits for process exit and re-enumerates the store before starting a replacement. Inspection
errors and unsupported platforms are unavailable, never clear.

The current handle enumerator uses `lsof` on macOS and Linux; on Linux without `lsof` it reads
the same answer from `/proc` (each process's open descriptors, matched by device and inode, its
parent and command line, and its loopback listeners). Windows has no supported handle
enumeration yet: a fresh data directory with no SQLite file can start, but an existing store file
keeps host startup held and retrying until a safe Windows enumerator is available. A point-in-time
scan also cannot stop an older build opening the store immediately after the rescan; the
concurrent legacy-start race remains unresolved and blocks treating this startup path as complete.
An occupied preferred port still uses the existing free-loopback-port fallback.

An orderly scope change or shell quit stops the relay and cloud sync immediately, then asks the
owned host to exit and waits up to ten seconds for confirmation. If exit is unconfirmed, including
after a signal error or timeout, the host stays recorded as holding the store; a replacement waits
until a later retry confirms it has exited. On shell signals, the process waits up to twelve seconds
for owned processes to drain before exiting. Abrupt shell loss still relies on the host's parent
guard.

The desktop shell selects one agent owner before creating a legacy Pi manager (which may inspect
or reap a holder even if disabled). Ordinary full mode selects legacy; ordinary client-only mode
selects disabled. The nonshipping, receipt-anchored Roam qualification build is the only build
that can request Roam. It refuses a client-only conflict, missing verified packaged payload,
unnamed/nonfresh or noncanonical user-private qualification data root, default directory alias,
missing native browser partition, or development-client override. It never falls back to legacy,
cloud local-Agent handling, the legacy messaging/automation workers, Herdr or personal app sidecars.
The accountless qualification deliberately never contacts the OS credential store, keeps Dev Runtime
vault access refused, disables real cloud verification, session refresh and auth/prompt callback
receipt, and admits only its fixed guest bootstrap/status and exclusive local Agent command allowlist.
All other bridge commands, Dev Runtime dispatch and App Library HTTP endpoints fail closed.
The installed-app acceptance build remains separate: its reviewed source transform rejects the
Roam packaging trust anchor and retains the existing in-memory credential and native browser
guard contracts.

The canonical signal drain path is installed before the one Roam start; a failed start is unavailable
rather than a handoff to another owner. After the verified host starts, the qualification shell opens
the read pilot with the verified packaged companion and the same accountless no-write credential
port. The stopping fence prevents later registration or dispatch; when a read opening is pending,
the canonical bounded shutdown settles that opening before disposing it and draining the owned host. No renderer may bind a native credential or choose
a native workspace; no trusted handoff or mapping exists in this qualification. Local Agent requests
fail closed (including unrelated or mutating requests) instead of using legacy or cloud fallback.
The native SDK partition acknowledgement and signal drain do not qualify the underlying OS
browser store, native menu quit, OS credential custody, or production identity/workspace cutover.
Ordinary production full-mode and Dev View routing are unchanged.

The machine's Pi host, which runs automations and standing rules and serves the relay but answers no
chat, follows the same rule. With no signed-in session, no hosted
workspace or no network, the shell starts the pinned Pi host on a device-local pairing
(`pi-device/local-pairing.ts`): a workspace, runtime node and primary device derived from the
device seed, so they are stable across restarts, with no pairing call, no hosted relay, no keyring
and no cloud sync. Signing in and pairing successfully replaces it with the hosted pairing and
adds the relay; a refused, revoked or unreachable pairing, or a relay primary key that changed,
leaves the device-local host running, and the hosted pairing is tried again on its own (after
15 seconds, doubling up to 10 minutes) until it succeeds, the session or workspace changes, or
Adea answers `update_required` or `revoked`. The shell log says when the machine joined the signed-in
workspace, and why it serves locally (nobody signed in, or signed in with no signed-in workspace
selected). While the app window waits for its own relay session to be approved, the approval
rounds keep their active five-second pace. Repeated hosted retries preserve that host while the
session, workspace binding and Cortana lane remain unchanged; only a successful current pairing
replaces it. Pairing completions are discarded after sign-out, scope or lane changes, or an
explicit stop, before pinning relay trust or starting a fallback. The local host's binding and
Cortana access come from the same snapshot; a hosted lane is never attached to a different local
workspace, and a changed lane token restarts the host.

The first hosted pairing with a workspace pins its primary device (`pi-device/relay-pin.ts`): the
SHA-256 of the primary device id and signing key, under the account `relay-primary:<workspace>` of
the `com.adea.desktop.pi-device` service. Every later pairing must present the same primary, or the
relay is not started and the status is `relay_primary_changed`. On macOS the pin is a Keychain item.
The Linux and Windows keyring store only holds the slots it opens at boot (the vault key and the
device seed), and a workspace is only known once the machine pairs, so there the pin is a file under
`<dataDir>/components/pi-relay/`, one per workspace, sealed with AES-256-GCM under a key derived
from the device seed in the keyring (`deriveRelayPinKey`). Secrets an owner gives installed apps are
also named later, but stay in the OS store: `bun/named-secrets.ts` reads and writes each by name. A
locked keyring reads as empty, so "no such secret" is believed for 30 seconds only, and removing one
it does not find is refused while the keyring refuses writes. The seal binds each file to its slot: a
file edited, copied from another workspace or sealed on another machine does not open. A pin the
store cannot read is `relay_pin_unreadable` and one it does not keep is `relay_pin_not_saved`;
neither is reported as a changed key, and neither pins whatever Adea presents. Both leave the
device-local host running and retry the hosted pairing on the same schedule as an unreachable one.

The Agent view's conversations follow it too. With no signed-in session the renderer registers
this machine as the workspace's conversation server (`client.useLocalAgent`, fed by the
`local_agent_request`, `local_agent_content` and `local_agent_invoke` commands): channels,
messages and read state live in a sealed SQLite store under
`<dataDir>/local-agent/` (`local-agent/store.ts`), every body is sealed under a key derived from
the device seed and never stored as plaintext, and an agent's turn runs in this computer's own Pi
Roam (`local-agent/roam-turns.ts`). Nothing in this path
needs an Adea account or the network. A signed-in session keeps using the hosted workspace and the
relay for phone and browser access. The store runs in WAL mode with `synchronous = NORMAL` (a
power loss can drop the last commits but never corrupts the file) and waits up to two seconds for
another connection's write (`busy_timeout`). Workspace search matches conversation and agent names
as Adea's does while message text is searched on the device over opened history, and the Synced
section is the desktop's own device-sync reader, unchanged by sign-in. Only the import of
conversations that already live on Adea needs the account.

Model provider keys follow the same rule. A key the owner adds in Settings goes over the shell's
authenticated bridge to Pi Roam's own store on this computer (`local-agent/roam-routes.ts`) and is
never sent to Adea.

Desktop startup always bootstraps the device's guest workspace first and never
opens account sign-in or displays a sign-in action as a recovery gate. If the
workspace service is unavailable, startup opens the shell's device-local Home
(the identity's workspace id, no hosted records) with a notice and a retry, so
terminal, projects and source control work offline with no account. The start
surface with retry remains only when the shell itself cannot answer. Account sign-in remains
available from Settings → Account, where it upgrades the guest workspace for
cross-device access.

## Device workspace scope

`desktop_identity_select_workspace({ workspaceId, credential })` selects the
Dev scope for one cloud workspace. `credential` is either
`{ kind: 'desktop', session }` (the signed-in desktop session) or
`{ kind: 'temporary', credential }` (the guest's `adea_tmp_…` temporary
workspace credential); anything else, or a non-canonical workspace id, is
refused `invalid_state` before any network call, and an expired desktop
session is refused `unauthenticated`.

- **Verification.** The shell calls the cloud's `GET /api/workspaces` with the
  same desktop lane headers as `desktop_identity_bind` (`Authorization:
  Desktop …` plus `X-Adea-Desktop-Session`, or `Authorization: Temporary …`).
  The listing is authoritative: the workspace must appear in it, otherwise the
  call is refused `unauthorized` (403). A cloud refusal of the credential
  (`unauthenticated`, malformed listing) also forgets that credential's cached
  memberships. A web page in place of an answer comes from the network in between
  (a hotel's or an office's sign-in page), so it counts as unreachable whatever its
  status; each request also ends as unreachable after 15 seconds.
- **Membership cache.** Every workspace in a verified listing is cached owner-
  only at `dev-runtime/identity/memberships.json`, keyed by a SHA-256 digest of
  the credential (the credential itself is never written), with an expiry of
  `IDENTITY_LIMITS.membershipCacheTtlMs` (24 hours; at most
  `maxCachedMemberships` = 256 entries). A fresh listing replaces the
  credential's entries, so a removed membership stops admitting selection at
  the next online check.
- **Offline.** Only when the cloud is unreachable (network failure, a web page,
  `unavailable`) does the shell consult the cache: an unexpired entry for the
  same credential digest and workspace admits the selection; anything else is
  refused `workspace_unavailable` (503, retryable). Offline switching is
  therefore limited to workspaces this credential already verified.
- **Scope.** On success the active scope becomes `{ accountId: local
  accountId, workspaceId: <cloud workspace id>, runtimeNodeId: local
  runtimeNodeId }` with `identityKind()` `device`, persisted at
  `dev-runtime/identity/device-scope.json`. While the admitting membership is
  expired or forgotten the selection keeps its scope (so the composed host and
  the gate agree) but every Dev command fails `workspace_unavailable` until a
  fresh selection re-proves membership.
- **Precedence.** A paired `desktop_identity_bind` binding is untouched and
  wins: selecting its own workspace returns the bound scope (`kind: 'cloud'`);
  selecting any other workspace is refused `identity_mismatch` (409). After
  `desktop_identity_unbind` the device selection, not the guest scope, becomes
  active.
- **Channels.** An effective scope change revokes every channel through the
  same path as a rebind, and the host recomposes under the new scope. Because
  the caller's own channel is revoked, the reply to that authenticated call
  carries a fresh single-use launch bootstrap (`rehandshake`) that the
  injected bridge consumes inside its closure to re-handshake; the renderer
  never receives it. Re-selecting the active workspace changes nothing, unless
  signed-out work waits for it.
- **Partitions.** Each workspace scope has its own register partition. The
  previous device-local guest partition is untouched by a selection, except that
  its projects and sessions move into the signed-in person's personal workspace
  (see "Signed-out work follows a sign-in").
- **Failures.** Refusals reach the client as `<code>: <message>`; the active
  scope is unchanged. The web client selects before the store switches
  workspaces (`onAuthorizeWorkspace`) and on bootstrap and never blocks the
  workspace switch on a refusal. On any refusal (cloud unreachable, credential
  not recognized, no credential) it calls `desktop_identity_use_device_local`,
  which releases the device selection and returns to the device-local guest
  identity, and Dev binds to that scope: local features never wait on the cloud
  or an account. Dev stays unavailable only when the shell cannot return to the
  device-local scope (a paired cloud binding for another workspace holds it) or
  names another workspace's scope.
- **Rotated guest credential.** When the cloud does not recognize the stored
  guest credential it creates a new guest session and issues its credential in
  the bootstrap reply. The client replaces the stored credential with the issued
  one (and saves it), so later requests are not made with the dead one.

## One cloud origin

`apps/desktop/scripts/cloud-config.ts` owns the origin: `DEFAULT_CLOUD_ORIGIN`
(`https://octy.ink`) plus `normalizeDesktopCloudOrigin()`. `apps/desktop/scripts/client.ts`
validates it and passes it into the web app's desktop build, which injects it as
the `__ADEA_DESKTOP_CLOUD_ORIGIN__` build constant that
`apps/web/src/lib/desktop-runtime.ts` reads for the authorize URL the system
browser opens. `scripts/checks/check-desktop-origins.ts` fails the build on any other
origin literal in the scanned desktop client files.

Inside the app the client never talks to the cloud cross-origin: the API client
and session broker target the shell's own loopback origin, and the shell
forwards `/api/*` to the canonical cloud origin
(`apps/desktop/shell/src/cloud-proxy.ts`, overridable with
`ADEA_CLOUD_ORIGIN` for a local stack). The proxy forwards the request's
credential headers untouched and states the loopback origin the cloud's desktop
lane already trusts, so the webview stays on one origin and the cloud keeps a
single trusted desktop origin.

`isAuthorizationUrlOn` (`apps/desktop/shell/src/commands.ts`) lets
`desktop_auth_start` open a URL only when its origin is the cloud origin, the path
is exactly `/api/auth/desktop/authorize`, and it has no user info and no fragment.
It does not read the query. The cloud route does
(`parseDesktopAuthorizationRequest` in `packages/auth/src/desktop-http-server.ts`):
it accepts exactly seven parameters, each once: `client=desktop`,
`code_challenge_method=S256`, a `redirect_uri` that is one of the desktop callback
targets, `response_type=code`, and bounded `code_challenge`, `nonce`, and `state`.

JSON API requests reject upstream HTML/XHTML responses, including a
Cloudflare Access login redirect, as a stable 502 diagnostic instead of passing
an apparent HTTP 200 to workspace bootstrap. The desktop distinguishes an
unexpected access sign-in wall from a network outage; it asks for service
configuration repair and retry, not registration or an access login. Redirect
URLs, challenge bodies and cookies are never included in this diagnostic.
The proxy follows a redirect only while it stays on the configured cloud origin
(at most five), so a forwarded request's headers and body never reach another
host; a redirect elsewhere becomes the same 502 diagnostic whatever the request
accepts. Same-origin redirects that produce API JSON and explicitly requested
HTML, event streams and binary responses retain their existing behavior. This
diagnostic does not bypass or change the edge access policy.

## The callback

The shell registers the `adea://` scheme and accepts a callback only when its
`scheme://host/path` is exactly `adea://auth/callback`, with no credentials and
no fragment, carrying exactly `code`, `nonce`, and `state` for success, or
`error=early_access`, `nonce`, and `state` for denial. Both forms must match an
unexpired, unused pending attempt. A denial consumes only that attempt, never
creates or removes a session, and cannot contain a code or other parameters.
The browser and native shell changes must ship together for denial recovery;
older shells safely reject the new denial form. Legacy unbound error fragments
show the browser notice without opening a native callback. A valid callback is
queued **once**, and the main window is brought to the front. On macOS callbacks
arrive through Electrobun's `open-url` event. On Linux and Windows they arrive
through the shell's instance socket or pipe, or as a launch argument when the app
was not running (below).

> **Electrobun shell (2026-10-19):** `apps/desktop/shell/src/auth-callback.ts`
> enforces this contract — exactly `adea://auth/callback`, no credentials, no
> fragment, exactly the success or denial parameter triple above — and probes the pending PKCE
> attempt on a clone of the shared
> `packages/auth/src/desktop.ts` binding, so the renderer's consume stays the
> authoritative single-use step. A validated callback is queued once into
> `desktop-state/auth-callback.json` (what `desktop_auth_take_callback` reads)
> and announced with the `desktop-auth-callback-ready` event; a re-delivered,
> wrong-instance, consumed, or expired callback is refused. A callback whose `state` is not the
> pending attempt's belongs to another sign-in (for example one `adea login --begin` started on an
> SSH machine and finished in this computer's browser): it is ignored, so a sign-in waiting here is
> not abandoned and no refusal is announced. The same holds for a malformed callback that does not
> carry the pending attempt's `state`: its reason is logged and the wait goes on. A delivery reserves
> the attempt's state/nonce binding synchronously, before any await, so two
> concurrent deliveries cannot both claim the one pending attempt; the claim is
> released only for a proven no-write, and a possibly-written handoff is never
> retried. `apps/desktop/shell/src/auth-callback-channel.ts` subscribes to
> Electrobun's `open-url` (cold launch and warm delivery) so the receiver is
> exercised by mocked native-boundary tests, and it holds pre-attach URLs on a
> bounded buffer (dropping over-long or overflow URLs); the `adea://` scheme
> itself is declared in `electrobun.config.ts` and registered at install time by
> the packaging lane.

**Linux.** Electrobun declares URL schemes on macOS only, and Linux has no `open-url` event. The
shell therefore registers itself at boot, per user and without root
(`apps/desktop/shell/src/url-scheme.ts`): a hidden desktop entry
`<XDG_DATA_HOME>/applications/dev.adea.desktop.<scheme>-<data dir hash>.url-handler.desktop` with
`MimeType=x-scheme-handler/<scheme>`, the `[Default Applications]` line for that scheme in
`<XDG_CONFIG_HOME>/mimeapps.list`, and a forwarder `<data dir>/open-url-handler.mjs` run by the
app's own Bun, which is told to read no Bun config or `.env` from the folder the URL was opened in.
The forwarder hands the URL to the running shell over its owner-only instance
socket (`single-instance.ts`, request `adea-open-url <url>`), which feeds it to the same channel
and receiver as `open-url`; with no running shell it starts the app's launcher with the URL as
an argument, which the boot reads. Files are rewritten only when their bytes change.

**Windows.** The same forwarder is registered per user under
`HKCU\Software\Classes\<scheme>` (`shell\open\command` runs the app's Bun with the forwarder
and `"%1"`), and the running shell answers on a named pipe
`\\.\pipe\adea-<data dir hash>` instead of a Unix socket.

**The live development app** (`bun run desktop:live`, Adea (Dev)) registers `adea-dev://`
instead of `adea://` and starts its sign-in with `redirect_uri=adea-dev://auth/callback`, so the
callback returns to the app that started it even when an installed Adea, which also registers
`adea://`, is running. The shell names its callback to the page
(`window.__ADEA_DESKTOP_AUTH_CALLBACK__`); each shell accepts only its own target. The cloud
accepts exactly these two targets, binds the issued code to the one requested, and refuses an
exchange whose `redirect_uri` differs. A release build always uses `adea://`.

An authorize request may carry one extra parameter, Better Auth's `error` for a verification link
that no longer works (`TOKEN_EXPIRED`, `INVALID_TOKEN`, `USER_NOT_FOUND`): the route ignores it and
the sign-in page says so, so a late link continues the same attempt. Any other parameter is refused.

The completion page also shows the validated return link in a read-only field, for `adea login`
on a machine without a desktop, which finishes the same handoff by pasting it (see
[the `adea` CLI](./adea-cli.md)). The link carries only the one-time code; it is useless without
the verifier held by the process that started the attempt.

The client half generates the state, nonce, and S256 PKCE verifier, then
exchanges the one-time code through the same-origin handler. The custom callback
never carries an access, refresh, provider-session, or application-session
credential.

## Prompt links (adea#398)

The same scheme carries one more target: `adea://prompt/v1/<payload>` (`adea-dev://` for the live
development app), where the payload is the base64url prompt-link document defined in
`packages/types/src/prompt-link.ts` (at most `PROMPT_LINK_MAX_PAYLOAD` characters). It is never a
credential, opens nothing by itself and is held, not acted on:
`apps/desktop/shell/src/prompt-link-inbox.ts` keeps only the latest valid link, announces it with
the `desktop-prompt-link` event, and hands it once to `desktop_prompt_link_take`
from the main window (a pop-out's call gets nothing). The window then decodes it and shows a review; only the person's choice turns it into a draft, and nothing is
sent, cloned, checked out or granted. Any URL that is not exactly that shape falls through to the
auth callback receiver unchanged, so the callback contract above is not widened. Because a prompt
link is longer than a callback, the open-url bound (`OPEN_URL_MAX_LENGTH` in
`single-instance.ts`, used by the channel buffer, the instance socket request and the forwarder)
is 8256 characters instead of 2048. The same payload rides in a web link's fragment
(`https://<cloud>/#prompt/v1/<payload>`), so it never reaches a server log or a Referer.

## Vault entries

The shell keeps all three in the operating-system credential store under the
service `com.adea.desktop`, through
`apps/desktop/shell/src/desktop-auth-store.ts`. The shared codecs in
`packages/auth/src/desktop.ts` enforce the rules below on read and on write:

| Keychain user                   | Holds                                             | Validation on read and write                                                                                                                            |
| ------------------------------- | ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `desktop-authorization-attempt` | the pending PKCE attempt                          | base64url `code_challenge`/`code_verifier` 43–128, `nonce`/`state` 16–512, `redirect_uri` exactly `adea://auth/callback`, non-zero expiry, `used` false |
| `desktop-user-session`          | the opaque user session                           | credential 32–512, `session_id` 16–128, `expires_at` 20–64, no whitespace in either identifier                                                          |
| `temporary-workspace-session`   | the guest credential (`adea_tmp_` + 43 base64url) | exact prefix and length, base64url alphabet                                                                                                             |

A malformed entry is treated as absent for reads and never written on save. The
session id keeps the runtime UUID rule (the codec rejects anything that is not a
UUID), which is stricter than the `session_id` 16–128 range shown above. The
pending attempt is kept in the vault rather than memory so a callback that
launches a _new_ process can still finish, without weakening state or nonce
verification.

Each Keychain read is a synchronous `security` spawn, so the store reuses one
entry's last read for at most 30 seconds (`DESKTOP_AUTH_READ_CACHE_MS`). The
store is the only writer in the shell process: its own save and clear drop the
cached read at once, so the next load reads the store back, and a failed read is never kept. A write from
another process (for example a revocation cleared by another app instance) is
therefore seen within 30 seconds.

Bun.secrets is asynchronous, so on Linux and Windows the three entries are read
once at boot and kept in memory for that process. Saves and clears are queued in
order, and each operation is read back from the keyring before the in-memory
value changes. Reads fail closed while an operation is pending; a flush waits for
every operation queued by then, so a caller that waits first reads the settled
value. A read-back that throws or disagrees, and a boot read that fails for an
unknown reason, is read again three times within a second; no write or delete is
repeated. A write or delete failure, or a read-back that still disagrees, makes
the port unavailable until it is reinitialized; a keyring that cannot be read at
boot also fails closed. An uncertain read never clears a credential. A keyring
that locked meanwhile reads as empty: a clear that no longer finds what it is
clearing first proves the keyring takes a write, and fails when it does not, so a
sign-out never reports a sign-in gone that is only behind the lock. A clear of the
session first writes an empty `desktop-state/signed-out` file, removed once the
store has forgotten the session or saved a newer one. While it exists the session
reads as absent and each start asks the store to forget it again, so a refusal can
not sign the person in at the next start. A legacy
credential file is retired only after its replacement has been verified in the
keyring.

## Session lifecycle

- The attempt expires five minutes after it is created.
- A device session rotates on every successful refresh and stays valid for 30
  days after its most recent refresh; the browser session that granted it is not
  required afterwards.
- The shell performs the refresh for every window (`desktop_user_session_refresh`,
  `apps/desktop/shell/src/desktop-session-refresh.ts`) and saves the rotated credential itself,
  so a page reload or a second window can never leave a retired credential in the vault. One
  refresh runs at a time; a window that presents a credential the vault has since replaced gets
  the replacement, and a session this shell refreshed in the last ten minutes is not rotated again.
  A sign-out, or another sign-in, while a refresh is waiting for its answer stands: the refreshed
  credential is not saved over it. The shell waits for the vault's queued writes before it looks.
- Every save or clear of the signed-in session (a sign-in, a refresh, a sign-out) reconciles the
  machine's Pi device manager once the store has it (`desktop-session-writes.ts`), so its relay
  rounds present the rotated credential at once; Adea refuses the retired one.
- A startup restore behind an opened local workspace begins only after that workspace has painted
  ready, so reading and refreshing the saved sign-in never competes with the local first frame. A
  restore that cannot check the saved sign-in (offline, or the vault did not answer within its
  startup timeout) keeps it and checks again after 3, 10, 30 and 60 seconds, then each minute and
  as soon as the computer reports a connection, for as long as the window is open. A workspace that
  did not open behind the local one is tried again the same way.
- Finishing a sign-in gives the code exchange 30 seconds; after that it ends as an unreachable
  server does, with a toast and Sign in.
- A window opening its cloud workspace gives each request 15 seconds; a connection that hangs then
  opens the local workspace, like one that fails.
- Network failure produces an explicit offline state. Stale credentials are not
  treated as authorization for cloud work.
- A saved session is cleared only when Adea refuses it for good: a 401 whose body names a refusal
  (`reason`: `revoked`, `expired`, `unknown`, `superseded` or `invalid`; a server from before
  reasons answers its exact `Desktop session is unavailable` body), or a saved value that is
  malformed or past its end date. Every other answer keeps it and is retried: a 5xx (a Worker
  over its CPU limit answers 503), a 400, 403 or 404 from a proxy, a gateway's page, a body that
  is not a session, an `untrusted_origin` refusal, or a vault that did not answer.
- The sign-in is also checked while the app is open (`apps/web/src/lib/desktop-live-session.ts`):
  every client reads the newest credential, and a request Adea refuses with a JSON 401 asks the
  vault first. A credential another window rotated is taken up and the request sent once more,
  without reopening the workspace; otherwise the session is refreshed, skipping the ten-minute
  reuse. A refusal for good clears it and says so once: the open workspace and what is typed in it
  stay until the person signs in again. A check that could not finish keeps the session, answers
  the request with a 503 (`sign_in_unchecked`), and is not repeated for 30 seconds.
- Each clear writes its reason to the shell log (`the sign-in was cleared (<reason>)`). A clear
  the person did not ask for shows a toast saying why, with Sign in.
- A refresh whose answer was lost (the rotation was stored, then the Worker stopped or the
  connection dropped) can be asked again by the same machine for five minutes. The shell names a
  retry key (`X-Adea-Refresh-Retry-Key`) that it derives from the machine's device seed and the
  credential it presents, so the key is the same after a restart. The next credential is derived
  from the retired one, that key and the server's `AUTH_SECRET`: the same refresh gets the same
  answer and nothing rotates again. The retired credential without the key is refused as
  `superseded` at once, and so is every other use of it. After the five minutes, or once the new
  credential has itself been refreshed, the retry is refused too. An app or a server from before
  the key has no retry. A sign-out ends it.
- Sign-out warns first, in a confirmation dialog that says the account's running sessions and
  terminals on this computer will stop and local files stay. It then clears the saved sign-in
  first, and asks Adea to end the session and waits at most five seconds for the answer, so an
  unreachable service never holds it up. The window then selects the device-local scope
  (`desktop_identity_use_device_local`): keeping the scope, as a start does, would leave Home on
  the workspace of the account that just left. Returning to the signed-out device-local scope ends
  the Adea terminals of every other scope (workspace switches keep them; see dev-runtime.md,
  "Terminal"), and a sign-in as a different account (told by its personal workspace, never by the saved
  session, which every sign-in replaces) ends the earlier account's terminals; an ended or removed account takes the same return without a dialog. A start that
  finds nobody signed in (the saved sign-in was refused for good, or there was none) moves to that
  scope too, and ends terminals left in other scopes, unless a guest workspace holds it or the
  window is already in use; the next start moves it then.
- Resetting the account password ends every desktop session of the account and its unused
  authorization codes, together with the web sessions. Each desktop is refused as `revoked`.
- Sign-out and user-session revocation do **not** delete or revoke the separate
  RuntimeNode device credential.
- The account allowlist (`ADEA_ALLOWED_EMAILS`) gates device sessions as well as
  browser sessions, and it is checked when a session is **resolved**, not only
  when one is issued. The provider email is recorded on the authorization code
  and carried onto the session, so tightening the allowlist stops already-issued
  device sessions immediately instead of leaving them working for their full 30
  days. A session whose email is absent, including one issued before the column existed,
  is **denied** while an allowlist is configured, so an old record is never a
  way past the allowlist. With no allowlist configured the check is a no-op.

## IPC contract

`desktop_auth_*`, `desktop_user_session_*`, and `desktop_temporary_workspace_*`
exist only in the shell's `handlers` registry
(`apps/desktop/shell/src/commands.ts`), which the bundled main window reaches
through `/__adea/invoke`. Since M10 #33 that path is no longer an open
authority: the injected bridge performs `dev.runtime.handshake.v1` with a
single-use launch bootstrap and signs every request with a per-channel HMAC
(`apps/desktop/shell/src/dev-runtime/channel/`); unauthenticated,
cross-origin, rebinding, replayed, and tampered requests fail closed with
typed errors. The Dev Runtime scope family `desktop_identity_bind`,
`desktop_identity_scope`, `desktop_identity_select_workspace`, and
`desktop_identity_unbind` rides the same signed path but is composed in the
shell entry (`src/dev-runtime/channel/identity-commands.ts`, routed from
`src/bun/index.ts`), not the `commands.ts` registry: bind verifies the
presented desktop session against the cloud plus the paired runtime node
before any Dev Runtime scope exists, select verifies workspace membership as
described above, and unbind (sign-out) revokes every channel minted under the
binding. The
launch bootstrap itself is delivered only with document loads that present
trusted browser fetch metadata, so a header-less local process cannot
retrieve it from the served HTML. The bulk-stream relay family
`desktop_file_stream_open`, `desktop_file_stream_frame`, and
`desktop_file_stream_close` (Dev Runtime #399) composes in the shell entry
alongside the identity family. It needs the channel authority and gateway
instead of the `commands.ts` registry, and re-proves the channel binding on every
operation: `open` consumes the attach through the authority's real
`attachStream` (single-use, 60 s, caller-channel-bound, attach proof signed by
the bridge under its channel secret inside its closure), and `frame`/`close`
are refused unless they present the exact channel identity the stream was
attached under. `desktop_auth_start` additionally refuses
to open any URL that is not a credential-free authorize URL on the canonical
cloud origin. The registered command set and the commands the client actually
invokes must match exactly: `scripts/checks/desktop-ipc-boundary.test.ts` fails the
build otherwise, and `apps/desktop/tests/shell-commands.test.ts` exercises
the family round-trips over the guarded path, with the channel boundary
itself pinned by `apps/desktop/tests/shell-channel.test.ts` and the identity
binding and gate ordering by
`apps/desktop/tests/dev-runtime-composition.test.ts`.

`desktop_chat_presentation` is a signed, ephemeral presentation hint. Its
optional runtime-session ID is accepted only when it resolves in the current
host's authenticated, non-archived projection. It never grants input or
command authority. A host recomposition preserves this hint only when the
authenticated scope is unchanged and the new host projection still resolves
the same non-archived session; an unbind, scope change, or invalid session
clears it. The shell derives notification intent only from canonical
durable `run.status` transitions and suppresses notifications when the desktop
window is focused with a selected runtime session. Each window reports its own session, and the
window used last answers, so a pop-out's session never stands for the main window's.
Native requests contain only the fixed title `Adea` and body `A conversation needs your attention.`; an API call returning
is not a delivery receipt. Missing or throwing notification APIs do not alter
the durable run transition.

The shell imports the pure `@adea-ai/dev-view/chat/notifications` contract for
this host-only derivation. This is a runtime contract dependency, not a second
desktop client graph: the client remains the web workspace build. Keep the
notification subpath free of UI, styling, and browser modules; the desktop
boundary test bundles the real shell notification entry to check that graph.

### Pop-out windows (adea#404)

`desktop_window_open` (`apps/desktop/shell/src/app-windows.ts`) opens a Dev project or session in a
native window of its own: the same trusted origin and chrome, loaded with the Dev deep link
(`?view=dev&devProject=…&devSession=…`) plus `adeaWindow=<id>`, an id the shell mints. A pop-out
is another view of the one shell: it uses the same Dev Runtime host, event fan-out and Herdr Core
terminals and starts no harness, PTY, provider sign-in or durable history of its own. Ids and the
title are validated (minted id shapes; plain text, 120 characters); at most six pop-outs are open,
one per target (opening an open target brings it forward); and one needs a selected workspace.

Every document load of an open pop-out gets its own single-use window bootstrap
(`issueWindowBootstrap`), so windows loading together never race for the main window's launch
bootstrap; an unknown or closed `adeaWindow` id gets the ordinary launch bootstrap. The channel a
window bootstrap opens records its window: the window's next load supersedes it, closing the
window revokes it (`revokeWindowChannels`), and the channel cap (four main-window loads plus one
per pop-out) evicts the main window's oldest page loads before any pop-out's. The bootstrap still
rides only trusted document loads and the handshake still requires the trusted origin. A scope
change revokes every channel as before; the shell then reloads every pop-out, and when the change
was made from a pop-out (the caller's channel belongs to one) it also reloads the main window,
which did not receive the next bootstrap. The renderer learns its window id from
`window.__ADEA_APP_WINDOW__`, injected with the bootstrap.

A renderer receives events over one WebSocket so its subscription does not hold a WebKit HTTP
connection needed by document loads or commands. The shell requires the trusted origin and a
single-use event token bound to the channel. Subscription changes still require signed requests.
The socket accepts no commands, stops delivering when its credential expires or its channel is
revoked, and closes if its send buffer exceeds the event queue limit.

### Windows open for longer than a channel credential

A channel credential lasts 12 hours and is never extended, and it cannot renew itself. The reply to
a page load's own handshake also carries that load's window key, which the bridge keeps in its
closure as a non-extractable key. The key signs only `POST /__adea/renew`, which requires the trusted
origin, a fresh nonce and the current time, and returns a single-use bootstrap that lasts 60
seconds. The bridge spends it on a handshake that gives the same channel a new credential for
another 12 hours; the previous one works until its own expiry. A page renews an hour before the
expiry, or, after sleeping past it, before it signs its next request, so no command is sent twice.

Renewal ends with the page load: closing or reloading a pop-out, a scope change and shell exit
remove its channel, and only the main window's newest page load can renew.

A renewed page opens a new event socket. The shell moves every subscription to it at once and ends
the old one, and the page reads the old socket to its end first. Events published after a credential
expired wait for that page's next socket for up to 60 seconds and the event queue limit; past
either, streams recover as after a lost connection.

Closing a pop-out ends nothing: sessions, terminals, drafts and worktrees are not the window's.
Pop-outs open at quit (or when the main window closes) are kept in
`desktop-state/app-windows.json` with their bounds and workspace and reopen at the next start in
that workspace; a start in another workspace, or signed out, keeps them remembered. The file is not
written while it cannot be read or when a newer version wrote it. A frame that no longer meets a connected display is moved onto the primary display
and shrunk to fit, and without display information a remembered position is not used. A person
closing a pop-out forgets it but its target's last frame is kept for the next open.

### Window capture (adea#406)

`desktop_window_capture_*` (`apps/desktop/shell/src/window-capture.ts`) captures one window the
person picks in the operating system's own picker and offers it for review before it joins a chat
draft; nothing is sent and no agent runs. The global shortcut is off until the person turns it on
in Settings › App › Capture a window and is one of three fixed accelerators; a shortcut the OS or
another app holds reports `conflict`. Pickers: macOS `screencapture -i -W -o -x`, Hyprland
`hyprshot -m window`, X11 ImageMagick `import`; Windows and other Wayland compositors report
`unsupported` with their reason. On macOS no picker opens without this app's Screen Recording grant
(`permission_denied`; Settings opens the pane). The image is written by the picker into the
private `desktop-state/window-capture` folder, read once and deleted, held in memory for at most
ten minutes (four at most) with the workspace it was taken in, and handed to the renderer once
(`desktop_window_capture_take`) only while that workspace is selected. The ready event carries the
capture id and the id of the ADEA window used last, never pixels. App and window names and
accessibility text are not read; the metadata says so. The review re-encodes the image under the
chat's per-image limit and stages it in a chat composer's tray (`data-insert-files`), where it can
be removed before sending.

## Pinned by

- `apps/desktop/tests/local-agent.test.ts`: the local store and routes (sealed-only bodies,
  idempotent creates and posts, restart keeps conversations), the lead recorder, and the
  `local_agent_*` bridge commands.
- `apps/desktop/tests/roam-turns.test.ts`: what a turn asks of Pi Roam, and what is recorded of it.
- `packages/api-client/tests/unit/local-agent.test.ts` and
  `packages/workspace-ui/tests/unit/machine-connection.test.ts`: the client asks the machine first,
  leaves what it does not own to Adea, and registers the local drivers with no account or relay.
- `packages/auth/tests/unit`: origin allowlist, callback replay and credential
  rejection, single-use callback, vault validation for all three entries.
- `apps/desktop/tests/desktop-auth-store.test.ts`: validation on read and write,
  fail-closed store errors, and legacy `*.sealed` migration.
- `packages/auth/tests/unit`: the default and injected origins are bare origins.
- `scripts/checks/desktop-origin-boundary.test.ts`: the canonical constant, the derived
  call sites, and no stray origin literal.
- `scripts/checks/desktop-ipc-boundary.test.ts`: the command surface above.
- `apps/desktop/tests/shell-server.test.ts`: the proxy targets the canonical
  origin, presents the trusted shell origin, and drops ambient headers.
- `apps/desktop/tests/device-workspace-scope.test.ts`: device workspace scope
  refusals (non-member, offline-unverified, expired cache, malformed
  credential, paired binding elsewhere), the bridge re-handshake after a
  switch, per-workspace partitions, and the untouched guest partition.
- `apps/desktop/tests/carry-over.test.ts`: signed-out projects and sessions in
  the account after a sign-in with their agent still running, a folder both
  have, an interrupted carry, and a store that cannot be read.
- `apps/web/test/desktop-carry-over.test.ts`: the carried projects are created
  in the account once, and never keep the workspace from opening.
- `apps/web/test/desktop-dev-scope.test.ts`: the client selects before it
  reads the shell scope and keeps Dev unavailable on refusal or mismatch.
- `apps/desktop/tests/app-windows.test.ts`: pop-out targets and addresses, one window per target,
  the cap, close versus quit, restore per workspace, frames clamped onto connected displays, and
  each pop-out's single-use bootstrap, superseded and revoked channels, and eviction order.
- `apps/desktop/tests/window-capture.test.ts`: the picker per platform, the opt-in shortcut and its
  conflicts, the Screen Recording gate, cancel/timeout/non-image, the private temporary file, and
  the one-time, workspace-bound handover.
- `apps/desktop/tests/shell-channel.test.ts`: the invoke path authenticates
  the shell channel (bootstrap handshake, per-request HMAC, replay and
  origin refusals) before a handler runs.
- `apps/desktop/tests/channel-renewal.test.ts`: windows open for up to two days keep their commands,
  events and terminals across renewals and sleep, and the refusals of a renewal (closed or reloaded
  window, scope change, channel credential, replay, spent or late bootstrap, wrong origin).
- `apps/desktop/tests/packaged-scheme-target.test.ts`: the generated macOS
  bundle registers the `adea` URL scheme in its `Contents/Info.plist`, and the
  bundle's embedded build target is the local development target that the
  existing release gate refuses.

### Workspace deletion lifecycle commands

The trusted signed-window identity command family includes
`desktop_identity_workspace_cleanup_prepare`, `_commit`, `_cancel`, and `_pending`
(with the complete shared prefix). Prepare accepts a workspace ID and the existing
desktop/temporary membership credential; the shell requires a fresh owner-only
`GET /api/workspaces/<id>/delete` proof, exact current scope and idle resources. The persistent personal root never supplies deletion proof, even after renaming or changing its mark.
Its durable operation UUID binds the scope; Commit/Cancel never accept a renderer
scope assertion. Commit requires fresh cloud `deleted` owner proof and can
resume the shell-owned saved scope after restart; the active host must be idle
before temporary cleanup composition. Cancel requires fresh `active` proof and a
prepared operation. Cloud uncertainty stays paused. Receipt responses are
`Cache-Control: no-store`; neither offline membership nor client cache is deletion
proof. Completion removes persisted membership entries, binding and selection for
that workspace, retains sibling proofs, and permanently refuses stale native
writes. The desktop root displays durable pending cleanup with **Retry cleanup**
across workspace unmounts. Active prepare/final requests are refused until a server-owned native completion verifier exists. Desktop headers and prepare timestamps are not completion proof. A `cleanup_pending` receipt authorizes no archival, local purge or identity removal; interrupted/restarted retries preserve all remaining data. Used/unverified Control
Plane scopes and registered devices stay blocked until their external/all-device
cleanup contract exists. Browser deletion refuses because it cannot verify
device-local resources. Shared host authentication is intentionally preserved.

### Concurrent offline workspace selection

Workspace selections are generation-fenced in both the renderer and shell. A late
membership result cannot overwrite a newer workspace or explicit device-local
selection, clear its membership cache, or trigger a stale local fallback. Before
binding Dev preferences, the renderer re-reads and matches all three selected
scope fields, including guest scopes. Offline Home explicitly selects the shell's
device-local guest identity without consulting cloud credentials, and uses the
returned workspace ID for content authorization and Home. A paired cloud identity
is not presented as local Home. Superseded opens cannot commit Home UI state.

`assertLocalNodeEligible` is the synchronous local-only eligibility fence used
before releasing project-chat plaintext after async crypto. It applies the same
guest/device membership-cache rules as `ensureNodeEligible` and rejects paired
cloud bindings. The ordinary cloud verifier path is unchanged. This permits the
final current-scope, expiry, cleanup and project checks to run adjacent to the
plaintext return without an intervening await.

## Managed local Roam host selection (backend only)

The opt-in backend owner selects only the trusted active desktop profile's private
`<dataDir>/roam/<profile-or-default>` directory, with POSIX ownership and directory
identity checks. It reuses the independently verified upstream release's Node and
CLI, proves isolated `--dir` paths, and delegates lifecycle to Roam's own
supervisor. It does not read native stores, owner links, or raw process state, discover
independent named installations, or start the legacy agent backend as a fallback.
The available upstream `list --json` does not enumerate explicit directory
instances or identify a running generation; the released CLI does not provide
`status --json`. The adapter therefore admits only the confirmed release-specific
status shape (directory, actual version, native supervisor/server IDs, launch time
and port); unexpected status or version is unavailable, not authority. This is
not independent executable byte attestation of an already-running process.

An observation is bound to the current local identity scope and an opaque selected
instance and launch generation. Identity changes, replacement, overlapping lifecycle
operations or status ambiguity deny admission. Consumers refresh before and after
native identity reads; a cached host is not a credential or authorization proof.
The trusted desktop composition takes the active process profile and the same
data directory used by the canonical desktop identity. It requires an independently
verified staged release from the packaging owner; absent a stage or in client-only
mode it creates no owner. A named profile may not alias the default install's
directory. Opening the owner does not launch or select anything.

Explicit background disposal releases selection without stopping Roam; an explicit
stop succeeds only after native stopped status. Quit retires the owner within the
same exclusive confirmed stop, so it cannot admit a new start. A refused quit stays
unconfirmed. Shell startup/exit registration remains gated on release supply and
platform qualification. Windows remains unavailable until owner ACL and released
runtime qualification can establish the same guarantee. No renderer command or
independent-instance adoption is introduced by this owner.

A separate, opt-in named-instance observer can list standard native installations
via the verified release's versioned `list --json` and explicitly select a running
named Pi only after its private canonical directory, `paths --pi` mapping, compatible
supervised status, scope and live launch agree. The observer discloses only candidate
names and states, never paths or credentials. It has no start, stop, restart or
persistent adoption operations and refuses directory aliases of the active managed
profile; selection is volatile and requires explicit reclaim after a restart,
identity change or ambiguous observation. It uses the existing allowlisted desktop
process environment and standard named locations, not custom environment overrides.
Normal startup and renderer routing do not construct it until the product supplies
an explicit selection policy; current native workspace/sign-in admission remains
mandatory and this status check does not attest the independent process's executable
bytes or grant write/lifecycle authority. Windows remains unavailable pending native
ACL/IPC qualification.
