# Spec: Dev Runtime

The normative contract for Dev View projects, worktrees, terminals, files/git,
harness sessions, browser/device lanes, resources, usage, archive, and cleanup.
Read this page before touching any routed Dev Runtime path in `AGENTS.md`.

- Status: Proposed normative contract for acceptance in #394
- Decision: [ADR 0009](https://adea.dev/docs/decisions/adea/adr-041-dev-view/)
- Browser authority: [ADR 0006](https://adea.dev/docs/decisions/adea/adr-038-browser-lanes-and-desktop-shell/)
- Runtime-node identity: [runtime nodes](./runtime-nodes.md)
- Private local storage: [local content](./local-content.md)
- Durable workspace events: [workspace events](./workspace-events.md)
- Donor boundary: [source audit](../research/dev-view-donor-audit.md)
- Exact command registry: [Dev Runtime operations](./dev-runtime-operations.json)
- Browser caller and frame-transport boundary: the browser caller gap note
- Threat model: [Dev View threat model](../security/dev-view-threat-model.md)
- Delivery order: the M12 implementation plan
- Redesign in progress: [ADR 0011](https://adea.dev/docs/decisions/adea/adr-043-unified-workspace-projects/).
  The sections below stay normative until each change lands with its
  amendment. The device workspace scope (the Dev scope bound to the selected
  cloud workspace), the primary checkout worktree record, and the removal of
  project groups (v2 project bindings keyed by the cloud project id) have
  landed; see "Durable project/session authority" and scope admission below.

**Changelog discipline:** behavior described here and its tests change in the
same commit. M12 code cannot weaken an M10/M11 authority; if this page and an
upstream authority differ, the stricter fail-closed rule applies until the specs
are reconciled explicitly.

**Limit policy:** numeric values below are conservative, normative M12 initial
defaults chosen to bound untrusted work, memory, disk, descriptors, network
queues, and UI latency before implementation. #426 MUST measure them on the
reference packaged desktop and remote-node fixtures. An implementation may
tighten a limit safely; relaxing one or changing user-visible behavior requires
an owner-reviewed spec/test update in the same commit. “Configurable” never
means unbounded.

## Project naming

The Add project palette (`packages/dev-view/src/sidebar/project-picker.tsx`)
names a project after what was picked, or after the typed name for New project.
It trims the name to 80 characters before it calls the host. A source with no
usable name is refused inline.

## Pi host public-envelope version

The desktop Pi session resolver sends public Control API contract 4.0 for
`sessions` and `session-events` reads, matching the local credential/decision
producers and lead relay clients. Workspace ownership and existing assertion
scopes remain unchanged. The nested event-page contract remains version 1.
The packaged Pi host must independently support public contract 4 before these
consumers are deployed; changing source envelope constants is not evidence that
the pinned host artifact or an installed desktop has been upgraded.

## Normative language

**MUST**, **MUST NOT**, **SHOULD**, and **MAY** have their RFC 2119 meanings.
“Host” means the authorized local device or remote runtime node that owns the
operation. “Client” means the Solid UI, whether packaged, web, or remote.
“Generation” is a monotonically increasing ownership epoch, not a timestamp.

## Scope and ownership

M12 projects existing authorities into Dev View:

| Concern                                                | Sole authority            | M12 responsibility                              |
| ------------------------------------------------------ | ------------------------- | ----------------------------------------------- |
| user/workspace permission                              | Control Plane             | request the named capability and render refusal |
| runtime-node identity/eligibility                      | M10 runtime-node contract | bind every host command to an eligible node     |
| process/filesystem/credential admission                | M10 #33                   | provide typed Dev operations behind the gate    |
| harness discovery/ACP and health                       | M10 #30–#34/#185          | preferences, launch orchestration, projection   |
| durable tasks/approvals/cancel/resume/profile versions | M11 #36–#41/#43           | consume, never duplicate                        |
| Dev View layout/selection                              | M12 client                | versioned ephemeral preference                  |
| worktree/session/terminal/browser lifecycle            | execution host            | durable state and authorized projections        |

The existing `/__adea/invoke` and `/__adea/events` endpoints are not authority.
No privileged Dev command may use them until M10 authenticates the channel and
every request. Loopback address, same origin, hidden URL, CEF embedding, or
knowledge of an object ID MUST NOT grant permission.

Pane placeholders use the shared Empty composition and concise domain guidance:
files point to the Files panel, while terminals distinguish unavailable runtimes
from sessions without an open terminal. Transport implementation details are not
presented as terminal output.

## Package boundary

- `packages/types/src/dev-runtime.ts`: IDs, enums, request/response/event DTOs,
  versioned decoders; no UI or host imports.
- `packages/data/src/dev-runtime.ts`: query keys, provider context, cache and
  invalidation; no desktop imports.
- `packages/dev-view/src/**`: Solid UI only, through `WorkspacePlatformServices`.
- `apps/web/src/lib/desktop-dev-runtime.ts`: desktop provider adapter only.
- `apps/desktop/shell/src/dev-runtime/**`: privileged host adapters behind M10.
  These sources are also the canonical adapter implementation loaded by an
  authorized remote runtime-node host; the node host exposes the same registry
  over an authorized `RuntimeConnection`, never a second wire contract.
- `packages/state`: ephemeral selected IDs, collapsed sections, layout/focus;
  never durable entity truth, output, content, credentials, or process IDs.

Web/remote providers implement the same contract and return explicit capability
states. `packages/dev-view` MUST NOT import `apps/desktop`, desktop bridge
modules, or read `window.__adeaDesktop`.

## Execution location policy (M11 #186)

Execution location is an explicit, durable choice on an execution attempt. It
is not a different Task, Agent, Profile, or conversation product. The pure
contract is implemented in
[`packages/types/src/execution-location.ts`](../../packages/types/src/execution-location.ts)
and consumes a normalized RuntimeNode read model; it does not discover nodes,
authorize transport, mint entitlements, or move work.

- When no preference or per-task override is present, the policy selects the
  paired `local_device` identified by `localRuntimeNodeId`. A `remote_host`
  selection always names its registered `runtimeNodeId` explicitly.
- The policy evaluates only the selected location. It MUST NOT silently use a
  different machine when the selected one is unavailable.
- An `offline` or `stale` selected node produces a queued decision with a
  reconnect/refresh remediation. A `revoked`, `incompatible`, missing, or
  capability-mismatched selection produces a blocked decision with typed
  remediation. Unknown or malformed availability is blocked. These decisions
  retain the selected location for the caller to persist and display.
- A node read model MUST include an observation timestamp. An `available` node
  MUST also include a fresh proof timestamp. Observations or proofs older than
  the bounded five-minute admission window queue as `location_stale`; missing,
  invalid, or future timestamps block as `location_unknown`. A retry performs
  this freshness and availability admission again against the current read
  model; a prior `available` result is never reused as authority.
- Every location is one of the member's machines (`local_device`, by runtime
  node id), running Adea Desktop or Adea Server. There is no cloud location, and
  every recorded attempt names the machine that ran it.
- Retries retain the prior attempt's selected location. A changed location is
  accepted only with a non-empty opaque `authorizationProof` bound to the
  attempt's account/workspace/task/actor scope, attempt number, and exact
  target location. A valid proof still requires current location admission.
  A changed location is represented as a new attempt decision; a retry does
  not mutate the previous attempt's provenance. A raw authorization boolean
  is not an admission proof.

Execution availability and conversation/content availability are separate
dimensions. The policy carries these read-model states independently:
`channelMessageMetadata`, `synchronizedHistory`, and `localOnlyContent`.
Consequently, a selected host may be offline while channel metadata and
authorized synchronized history remain available, while local-authority
bodies remain explicitly unavailable. RuntimeNode availability MUST NOT be
used as a substitute for ContentSyncDevice or content-key authorization.

The M11 Control Plane integration still owns persisted Task/attempt history,
actual execution admission, ContentSyncDevice authorization, and transport.
Those integrations MUST record the selected location and, after admission,
the actual RuntimeNode provenance rather than inferring it from UI state.

## Execution modes (adea#325)

How a session runs is its execution mode, one of `local` (the project's own
folder), `worktree` (its own git worktree) or `sandbox` (an isolated guest).
Remote is a location, not a mode. The shared contract is
[`packages/types/src/execution-mode.ts`](../../packages/types/src/execution-mode.ts).

- A new session's mode resolves one-shot session choice, then the project's
  override, then the machine's default. A machine's default is stored per
  machine: This computer's as `executionMode` in the desktop preferences file;
  an SSH or directly paired machine's on its `MachineDescription`, written with
  `dev.machine.describe { executionMode }`. A project's override is the
  binding's `executionMode`, set with `dev.project.update` and cleared with
  `patch.executionMode: null` ("use the machine default").
- `dev.session.create` records `executionMode` on the session from the proven
  checkout (`primary` is `local`, any other worktree is `worktree`). An
  optional `executionMode` in the body must agree with that proof
  (`identity_mismatch` otherwise); `sandbox` is `capability_unavailable` until
  a sandbox provider ships. A session's host and mode never change after
  creation; a session without a recorded mode reads as its checkout's.
- The earlier device-wide `worktrees` preference (`auto`/`on`/`off`) migrates
  lazily and idempotently: `on` is Worktree, `off` is Local, `auto` is Local with
  a supported GitButler, else Worktree. Windows has no GitButler integration, so
  `auto` there stays Worktree (today's behaviour); Local, the shared base
  checkout, is still available on Windows like on every OS.
  Migration never chooses Sandbox. Choosing Local or Worktree also writes the
  matching `worktrees` value so an older host behaves the same. With
  GitButler managing the checkout, Worktree is unavailable rather than failing.
  The machine's own default can still be changed to Worktree (that turns
  GitButler's hold off), but a project override keeps the default as it is, so
  Settings and the project's settings show Worktree unavailable for overrides,
  with its one-line reason, while GitButler manages the checkout (#336 Q10).
- Providers (`ExecutionProvider`) prepare, resume, stop, archive and remove a
  session's `SessionExecutionContext`, which carries the exact host, mode,
  resource and a generation. Routing a command uses only that context
  (`routableExecutionContext`): it never falls back to another host or mode.
- Every session-scoped Dev tool routes through the selected session's context
  (adea#338, [`session-execution-routing.ts`](../../packages/types/src/session-execution-routing.ts)):
  terminals, harnesses (TUI and chat), files, search, source control, Git
  writes, watchers, dev servers, port forwarding and previews. A tool goes to
  the session's machine by its route (`runtime` for this or a bound device's
  runtime, `machine` for an SSH machine's `dev.machine.*` surface, `peer` for a
  paired machine's `PEER_DEV_OPERATIONS`, `guest` for a sandbox's guest bridge)
  with the session's worktree as the command resource. A tool the machine or
  mode does not offer, a context that is not ready, a revoked grant, a
  view-only peer grant or a client bound to another machine is refused with a
  short label (`SESSION_TOOL_UNAVAILABLE_LABELS`), never redirected. Sandbox
  tools reach the guest only through `SandboxGuestBridge` (see Sandbox sessions
  below); a tool it does not serve is "Unavailable in Sandbox". Dev view reads the
  context from the session record and the host's worktree list, re-reads it on
  every switch (aborting the read in flight) and refuses, at its command
  boundary, a session command aimed at any other worktree. A reconnect
  continues only with the exact session, host, mode and resource; pane ids
  bound to that resource come back. Closing a pane, disconnecting a client,
  stopping, archiving and deleting are distinct (`SESSION_LIFECYCLE_EFFECTS`);
  only deleting removes the resource, and it is blocked while the resource is
  dirty, unpushed or unproven unless the person confirmed the loss. The
  desktop host applies these through `applySessionLifecycle` on the session's
  own Local or Worktree provider: closing a pane and disconnecting never reach
  a provider, stopping releases claims or leases, archiving keeps the resource,
  and deleting calls the provider's `remove` only once the plan allows it.

### Desktop client-only launch (adea#416)

- In desktop Settings › Machines, turn on Client-only mode and restart Adea
  to use it as a Direct Dev client. The preference is stored on this device.
  For a managed launch, `ADEA_DESKTOP_CLIENT_ONLY=1` selects client-only mode
  and `ADEA_DESKTOP_CLIENT_ONLY=0` selects full mode for that process. Both
  use the same device identity, paired machine directory and saved pairings. Direct discovery and
  pairing, remote project navigation and scoped peer operations use the normal
  encrypted Direct route.
- This launch excludes the local Dev Runtime host, Herdr Core startup, inbound
  Dev Runtime routes, automatic Pi/Cortana startup and automatic app MCP
  sidecar startup. A command requiring local execution gets an unavailable
  result with the `desktop.restartInFullMode` remediation action. Add Machine
  uses that action from the local machine list to offer only outbound Direct
  pairing during a client-only launch. It keeps nearby discovery and invites
  available without reading SSH roots or account peers. A pending access list does not
  hold the Add machine controls. For a signed-out or device-local desktop workspace,
  with or without client-only mode, the Machines page lists this computer and its SSH and
  Direct machines without querying account inventory or the relay. Signed out, it offers
  the sign-in that phones and account machines need.
  Forwarded SSH and account-relay execution are unavailable
  in this mode.
- If the macOS Keychain times out reading or creating the shared device seed,
  later seed-dependent requests keep the same typed refusal for 30 seconds.
  After that, the next request reads the same slot again. The Keychain must
  return a retained seed before callers can use it.
- To return to full mode, turn off Client-only mode and restart Adea with no
  environment override. Both modes use the same data directory and preserve
  existing Herdr sessions for full mode.

### Direct placement observations (adea#417)

- A full live Direct grant may request a capacity observation for one registered
  primary Git checkout on the paired host. The host re-proves the root bookmark
  and checkout identity before inspecting it and rechecks the registration and
  grant before returning the observation. It resolves Git's common directory
  relative to the checkout when Git reports a relative path. The request does
  not clone, fetch, start a session or admit work through an account relay or a
  forwarded SSH route.
- A checkout must have one supported origin, a named branch and a clean
  worktree. Its fingerprint covers the origin repository identity, branch and
  exact commit. The observation contains no paths, URLs or credential references.
  It reports OS and architecture, execution provider and native harness
  readiness, active and preparing session counts, and CPU, memory and
  checkout-volume usage. An active session has a live terminal or agent run,
  and a preparing one an agent that is still starting.
  Unavailable measurements are omitted.
- The desktop can request a read-only Direct placement plan for up to eight
  explicitly selected machine checkouts. Adea checks the reference fingerprint,
  observation freshness, requested OS, architecture, execution mode, harness
  readiness and capacity before projecting eligible candidates into the
  Control Plane Runtime SDK. It returns ranked choices, score reasons and
  machine exclusions. An observation is as old as the request for it on this
  computer's clock, since the machines' own clocks may differ. Unknown metrics
  and saturated candidates are excluded.
  Placement reports when a host is busy, access is missing, or a checkout is
  ineligible or changed. A stale confirmation asks the operator to compare again.
  Manual-only machines enter the candidate list only when explicitly chosen.
  The reference checkout is still observed to prove equivalence. A failed
  explicit choice produces no selected machine.
- The plan uses the existing encrypted Direct route. The SDK evaluates and
  ranks a local-to-each-host connection projection without starting a Control
  Plane connection. The plan does not change host preferences or create a
  session. A selected plan returns a single-use approval valid for 30 seconds.
  Confirmation rechecks the same host’s checkout, grant, mode and capacity
  immediately before dispatch. Planning and confirmation each require room for
  one more preparing session. The host reserves that capacity before starting
  asynchronous work and includes the reservation in its preparation count until
  the start returns. Local and Sandbox sessions keep the proved
  checkout. Worktree mode pins the proved commit and creates a worktree locally
  without a fetch or environment-file copy. Automatic Sandbox placement
  requires folder source to keep repository creation outside placement.
  A guest harness is excluded when its readiness cannot be proven. An uncertain
  start is not retried or redirected to another machine.
- On the desktop, choose **Choose a machine…** from a directly paired
  project's New session options. The project supplies the reference checkout.
  Choose the other project checkouts and their placement preferences, compare
  them, then confirm **Start session**. A change to the candidate checkouts
  invalidates the comparison, including an in-flight comparison. Adea shows
  reasons and exclusions before starting. The normal New session action continues to start on the project's
  owning machine.

### Sandbox sessions (adea#329)

- `dev.session.create` with `executionMode: 'sandbox'` asks the host's Sandbox
  provider first: a capability that is not ready refuses with its one-line
  state (`capability_unavailable`, or `unsupported_capability`) and nothing is
  recorded, in Sandbox or any other mode. The session starts from the
  project's main checkout; its sandbox is made in the background.
- The host can keep one warm sandbox for a future session with matching project,
  source and kits. A temporary Docker Sandboxes failure leaves the warm sandbox's
  record in place. To replace it, the host first verifies that the old one was
  removed.
- A failed create removes its half-made sandbox (`sbx rm --force`) and the
  `refs/sandboxes/<name>/*` refs and `sandbox-<name>` remote `sbx create
  --clone` left in the project; Dev view then removes the session, so no row
  is left, and says "Session didn't start" with the reason. That project
  resolves to no session while its failure stands (until the next start, or a
  session the person picks), so the center never moves to another live
  session instead. When that
  removal cannot be proven (Docker Sandboxes gone too), the session's
  `creating` record stays, so ADEA never forgets a sandbox it made: the
  provider's `reconcile`, run when the host starts and before each create,
  removes it once `sbx ls --json` answers and only then drops the record, and
  the same session's next create refuses until it is gone.
- Sandboxes are kept apart from this computer's tools and from each other's
  projects. Every create passes `--static-mcp none`: sbx's MCP gateway otherwise
  lets the guest attach any server registered on this computer, outside its
  network policy. A person still adds one with `sbx mcp load`. Claude Code's
  folder (`~/.claude`: sign-in, settings, hooks and chats) is shared by the
  sandboxes of one project only, under `sandboxes/claude-projects`. A sandbox
  made before this keeps its mounts until it is deleted; a warm one is never
  claimed.
- A `worktree` source is a clone too: the guest mounts neither the session's host
  worktree nor the project's git folder. Its commits are fetched into
  `refs/adea/sandboxes/<name>/<branch>` and the host worktree is moved to them,
  with no hook run, when a Source control read or commit finds a new one, and
  when the sandbox stops, restarts or is deleted. The worktree is left alone when
  the person's own changes are in the way, when it has commits of its own, or
  when it is on another branch; the commits then wait under that ref. Changes not
  committed in the guest stay there, and the project keeps a copy of them as one
  commit under `refs/adea/sandboxes/<name>/unsaved`: made after a Source control
  read (at most every 15 seconds) and at each stop, without touching the guest's
  index, branches or files. It leaves out ignored files, work inside submodules,
  and untracked files when they are over 200 MB together. When the sandbox was
  removed outside ADEA the session names that ref; it goes once the files are
  committed, or a delete saved them. A sandbox made before this keeps its mounts
  until it is deleted.
- A locked review (adea#452) is `dev.session.create` with `executionMode:
  'sandbox'` and `access: 'locked_read_only'`. The host refuses it
  (`unsupported_capability`, nothing recorded) unless `lockedReviewCapability`
  is ready: this computer, Sandbox, Docker Sandboxes ready, and an entry in
  `LOCKED_REVIEW_QUALIFICATIONS` for its platform, architecture and `sbx`
  version that proves every guarantee. A host no device run qualified is
  unsupported. A locked session is always a
  fresh `--clone` (the source is sbx's read-only mount), never a warm sandbox,
  never the project's Claude Code folder, with Claude Code's kit alone and an empty
  `GH_TOKEN` (sbx puts a placeholder in every guest). Before it is used, ADEA
  reads sbx's network policy and denies, for this sandbox only, every host it
  allows other than `LOCKED_REVIEW_HOSTS` (Claude Code's model API and sign-in):
  forges, package registries, other model providers and the relay behind a
  person's claude.ai connectors. Then `sbx ls --json` must list every mount
  read-only with `/run/sandbox/source` among them, the policy read again must
  hold every deny, and the guest's read-only lock check must find the source
  unwritable, no credential variable or git credential, and a set of forge,
  connector, registry and unlisted hosts refused; otherwise the sandbox is
  removed and the start fails with `lock_unproven`. A policy that cannot be
  read, or a rule so broad that denying it would cut off the model provider,
  fails the same way. A restart repeats the lock and its proof, and a sandbox
  that no longer passes is stopped again. The access is recorded on the session
  and the sandbox record and bound with the host and mode: a context or
  reconnect with other access is refused, a second prepare with other access
  is refused, and a child launch inherits it (`childLaunchAccess`). Routing
  offers only `LOCKED_REVIEW_TOOLS` (reads, Source control, the agent itself);
  every other tool reads "Locked review", distinct from a view grant's "View
  only". Saves, index changes, ports and previews are refused with their own
  reasons, and delete fetches nothing into the project. The New session menu
  offers Locked review under the modes, on this computer only, disabled with
  the capability's reason where it cannot start; it is never a default, and its
  row and tab carry a lock in place of the mode's folder. Its first terminal
  runs Claude Code, whatever the default harness is.
- `dev.sandbox.status` reports the session's sandbox (`preparing`, `ready`
  with its id and guest folder, `stopped` with `stoppedBy` and the `restart`
  action, `failed` with the provider's code and line). A sandbox still
  `preparing` after 15 s carries `waitingOn: 'docker_sandboxes'` while
  `sbx ls --json` does not answer within 5 s (its daemon down or restarting);
  only then does Dev view say "Waiting for Docker Sandboxes", otherwise it
  keeps "Preparing sandbox". A guest that answers without the session's folder is
  `failed`; one that does not answer is `unknown`. Dev view reads the session's
  context from it, again after 5 s while it is `unknown`.
  Until a Sandbox session's own context is read, its Files and Source control
  show loading and its Files bar names nothing: its worktree id names the host
  checkout it was cloned from, which is never listed for it.
  `dev.sandbox.restart` starts a stopped sandbox
  again; its files are kept, its panes start fresh: Dev view launches each
  open terminal pane again once the sandbox reads ready.
- The Sandbox provider publishes only host-loopback ports for a ready
  session's current generation. It removes the session's registered mappings
  before stopping, archiving, restarting or removing the sandbox. The cleanup
  targets each recorded host and guest port pair so that user-managed mappings
  are outside its scope. A stopped guest needs an explicit restart before it
  can publish again.
- Port inventory for a Sandbox session checks its checkout on the owning
  host, reads the guest's TCP listeners and returns records keyed to its current
  generation. With Python 3 and the Linux guest TCP table available, an
  unambiguous IPv4 wildcard or loopback listener on port 1024 or higher gets a
  verified ID tied to the guest's network namespace and socket inode. An IPv6
  wildcard or `::1` listener counts too when the port has no IPv4 one. Other
  listeners remain advisory. Paired inventory reads require full access and the selected session and
  checkout. The inventory response itself carries no forwarding URL.
- For a Local or Worktree session on a supported host, port inventory observes
  TCP listeners that IPv4 loopback reaches (an IPv4 loopback or wildcard bind, or
  an IPv6 wildcard bind, which also takes IPv4) and associates a listener
  with a terminal whose Herdr Core holder belongs to that session and checkout.
  The process ancestry, user and start identity must agree across the observations.
  A process that shares the socket of a process above it is a worker of that server,
  not a second listener.
  A port that several other processes report is left out of this scoped list. These
  records are advisory. A forwarding provider must recheck ownership at attach,
  and the Ports menu can open a discovered service only with an explicit preview
  lane supplied by its provider.
- The paired host's preview transport accepts an observed listener ID, session
  and checkout over the existing encrypted Direct Dev route. A full direct grant
  and a current Local, Worktree or Sandbox session are required. If the session
  ends while resolving the listener, no connection is opened. The execution
  provider connects only to IPv4 loopback on the selected port and rechecks the
  listener before forwarding bytes. For Sandbox, a fixed guest relay opens
  the connection inside the selected ready guest through Docker Sandboxes stdio,
  without publishing a host port. Up to eight preview checks may run in
  parallel per session. Lifecycle operations and those checks exclude each
  other. The guest output drains independently of its input pipe. Adea checks
  the guest is running before calling `sbx exec`. If an external stop races
  that call, Docker can start the guest, but a changed socket identity prevents the old selection from
  forwarding. Each connection is peer-owned, uses ordered bounded byte
  exchanges, and expires after 30 seconds idle. An exchange waits a moment for
  output, except while an upload is under way. Grant revocation, session
  archive or replacement, host detachment and explicit close release the
  connection. If an exchange detects that its lease or session is no longer
  current, the host closes the connection before replying. An uncertain
  exchange is never replayed. Account relay and forwarded SSH sessions have
  no preview transport through this handler.
- A controlling desktop can expose one such listener through its own IPv4
  loopback HTTP endpoint with a unique, unguessable `.localhost` host name.
  The endpoint checks the host and browser origin, forwards HTTP and WebSocket
  traffic through its authenticated byte connections, and closes its browser
  sockets when the preview closes. All previews of one machine share the eight
  connections it holds open; a request past them waits its turn. A connection
  carries one HTTP request after another and closes after a second unused, or at
  once when another request waits. The app keeps
  four previews; at the limit, the one no page has been connected to for
  longest (a minute at least) closes. An upstream loopback redirect to the same
  service is translated to the preview origin. Redirects to another local
  service are refused.
- In a directly paired session, Find dev servers queries the selected checkout.
  Preview port opens a verified listener in the system browser through the
  controlling desktop. Closing the preview or leaving the session releases the
  local endpoint.
- A terminal launch of Pi in a guest that lacks it downloads Pi's standalone
  Linux release. The download must finish successfully before extraction, and
  extraction must finish successfully before Pi starts. A failed installation
  reports its exit status in the terminal.
- Archiving a Sandbox session stops its sandbox and keeps it, whatever the
  session's `hasActivity`: closing one never deletes it, and the archive list
  never clears it. Only Delete on the archive shelf removes the sandbox.
  A session archived while its sandbox is being made, or while another step runs
  on it, is stopped and archived once that ends; one restored while its sandbox
  is still stopping comes back stopped, never archived.
  Archive keeps `refs/sandboxes/<name>/*` in the project too. The
  `sandbox-<name>` remote and its `refs/remotes/sandbox-<name>/*` go while the
  sandbox is stopped: that is `sbx stop`'s own behaviour (device run, sbx
  0.55.0), and `sbx run -d` restores them. A restored session reads stopped
  with Restart, which runs `sbx run -d`; Delete starts a stopped sandbox the
  same way before it exports the session's work.
- Delete exports every part of the work the guest's `git status
  --untracked-files=all` names into `<data>/dev-runtime/sandboxes/handoff/<name>/`:
  `commits.patch` (`git format-patch` after the session's start),
  `branches.bundle` (a git bundle of every guest branch and stash, when another
  branch, a stash or a merge holds commits the patches leave out),
  `submodules.tar` (each submodule with work no remote has, and its git folder),
  `changes.diff` (changes to tracked files, binary), `staged.diff` (the staged
  version, when a staged file was changed again), `untracked.tar`
  with `untracked.txt` (untracked files that are not ignored, byte for byte;
  read first, and no export step changes the guest's index),
  and the branch under `refs/adea/sandboxes/<name>/*` when the sandbox remote
  answers. A part that cannot be written refuses the delete and keeps the
  sandbox; a fetched branch never stands in for uncommitted or untracked work
  (#336 Q18). A sandbox already gone has nothing to export. A delete, and the
  read before it, wait for a stop or another read still running. Before the person
  confirms, Settings › Archived sessions reads `dev.session.get
  { includeWork: true }`: `RuntimeSession.work` counts the guest's uncommitted
  and untracked files and commits (`unknown` when the guest does not answer; none
  for a folder source, whose files stay on this computer, and no commits the
  host worktree of a `worktree` source already has),
  read with the sandbox started for the read and stopped again, and the
  confirmation names them.
- A closed Worktree session is always archived, never deleted, whatever its
  `hasActivity`: its worktree keeps every file after the archive, and the
  archived session is the way back to it (#336 Q32). The archive list never
  clears one.
- A Worktree session's own worktree (an ADEA worktree no other session uses)
  goes through the archive with it: archiving the session archives the
  worktree, unless another live session works there; restoring restores it;
  Delete saves the worktree's uncommitted tracked changes (`changes.diff`, and
  `staged.diff` when a file was staged and then changed or deleted again) and
  untracked files (`untracked/` with `untracked.txt`) into
  `<data>/dev-runtime/worktrees/handoff/<worktree id>/`, then removes the
  worktree folder through the cleanup plan with `workSaved` (dirty and
  push-state blockers waived only because the work was saved and the branch,
  with its commits, stays; never with `delete_branch`). A part that cannot be
  saved refuses the delete, and so does a submodule with changes: a diff names
  its commit, not its work. After Remove project the folder is no longer ADEA's:
  Delete removes the session only. `RuntimeSession.work` names the `environment` and
  the `savedTo` folder, which the confirmation and the outcome show. Closing a
  worktree's row or tab in the Dev view (Archive, Close, ×, Alt+Shift+W)
  closes its sessions; a row with no session archives the worktree itself.
- `dev.terminal.create` for a Sandbox session runs the provider's pane launch
  on a host PTY (`sbx exec -it <name> tmux new-session -A -s <pane> -c <guest
  folder>`, the SSH agent dropped, never kept as a host shell). A pane whose
  guest tmux session outlived its terminal (an app or terminal host restart)
  is reattached by the next terminal opened. Harness launches are refused.
- `dev.sandbox.guest` is the guest bridge (adea#338): `dev.files.list`,
  `stat`, `read`, `search`, `find` and `dev.git.status`, `diff`, `history`
  are answered by `sbx exec` in the guest folder the session's record holds.
  `dev.sandbox.saveFile` saves up to 32 KiB of text to an existing file through
  that session's guest. It requires the guest generation, checkout and full file
  identity from a complete read. The guest verifies the original and replacement
  digests, writes into a temporary file in the same directory and renames it after
  rechecking the destination. File content travels through standard input. No
  lifecycle operation starts during a save, an index change or a port read; the
  session's state, reads, previews and other saves go on beside them.
- `dev.sandbox.gitIndex` stages and unstages whole files or commits the staged
  index in the selected Sandbox checkout. The host requires the guest generation,
  checkout, index fingerprint and branch observed by Source Control. The guest
  uses Git's index lock and a private index copy, then atomically replaces the real
  index. Git runs normal commit hooks in the guest. A Worktree sandbox from
  before its clone must resolve its Git metadata under the repository's mounted common directory.

### Local and Worktree providers (adea#327, adea#328)

The desktop host registers one provider per mode it serves
(`apps/desktop/shell/src/dev-runtime/execution/`), both over the one #165
worktree service, and both only for this host: a request naming another
machine is `unsupported_mode`, and a context whose host or mode differs from
the provider's is `immutable_execution`.

- **Local** prepares on the project's primary worktree record: every Local
  session, and every pane of each, gets the same `checkout` resource. Nothing
  in the checkout is created, reset or moved; stopping, archiving and removing
  a Local session end its GitButler claims and never delete the checkout. Its
  capability carries the shared-folder note (`LOCAL_SHARED_FOLDER_NOTE`, also
  the Local row's tooltip in New session) and recommends GitButler while it is
  absent. Both providers read this host's #330 prerequisite service through
  `MachinePrerequisites` (`execution/prerequisites.ts`): a mode needs setup
  only for a prerequisite it requires (`PREREQUISITE_MODE_REQUIREMENTS`), so
  Local runs without Git or GitButler and Worktree needs Git. Installing
  GitButler takes an explicit `{ approved: true }` and starts the same approved
  job as Settings › Machines › Execution. Local is supported on every
  platform; on Windows it runs without GitButler, which is unsupported there.
- With GitButler managing the checkout, each session keeps its own GitButler
  branch and turn-end commits (`gitbutler/session-branches.ts`). GitButler
  branches separate commits, not files. A change no tool call claimed is
  committed to a session's branch only when no other session's turn
  overlapped and no other session typed into a terminal in that checkout
  during the turn or in the 10 minutes before it (`terminalActivity`, fed by
  `onSessionInput`): a raw shell or TUI agent reports no tool locations, so
  its writes are left uncommitted for the person rather than guessed.
- **Worktree** creates one managed worktree per session from the chosen ref
  (else the project's `defaultBaseRef`, else the repository's default branch)
  in the worktree register's base directory, with idempotency key
  `execution-session:<sessionId>` so a retry reuses it; or adopts an existing
  worktree (`adoptPath`). Panes attach with leases owned by
  `session:<sessionId>/<kind>:<id>`, all on the one path; stopping the session
  (closing its tab) releases its leases and the startup lease. A failed
  include copy or bootstrap returns a `failed` context on the kept worktree;
  `retrySetup` reruns the bound bootstrap. Archive is lossless. Remove plans
  the service's cleanup (quarantine, unregister, delete quarantine; never the
  branch) and refuses with `provider_failed`, `providerCode: cleanup_blocked`
  and the blocker codes (`dirty`, `unpushed`, `leased`, ...) while any hold;
  an adopted worktree is let go and nothing is deleted. `resume` returns the
  exact recorded worktree or `failed`; it never substitutes the base
  checkout. `handoff` reports branch, base and head for merge-back or a merge
  request through the existing `dev.worktree.merge*` operations.

## Stable identifiers

All externally visible IDs are opaque lowercase UUIDs unless an upstream
contract already supplies an opaque stable ID. IDs are never paths, PIDs,
branch names, URLs, or array indexes.

| ID                      | Identity                                                     |
| ----------------------- | ------------------------------------------------------------ |
| `projectId`             | cloud project id a local binding is keyed by                 |
| `repoId`                | canonical repository/common-dir identity on one runtime node |
| `worktreeId`            | never-reused checkout identity                               |
| `runtimeSessionId`      | canonical Dev/Chat session                                   |
| `bookmarkId`            | M10-minted authorized root grant                             |
| `credentialRefId`       | vault-held credential reference, never the secret            |
| `accountProfileId`      | reusable device-wide harness account profile (ids only)      |
| `shellProfileId`        | named host-admitted shell configuration                      |
| `profilePolicyId`       | named browser lane-permission policy                         |
| `terminalId`            | one PTY lifecycle within a session                           |
| `harnessInstallationId` | discovered harness on one runtime node                       |
| `harnessRunId`          | one launch/resume generation                                 |
| `leaseId`               | ownership lease for a runtime resource                       |
| `browserLaneId`         | one browser/profile lifecycle                                |
| `deviceSessionId`       | one responsive/simulator/device attachment                   |
| `processRecordId`       | Adea launch identity, not PID                                |
| `cleanupJobId`          | durable cleanup transaction                                  |
| `requestId`             | one command attempt                                          |
| `idempotencyKey`        | one logical mutation across retries                          |

Records containing both ID and path MUST prove they resolve to the same
canonical object. A mismatch is `identity_mismatch`; neither value wins.

## Core domain model

The shared type module MUST express at least the following fields. Names may be
split into smaller interfaces, but meaning and required bindings cannot change.

```ts
type ProjectState = 'importing' | 'cloning' | 'scanning' | 'ready' | 'archived' | 'failed'
type RepoState = 'authorizing' | 'ready' | 'unavailable' | 'stale' | 'refreshing'
type WorktreeState =
  | 'discovered'
  | 'authorizing'
  | 'creating'
  | 'bootstrapping'
  | 'ready'
  | 'archived'
  | 'merging'
  | 'conflicted'
  | 'cleanup_planned'
  | 'quiescing'
  | 'teardown'
  | 'quarantined'
  | 'unregistered'
  | 'deleting'
  | 'branch_cleanup'
  | 'cleaned'
  | 'blocked'
  | 'partial'
  | 'recovery_required'
  | 'failed'

type StepState = 'not_started' | 'running' | 'completed' | 'failed' | 'cancelled'
type RuntimeSessionState =
  | 'preparing'
  | 'ready'
  | 'active'
  | 'disconnected'
  | 'completed'
  | 'failed'
  | 'cancelled'
type HarnessRunState =
  | 'resolving'
  | 'starting'
  | 'working'
  | 'awaiting_input'
  | 'awaiting_approval'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'disconnected'
  | 'unknown'
type TerminalState = 'creating' | 'running' | 'detached' | 'terminating' | 'exited'
type BrowserLaneState =
  | 'provisioning'
  | 'ready'
  | 'navigating'
  | 'suspended'
  | 'closing'
  | 'closed'
  | 'crashed'
  | 'recovering'
type DeviceSessionState =
  | 'discovering'
  | 'available'
  | 'starting'
  | 'attached'
  | 'suspended'
  | 'stopping'
  | 'stopped'
type CleanupJobState =
  | 'draft'
  | 'preflighted'
  | 'approved'
  | 'running'
  | 'quiescing'
  | 'teardown'
  | 'quarantined'
  | 'unregistered'
  | 'deleting'
  | 'branch_cleanup'
  | 'rolled_back'
  | 'completed'
  | 'blocked'
  | 'partial'
  | 'recovery_required'

type DevCapability =
  | 'dev.project.read'
  | 'dev.project.manage'
  | 'dev.repo.read'
  | 'dev.repo.manage'
  | 'dev.worktree.read'
  | 'dev.worktree.manage'
  | 'dev.terminal.attach'
  | 'dev.terminal.input'
  | 'dev.terminal.manage'
  | 'dev.session.read'
  | 'dev.session.manage'
  | 'dev.summary.read'
  | 'dev.files.read'
  | 'dev.files.write'
  | 'dev.git.read'
  | 'dev.git.write'
  | 'dev.browser.read'
  | 'dev.browser.control'
  | 'dev.browser.cookies'
  | 'dev.device.read'
  | 'dev.device.control'
  | 'dev.github.read'
  | 'dev.github.write'
  | 'dev.resources.configure'
  | 'dev.resources.read'
  | 'dev.resources.stop'
  | 'dev.resources.stopForeign'
  | 'dev.cleanup.approve'
  | 'dev.computeruse.control'
  | 'dev.computeruse.read'
  | 'dev.gitlab.read'
  | 'dev.gitlab.write'
  | 'dev.harness.manage'
  | 'dev.harness.read'
  | 'dev.machine.manage'
  | 'dev.machine.read'
  | 'dev.machine.write'
  | 'dev.memory.propose'
  | 'dev.resources.janitor'
  | 'dev.appearance.read'
  | 'dev.appLibrary.manage'

type Scope = {
  accountId: string
  workspaceId: string
  runtimeNodeId: string
}

// A local repository binding for one cloud project. `id` is the cloud
// project id the client supplies; names, order, and grouping belong to the
// cloud project record, never to the register.
type Project = {
  id: string
  scope: Scope
  repoIds: string[]
  repos?: ProjectRepoBinding[]
  preferredRuntimeNodeId?: string
  defaultBaseRef?: string
  bootstrapWorkflowId?: string
  defaultHarnessId?: string
  executionMode?: 'local' | 'worktree' | 'sandbox' // overrides the machine's default
  lifecycle: ProjectState
  version: number
}

type RedactedRemote = {
  provider: 'github' | 'gitlab' | 'other'
  host: string
  ownerPath: string
  displayUrl: string
}

// An import binds a repository to the bookmark that proves it; a remote-only
// project (`dev.project.clone`) binds a managed bare clone, which no user
// bookmark covers.
type ProjectRepoBinding =
  | { repoId: string; rootBookmarkId: string; canonicalRoot: string }
  | { repoId: string; canonicalRoot: string; layout: 'bare_managed' }

type Repo = {
  id: string
  scope: Scope
  kind: 'git' | 'folder'
  lifecycle: RepoState
  canonicalRoot: string
  // Absent for an ordinary checkout; `bare_managed` for a managed bare clone
  // (no primary working tree; its canonical root is also its git common dir).
  layout?: 'bare_managed'
  gitCommonDirIdentity?: FileIdentity
  remote?: RedactedRemote
  defaultRef?: string
  projectIds: string[]
  version: number
}

type Worktree = {
  id: string
  scope: Scope
  // primary = the repository's own checkout (ADR 0011); managed = created by
  // Adea; external = adopted after gitdir proof.
  kind: 'primary' | 'managed' | 'external'
  repoId: string
  projectId: string
  canonicalRoot: string
  rootIdentity: FileIdentity
  provenance: 'adea' | 'external'
  branchRef?: string
  title?: string // local display title; workspace private, never leaves the device
  taskId?: string // opaque cloud task id link
  baseRef?: string
  baseSha?: string
  headRef?: string
  headSha?: string
  lifecycle: WorktreeState
  bootstrap: StepState
  archived: boolean
  generation: number
  version: number
}

type RuntimeSession = {
  id: string
  scope: Scope
  projectId: string
  repoId: string
  worktreeId: string
  displayName?: string
  terminalId?: string
  taskId?: string
  agentProfileId?: string
  agentProfileVersion?: number
  harnessInstallationId?: string
  activeHarnessRunId?: string
  lifecycle: RuntimeSessionState
  archived: boolean
  hasActivity?: boolean // false at create; true once a line, prompt or agent turn happened
  projection: 'structured' | 'authenticated_hook' | 'terminal_fallback'
  generation: number
  version: number
}

type Lease = {
  id: string
  scope: Scope
  worktreeId: string
  ownerKind: 'terminal' | 'harness' | 'browser' | 'device' | 'server' | 'editor'
  ownerId: string
  generation: number
  state: 'active' | 'suspect' | 'expired' | 'released'
  acquiredAt: string
  heartbeatAt: string
  expiresAt?: string
}

type RuntimeEventKind =
  | 'session.created'
  | 'session.starting'
  | 'session.ready'
  | 'session.disconnected'
  | 'session.resumed'
  | 'session.completed'
  | 'session.failed'
  | 'session.cancelled'
  | 'run.created'
  | 'run.starting'
  | 'run.ready'
  | 'run.disconnected'
  | 'run.resumed'
  | 'run.completed'
  | 'run.failed'
  | 'run.cancelled'
  | 'turn.user_input'
  | 'turn.assistant_delta'
  | 'turn.assistant_message'
  | 'turn.reasoning_summary'
  | 'turn.method_step_summary'
  | 'turn.result'
  | 'attachment.added'
  | 'attachment.removed'
  | 'tool.requested'
  | 'tool.started'
  | 'tool.progress'
  | 'tool.completed'
  | 'tool.failed'
  | 'approval.requested'
  | 'approval.resolved'
  | 'approval.expired'
  | 'question.requested'
  | 'question.resolved'
  | 'question.expired'
  | 'file.observed'
  | 'checkpoint.observed'
  | 'checkpoint.restore_requested'
  | 'checkpoint.restore_resolved'
  | 'checkpoint.restore_failed'
  | 'subagent.observed'
  | 'usage.observed'
  | 'commands.available'
  | 'queue.updated'
  | 'terminal.command_started'
  | 'terminal.command_finished'
  | 'terminal.cwd_changed'
  | 'terminal.transcript_reference'
  | 'capability.degraded'
  | 'capability.restored'

type FileIdentity = {
  device?: string
  inode?: string
  birthtimeNs?: string
  mtimeNs: string
  size: string
  contentSha256?: string
}

// A RootBookmark is a durable grant that a directory or repository root has
// been authorized by the owner. The host mints bookmarks through
// `dev.project.authorizeRoot` (the add-project authorize dialog over the
// scope-bound channel; the roots authority records its own single-use
// issuance so no caller supplies an approval reference) and revokes them;
// every other slice only consumes the resulting grants.
type RootBookmark = {
  id: string
  scope: Scope
  label: string
  kind: 'directory' | 'repository'
  canonicalRoot: string
  rootIdentity: FileIdentity
  state: 'active' | 'stale' | 'revoked'
  generation: number
  version: number
}

// A CredentialRef identifies vault-held credential material without exposing
// it. The secret never enters a command body, reply, event, or log.
type CredentialRef = {
  id: string
  scope: Scope
  label: string
  host: string
  kind: 'git_https' | 'github_token' | 'ssh_key' | 'other'
  state: 'ready' | 'expired' | 'revoked' | 'unknown'
  version: number
}

// A ShellProfile is a named, host-admitted shell configuration offered to
// dev.terminal.create. Hosts mint builtin profiles; user profiles live under
// the runtime data directory.
type ShellProfile = {
  id: string
  scope: Scope
  label: string
  argv: string[]
  envAllowlistKeys: string[]
  builtin: boolean
  version: number
  login?: boolean // the account's login shell (getpwuid, then $SHELL)
  integration?: boolean // Adea's authenticated shell wrapper runs in it
}

// A ProfilePolicy is a named lane-permission policy: which lane permissions
// (downloads, uploads, clipboard, camera, microphone, geolocation,
// notifications, popups, certificate exceptions) lanes created under it allow
// by default. Hosts mint policies; lanes record which one they used.
type ProfilePolicy = {
  id: string
  scope: Scope
  label: string
  allowedPermissions: string[]
  version: number
}

// A CleanupJobRecord summarizes one cleanup attempt for listing and
// rediscovery after a restart; the MutationPlan and CleanupResult replies
// remain authoritative.
type CleanupJobRecord = {
  id: string
  scope: Scope
  worktreeId: string
  state: CleanupJobState
  createdAt: string
  observedAt: string
  generation: number
  version: number
}

type AgentProfileRef = {
  id: string
  version: number
  displayName: string
  capabilityPolicyVersion: number
}

type HarnessInstallation = {
  id: string
  scope: Scope
  executableIdentity: string
  executableLabel: string
  protocol: 'native' | 'acp' | 'pty'
  version?: string
  auth: 'ready' | 'required' | 'expired' | 'unknown'
  health: 'healthy' | 'degraded' | 'unhealthy' | 'unknown'
  capabilities: string[]
  models: HarnessModel[]
  observedAt: string
  generation: number
}

type HarnessPreference = {
  scope: Scope
  harnessInstallationId: string
  enabled: boolean
  sortKey: string
  projectId?: string
  default: boolean
  agentProfileId?: string
  modelId?: string
  nativeSettings?: boolean
  version: number
  rootDefault?: true
}

type HarnessRun = {
  id: string
  scope: Scope
  runtimeSessionId: string
  installationId: string
  agentProfile: AgentProfileRef
  modelId?: string
  /** Present when launched with the attachTerminal intent (#400). */
  terminalId?: string
  terminalGeneration?: number
  /** The harness's own conversation id (Claude Code session UUID, Pi session id, OpenCode ses_ id). */
  nativeConversationId?: string
  /** The run whose conversation this run resumed (launchHarness `resumeFromHarnessRunId`). */
  resumedFrom?: string
  /** The isolated provider account it launched under (launchHarness `providerProfileId`). */
  providerProfileId?: string
  state: HarnessRunState
  generation: number
  startedAt?: string
  finishedAt?: string
  version: number
  /** Typed launch diagnostics, counts only (ADR 0012 memory preamble). */
  diagnostics?: Array<{
    code: 'memory_truncated'
    includedEntries: number
    omittedEntries: number
    limitBytes: number
  }>
}

type ProcessRecord = {
  id: string
  scope: Scope
  runtimeSessionId?: string
  worktreeId?: string
  ownerKind: 'terminal' | 'harness' | 'server' | 'browser' | 'device' | 'bootstrap' | 'git'
  ownerId: string
  pid: number
  startIdentity: string
  executableIdentity: string
  processGroupIdentity?: string
  generation: number
  state: 'starting' | 'running' | 'stopping' | 'exited' | 'unknown'
}

type PortRecord = {
  id: string
  scope: Scope
  protocol: 'tcp' | 'udp'
  host: string
  port: number
  owner: 'adea' | 'external' | 'unknown'
  processRecordId?: string
  runtimeSessionId?: string
  generation?: number
  // Present only when the host matched the service to a ready task-owned lane.
  preview?: {
    browserLaneId: string
    url: string
  }
  state: 'observed' | 'stale' | 'gone'
  observedAt: string
}

type TerminalRecord = {
  id: string
  scope: Scope
  runtimeSessionId: string
  worktreeId: string
  sidecarId: string
  processRecordId: string
  state: TerminalState
  health: 'healthy' | 'degraded' | 'replay_required' | 'faulted'
  lastSeq: string
  generation: number
  shellProfileId?: string // the host-admitted ShellProfile the terminal started with
}

type BrowserLane = {
  id: string
  scope: Scope
  runtimeSessionId: string
  kind: 'human_embedded' | 'task_owned' | 'user_context'
  profileId: string
  state: BrowserLaneState
  automationOwner: 'none' | 'agent' | 'human_takeover'
  generation: number
}

type DeviceSession = {
  id: string
  scope: Scope
  runtimeSessionId: string
  inventoryId: string
  kind: 'responsive' | 'ios_simulator' | 'android_emulator' | 'physical'
  state: DeviceSessionState
  processRecordId?: string
  generation: number
}

type HarnessModel = {
  id: string
  displayName: string
  capabilities: string[]
}

type CleanupBlocker = {
  code: DevErrorCode
  resourceId?: string
  message: string
}

type CleanupStepKind =
  | 'stop_owned_resource'
  | 'run_teardown'
  | 'quarantine_worktree'
  | 'unregister_worktree'
  | 'delete_quarantine'
  | 'delete_branch'
  | 'prune_retained_data'

// `dev.worktree.cleanupPlan` answers a `MutationPlan` whose steps are cleanup
// step kinds; the host keeps the observed facts and binds them by `digest`.
type CleanupStepResult = {
  stepId: string // the CleanupStepKind
  state: 'pending' | 'completed' | 'failed' | 'rolled_back' // a skipped step reads `pending`
  message?: string
  observedAt: string
}

type CleanupResult = {
  cleanupJobId: string
  state: 'completed' | 'partial' | 'blocked' | 'recovery_required'
  stepResults: CleanupStepResult[]
  observedAt: string
}

type ArchiveRecord = {
  id: string
  scope: Scope
  runtimeSessionId: string
  worktreeId: string
  state: 'archived' | 'restoring' | 'restored'
  archivedAt: string
  archivedBy: string
  reason?: string
  generation: number
  restoredAt?: string
}

type CleanupPolicy = {
  id: string
  scope: Scope
  projectId: string
  version: number
  state: 'draft' | 'approved' | 'disabled' | 'expired' | 'superseded'
  approvedBy?: string
  approvedAt?: string
  expiresAt?: string
  predicates: Array<
    | { kind: 'clean' }
    | { kind: 'pushed' }
    | { kind: 'pull_request_merged' }
    | { kind: 'no_active_leases' }
    | { kind: 'no_active_owned_resources' }
    | { kind: 'archived_for'; seconds: number }
  >
  allowedSteps: CleanupStepKind[]
}

type PaneLeaf = {
  kind: 'leaf'
  id: string
  pane: 'terminal' | 'editor'
  resourceId?: string
  title?: string // the name a person gave the pane, at most 80 characters
}
type PaneSplit = {
  kind: 'split'
  id: string
  direction: 'row' | 'column'
  ratio: number
  children: readonly [PaneNode, PaneNode]
}
type PaneNode = PaneLeaf | PaneSplit

type DevUtilityPane = 'files' | 'source_control' | 'browser' | 'devices' | 'agents' | 'history'
type DevUtilityPreference = {
  pane: DevUtilityPane
  side: 'left' | 'right'
  order: number
  visible: boolean
  size: number
  lastNonzeroSize: number
  fullWidth: boolean
}

// V1 is the foundation format merged by #447. It remains readable only so the
// client can migrate it without losing an unread value.
type DevLayoutPreferencesV1 = {
  schemaVersion: 1
  scope: Scope
  projectId: string
  runtimeSessionId: string
  center: PaneNode
  utility: Array<{
    pane: DevUtilityPane
    side: 'left' | 'right'
    visible: boolean
    size: number
    lastNonzeroSize: number
  }>
  focusMode: boolean
  focusTargetId?: string
}

// V2 is the first implementation-complete format. The six utility panes are
// present exactly once. At most one pane is visible per side; both sides may be
// visible simultaneously. No utility field confers runtime authority.
type DevLayoutPreferencesV2 = {
  schemaVersion: 2
  scope: Scope
  projectId: string
  runtimeSessionId: string
  center: PaneNode
  utility: readonly [
    DevUtilityPreference,
    DevUtilityPreference,
    DevUtilityPreference,
    DevUtilityPreference,
    DevUtilityPreference,
    DevUtilityPreference,
  ]
  focusMode: boolean
  focusTargetId?: string // MUST identify a leaf in center, never a split node
}

type WorkspacePath = {
  worktreeId: string
  rootIdentity: FileIdentity
  relativePath: string // normalized slash-separated, no empty/. /.. /NUL/absolute prefix
}
type LeaseOwnerKind = Lease['ownerKind']
type RedactedRemoteInput = {
  provider: RedactedRemote['provider']
  host: string
  ownerPath: string
  repository: string
}
type ProjectMutableFields = Partial<
  Pick<
    Project,
    'preferredRuntimeNodeId' | 'defaultBaseRef' | 'bootstrapWorkflowId' | 'defaultHarnessId'
  >
> & { executionMode?: Project['executionMode'] | null } // null clears the override
type CapabilitySnapshot = {
  scope: Scope
  granted: DevCapability[]
  unavailable: Array<{ capability: DevCapability; reason: DevErrorCode }>
  channelGeneration: number
  observedAt: string
}
type MutationPlan = {
  id: string
  operation: DevOperation
  scope: Scope
  resource: { kind: string; id: string; generation: number }
  factVersions: Record<string, string>
  steps: Array<{
    id: string
    kind: string
    targetId: string
    dependsOn: string[]
  }>
  blockers: CleanupBlocker[]
  consequences?: Array<{ kind: string; blocking: boolean; detail: string }> // display only
  requiredApprovalIds: string[]
  digest: string
  expiresAt: string
}
type ProjectScanEntry = {
  name: string
  relativeDir: string
  manifestPath: string
  packageManager: 'npm' | 'pnpm' | 'yarn' | 'bun' | 'cargo' | 'pip' | 'poetry' | 'uv' | 'unknown'
  languages: string[]
  suggestedScripts: string[] // names only; the host never runs them
  diagnostics: string[]
}
type ProjectScanPage = {
  rootBookmarkId: string
  items: ProjectScanEntry[]
  partial: boolean
  diagnostics: string[]
  nextCursor?: string // binds the cached fingerprint
  observedAt: string
}
type RepoInspection = {
  repo: Repo
  rootIdentity: FileIdentity
  headRef?: string
  headSha?: string
  dirty: boolean
  insideGitRoot?: string // a plain folder inside a Git repository: that repository's root
  observedAt: string
}
type WorktreeOperation = {
  operationId: string
  worktree: Worktree
  step: string
  state: StepState
  nextRetryAt?: string
}

type FileEntry = {
  path: WorkspacePath
  identity: FileIdentity
  kind: 'file' | 'directory' | 'symlink' | 'special'
  size: string
  observedAt: string
}
type FileReadResult = {
  entry: FileEntry
  offset: string
  bytes: Uint8Array
  eof: boolean
  eol: 'lf' | 'crlf' | 'mixed' | 'none'
  encoding: 'utf8' | 'binary'
}
type FileWriteResult = {
  entry: FileEntry
  previousIdentity: FileIdentity
  atomic: true
}
type FileMutationResult = {
  path: WorkspacePath
  previousIdentity: FileIdentity
  state: 'deleted'
}
type SearchMatch = {
  path: WorkspacePath
  identity: FileIdentity
  line: number
  column: number
  preview: string
  ranges: Array<{ start: number; end: number }>
}
type ExternalOpenResult = {
  accepted: true
  path: WorkspacePath
  applicationLabel?: string
  position?: { line: number; column: number }
}

type GitStatus = {
  worktreeId: string
  headRef?: string
  headSha?: string
  indexSha: string
  entries: Array<{
    path: WorkspacePath
    staged: string
    unstaged: string
    untracked: boolean
  }>
  observedAt: string
}
type GitCommit = {
  sha: string
  parents: string[]
  authorName: string
  authoredAt: string
  subject: string
  body?: string
}
type DiffHunk = {
  path: WorkspacePath
  oldPath?: WorkspacePath
  oldStart: number
  oldLines: number
  newStart: number
  newLines: number
  lines: Array<{ kind: 'context' | 'add' | 'delete'; text: string }>
}
type GitFetchResult = {
  remoteName: string
  before: Record<string, string>
  after: Record<string, string>
  observedAt: string
}
type GitCheckpoint = {
  id: string
  worktreeId: string
  baseSha?: string
  treeSha: string
  createdAt: string
  label?: string
}
type GitPushResult = {
  repoId: string
  worktreeId: string
  ref: string
  remoteName: string
  headSha: string
  remoteSha: string
  forced: boolean
  upstreamSet: boolean
  observedAt: string
}

type BrowserTarget = {
  id: string
  browserLaneId: string
  type: 'page' | 'frame' | 'worker'
  url: string
  title: string
  generation: number
}
type BrowserNavigation = {
  browserLaneId: string
  targetId: string
  finalUrl: string
  status?: number
  generation: number
  observedAt: string
}
type BrowserAnnotationInput = {
  targetId: string
  kind: 'point' | 'rect' | 'text'
  x: number
  y: number
  width?: number
  height?: number
  text?: string
}
type BrowserAnnotation = BrowserAnnotationInput & {
  id: string
  screenshotId: string
  createdAt: string
}
type BrowserInspection = {
  targetId: string
  nodeId?: string
  role?: string
  name?: string
  bounds?: { x: number; y: number; width: number; height: number }
  element?: {
    tag: string
    elementId?: string
    classes: string[]
    selector: string
    html: string
    text: string
  }
  observedAt: string
}
type BrowserDiagnostic = {
  id: string
  level: 'info' | 'warning' | 'error'
  category: 'console' | 'network' | 'crash' | 'policy'
  message: string
  observedAt: string
}
// Page<BrowserDiagnostic> plus the ring's epoch: a new value each time the host builds the lane's
// diagnostics ring again (row ids and cursors restart), so a reader holding another epoch reads
// the ring from its start.
type BrowserDiagnosticsPage = {
  items: BrowserDiagnostic[]
  nextCursor?: string
  epoch?: string
  observedAt: string
}
type ScreenshotRef = {
  id: string
  scope: Scope
  ownerId: string
  laneKind: 'human_embedded' | 'task_owned' | 'user_context' | 'device'
  profileId?: string
  origin: string
  viewport: { width: number; height: number; deviceScaleFactor: number }
  redacted: boolean
  contentType: 'image/png' | 'image/jpeg' | 'image/webp'
  byteLength: string
  width: number
  height: number
  sha256: string
  expiresAt: string
}
type CookieImportResult = {
  browserLaneId: string
  imported: number
  skipped: number
  rolledBack: boolean
  observedAt: string
}
type DeviceInventoryItem = {
  id: string
  kind: DeviceSession['kind']
  name: string
  platform: string
  state: 'available' | 'busy' | 'offline' | 'unauthorized'
  generation: number
  observedAt: string
}
type DevicePlatformCapability = {
  platform: 'ios' | 'android'
  state: 'available' | 'unavailable'
  missingPiece?: 'xcrun_simctl' | 'adb' | 'android_emulator'
  observedAt: string
}
type DeviceCapabilityReport = {
  items: DevicePlatformCapability[] // exactly one row for each platform
  observedAt: string
}

// The GitHub DTOs also carry GitLab projects and merge requests.
type GitHubAccount = {
  provider: 'github' | 'gitlab'
  host: string
  login: string
  name?: string
  profileUrl?: string
  avatarUrl?: string
  observedAt: string
}
type GitHubRepository = {
  repoId: string
  provider: 'github' | 'gitlab'
  host: string
  owner: string
  name: string
  fullName: string
  defaultBranch: string
  url: string
  visibility: 'public' | 'private'
  fork: boolean
  freshness: 'fresh' | 'stale'
  observedAt: string
  defaultBranchHead?: { sha: string; checks: GitHubCheckRollupState }
}
type GitHubIssue = {
  id: string
  number: number
  title: string
  state: 'open' | 'closed'
  url: string
  labels: string[]
  milestone?: string
  updatedAt: string
}
type GitHubMilestone = {
  id: string
  number: number
  title: string
  state: 'open' | 'closed'
  dueOn?: string
  openIssues: number
  closedIssues: number
  url: string
}
type GitHubCheck = {
  id: string
  name: string
  status: 'queued' | 'in_progress' | 'completed'
  conclusion?:
    | 'success'
    | 'failure'
    | 'neutral'
    | 'cancelled'
    | 'skipped'
    | 'timed_out'
    | 'action_required'
    | 'stale'
  title?: string
  detailsUrl?: string
  startedAt?: string
  completedAt?: string
}
type GitHubPullRequest = {
  id: string
  repoId: string
  number: number
  host: string
  owner: string
  repo: string
  title: string
  body?: string
  state: 'open' | 'closed' | 'merged'
  draft: boolean
  headRef: string
  headSha: string
  baseRef: string
  baseSha: string
  authorLogin?: string
  url: string
  mergeable: 'mergeable' | 'conflicting' | 'unknown'
  reviewDecision?: 'approved' | 'changes_requested' | 'review_required'
  aheadBehind?: GitHubAheadBehind
  labels: string[]
  version: number
  updatedAt: string
  observedAt: string
  reconciled?: boolean
  headBranchDeleted?: boolean
}

type ResourceMetric = {
  ownerId: string
  cpuPercent?: number
  residentBytes?: string
  readBytes?: string
  writeBytes?: string
  observedAt: string
  confidence: 'authoritative' | 'measured' | 'estimated'
  processRecordId?: string
  runtimeSessionId?: string
  worktreeId?: string
  generation?: number
}
type UsageRecord = {
  id: string
  ownerId: string
  provider: string
  quantity: string
  unit: string
  costMicros?: string
  source: 'official_api' | 'harness_protocol' | 'local_transcript_estimate'
  confidence: 'authoritative' | 'measured' | 'estimated'
  observedAt: string
  accountLabel?: string
  period?: { from: string; to: string }
  remaining?: string
  capturedAt?: string
  expiresAt?: string
  failure?: { code: DevErrorCode; message: string }
}
type RetainedDataRecord = {
  id: string
  ownerId: string
  kind: 'terminal' | 'checkpoint' | 'screenshot' | 'browser_profile' | 'log' | 'dependency_template'
  byteLength: string
  protected: boolean
  expiresAt?: string
  observedAt: string
  scope?: Scope
  label?: string
}
type ResourceSnapshot = {
  processes: ProcessRecord[]
  ports: PortRecord[]
  metrics: ResourceMetric[]
  retainedData: RetainedDataRecord[]
  // Present only under the `machine` resource coverage; see
  // "Machine-wide inventory and foreign stop".
  foreign?: ForeignProcessRecord[] // at most 512
  machine?: MachineResourceSummary
  // Opaque host-history identity; a restart or out-of-order history append
  // changes it so a delta caller replaces its retained metrics.
  metricsEpoch?: string
  observedAt: string
}
// A process Adea did not launch. Never carries a ProcessRecord id and never
// rides the Adea-owned stop path.
type ForeignProcessRecord = {
  id: string // host-derived from PID + start identity + executable identity
  observationGeneration: number // the pull that first observed this identity
  pid: number
  startIdentity: string
  executableIdentity: string
  label: string // executable basename, bounded
  commandPreview?: string // redacted, at most 160 characters
  cwdLabel?: string // home-relative, bounded
  worktreeId?: string // registered worktree whose root contains the cwd
  attribution:
    | { kind: 'harness'; harness: string } // a recognized harness ancestor
    | { kind: 'automation'; label: string } // automation flags or app name
    | { kind: 'adea_terminal' } // below a shell inside an Adea terminal
    | { kind: 'unknown' }
  adeaTerminal?: true // below a shell inside an Adea terminal, whatever attribution names
  listeningPorts: number[] // loopback/wildcard listeners only, at most 64
  childCount: number
  residentBytes?: string // process tree, decimal string; absent when unknown
  cpuPercent?: number // absent on the first observation
  residentHistory: string[] // at most 30 points over the last 10 minutes
  protection: 'none' | 'protected_list' | 'system' | 'other_user'
  stoppable: boolean // true only when protection is 'none' and owner is the Adea user
  observedAt: string
}
type MachineResourceSummary = {
  memoryTotalBytes?: string
  memoryUsedBytes?: string
  adeaResidentBytes?: string // Adea's whole process tree, machine coverage only
  adeaAppBytes?: string // the part that is the app itself (app … helpers below)
  adeaComponents?: {
    component:
      | 'app'
      | 'window'
      | 'browser'
      | 'terminal_core'
      | 'pi_host'
      | 'helpers'
      | 'agents'
      | 'launches'
      | 'terminals'
    processCount: number // at least 1; a component with no process is left out
    bytes: string
  }[] // display order, at most one entry per component
  adeaMemoryMeasure?: 'footprint' | 'resident' | 'mixed'
  otherWorkspaceTerminals?: number
  cpuPercent?: number
  diskFreeBytes?: string
  diskTotalBytes?: string
  observedAt: string
}
type ForeignStopResult = {
  foreignProcessId: string
  outcome: 'stopped' | 'forced' | 'already_gone' | 'still_running'
  signalledPids: number[] // children first
  observedAt: string
}
type WorktreeStorageRecord = {
  worktreeId: string
  sourceBytes?: string // outside dependency and build roots
  buildBytes?: string // dependency and build output roots
  state: 'measured' | 'measuring' | 'stale' | 'unreadable'
  measuredAt?: string
}
// `scope` is a reserved authority field, so the setting is named `coverage`.
type ResourcePreferencesInput = {
  coverage: 'adea' | 'machine'
  includeAutomationApps: boolean
  recognizedHarnesses: string[] // names of shipped matchers, at most 32
  portRange: { from: number; to: number }
  alerts: {
    residentBytesAbove: string
    growthBytes: string
    growthWindowSeconds: number
    notify: 'badge' | 'badge_and_notification' // stored; not yet acted on
    snoozeSeconds: number // stored; not yet acted on
  }
  cleanup: {
    mode: 'off' | 'ask' | 'automatic' // 'automatic' is not offered yet
    serverIdleSeconds: number
    suggestMergedWorktreesAfterSeconds: number // stored; not yet acted on
    quarantineRetentionSeconds: number // stored; not yet acted on
    retainedDataRetentionSeconds: number // stored; not yet acted on
  }
  protectedExecutables: string[] // basenames or `prefix*`, no `/`, at most 32
  sampling: { visibleSeconds: number; backgroundSeconds: number }
  janitorSearchFolders?: string[]
}
type ResourcePreferences = ResourcePreferencesInput & {
  version: number // optimistic-concurrency revision
  updatedAt: string
}
type CleanupPredicate = CleanupPolicy['predicates'][number]
type CleanupPolicyEvaluation = {
  policyId: string
  worktreeId: string
  matched: boolean
  facts: Record<string, string>
  blockers: CleanupBlocker[]
  evaluatedAt: string
  executesNothing: true
}
type TerminalSearchMatch = {
  terminalId: string
  generation: number
  sequence: string
  byteOffset: string
  preview: string
}
```

`AgentProfileRef` refers to the M11-owned immutable AgentProfile version; M12
MUST NOT duplicate its body, approval policy, or credential record. Likewise,
M10 remains authoritative for installation discovery and process admission;
these DTOs are scoped projections required for Dev View and do not transfer
ownership.

Integer byte counts and all unbounded offsets, lengths, and sequence numbers
use canonical unsigned decimal strings on the wire. Numeric values
are allowed only when the registry gives them an explicit safe upper bound.
Timestamps are UTC ISO-8601. Paths use host-native form only inside authorized
host DTOs; remote clients receive policy-redacted labels unless granted path
detail.

## State machines

Unknown stored states are never coerced to success. Decoders return
`unsupported_version` or `corrupt_state` and retain the unread record for
export/recovery.

A host store file with a newer schema version than the build knows is neither
moved, read nor written (`unsupported_version`, on load and on save): the newer
build finds it as it left it. A damaged file is renamed to `.corrupt-<time>`,
byte for byte. A full disk, a lock another process holds or a refused file is
`unavailable`, never `corrupt_state`, leaves the store as it was and makes no
recovery copy.

Stores read while the app starts load a newer file as empty instead, so an
older app still opens. Grants, cleanup policies and ACP connections refuse
every save until then. The sign-in binding, the selected workspace, cached
memberships and steer outcomes are made again by signing in or by use: a save
renames the newer file to `.newer-<time>` first. The device identity
(`identity/local.json`) is used as it is while it names a valid scope.

Every project made on a device is kept under its device identity, so a new one
would hide them all. The identity is saved twice (`local.json` and
`local-copy.json`); a damaged or missing file is made again from the copy. On a
device without a copy yet, the ids still readable in the damaged file are used
only when a project store named by the digest of exactly that scope exists.
Otherwise a new identity is made at that same start and the damaged file is kept.
Nothing sealed for the old identity opens under the new one. The scope is never
guessed from the project stores alone: they do not say which of them belongs to
the signed-out device and which to a workspace that needs a membership proof.

Project and repository records follow:

```text
project: importing|cloning|scanning → ready ↔ archived; any setup step → failed
repo:    authorizing → ready ↔ unavailable; ready → stale → refreshing → ready
```

A project setup transaction persists its current stage and retry metadata. A
repository becoming unavailable never deletes its project/worktree/session
records. Reauthorization must prove the same canonical identity or create a new
repo record; it cannot retarget an existing ID.

Lease, process, port, and pane ownership follow:

```text
lease:      active → suspect → active|released|reconciled
pane lease: active → suspect → active|released
process:    starting → running → stopping → exited; any observation may → unknown
port:       observed → stale → observed|gone
pane:       mounted ↔ hidden ↔ full_width; mounted → closed → restored
archive:    archived → restoring → restored
```

Lease expiry/suspect, process `unknown`, and port `stale` grant no destructive
authority. Pane state is ephemeral and never alters resource ownership.
Dirty editor tabs and editor panes require explicit close confirmation even when
another pane lists the same file: copied tab metadata does not prove that the
other editor has loaded the unsaved document. This conservative guard may also
ask for confirmation when the second editor is already loaded. Closing
or switching workspace tabs also preserves dirty editor contents: while an
editor in the current tab has unsaved changes, opening or switching workspace
tabs is refused until those changes are saved or discarded. Closing a workspace
tab checks the editor panes in that tab before removing them. Selecting another
session, or leaving the Dev view, keeps that session's open files and unsaved
text in the window's memory and puts them back when it is shown again; a save
then still pins the disk identity the edits were made on. The text comes back
even when its file was deleted or can no longer be read, and in every pane that
shows the file. A reload does not keep them. Closing a pane
records its leaf in a window-local reopen stack; reopening restores that
pane's place, name and open files while the stack exists. This stack is not
persisted, and reopening after a reload or session change is not promised.
Closing a terminal pane ends its own (split) terminal with
`dev.terminal.manage`, so its reopened pane starts a new default shell; a pane
of the session's primary terminal, or any pane without that grant, attaches to
the terminal it had. A pane that takes a new terminal keeps its name and its
focus. A terminal takes the keyboard as it opens only while its pane is the
focused one, and a terminal that opens after the person moved to another pane
splits the pane it was asked from. When the pane with the keyboard
closes or moves, or another session is shown, the keys go to the focused pane.
The first session a page shows is no such switch: only a terminal that opens
takes the keyboard, so Tab starts at the skip link and an open menu keeps the keys.
Float and zoom belong to the session on screen, and a zoom ends when another
pane takes the focus. Closing the last center leaf has its own rule: when the
closed terminal leaf carried the session's projected primary terminal
(explicitly or as the first unbound leaf) and the runtime grants
`dev.terminal.manage`, the close revalidates the record and issues
`dev.terminal.terminate` so the instance is freed instead of left running
headless. Without the manage grant the close stays renderer-only. The closed last leaf
substitutes one terminal placeholder, and the center renders a single
standardized empty state for every terminal leaf that cannot mount a live pane
(no scope, no selected project, no worktree binding, or a closed pane); its
New terminal action creates a fresh instance (`dev.terminal.create`) and binds
the new record explicitly on the placeholder's position — it never resurrects
the terminated record, whose projected id now fails resolution like any ended
terminal. A user-issued terminate remains a separate privileged command
elsewhere. The center layout is a strict binary
tree with a hard M12 cap of 8 leaves and depth 8; split/duplicate refuses with `limit_exceeded`
when either cap would be exceeded. Ratios are finite and clamp to `[0.1, 0.9]`.
Leaf IDs are unique, utility panes do not count as center leaves, and closing the
last leaf restores one terminal placeholder. The center model and stable ID-keyed
renderer are consumed from the published `@adea-ai/ui` split-layout entries.
A fresh session starts with one terminal leaf. Selecting a file creates an
editor beside the focused pane when no editor exists, and later files reuse
that editor. Explicit splitting retains the focused pane's kind and an editor's
file target. The toolbar's automatic split adopts the shared balanced reflow
(`splitPaneBalanced`): the new pane joins the focused pane in reading order
while the center rebuilds as a balanced row-major grid — one row up to two
panes, then two rows of at most four — recomputing ratios and recycling split
IDs across rebuilt branches. Adding a pane can therefore redistribute existing
pane widths, and resize actions resolve against the current tree. Adea first
measures the center (`splitPaneFitting`): when the balanced grid would leave a
pane narrower than 400 CSS pixels, the new pane instead stacks below the focused
pane in a column split and every other branch stays as it was; an unmeasured
center (width 0) keeps the balanced reflow. Either path keeps pane identity and
grants no runtime authority. A new terminal
leaf receives a new owner and does not inherit a live
terminal resource binding; opening its process still requires the runtime's
normal authority. Saved split layouts — including band-shaped layouts stored by
earlier builds — restore unchanged; the initial view does
not reserve an empty editor pane.
Adea injects terminal/editor leaf payloads, the final terminal placeholder,
scoped preference decoding/storage, keyboard move commands, and 5% resize
snapping. Shared UI owns constrained separators, internal pane drag payloads,
the balanced automatic reflow, owner cleanup, and close focus return. Splitting,
moving, or resizing surviving
leaves must preserve their terminal/editor DOM owners and local interaction
state; none of these visual transitions grants runtime authority.
The central renderer loads through its own boundary while the sidebar,
selection, and layout preference model remain mounted in the shell. Delayed
loading must leave session selection usable and preserve that selection when
the panes appear; the loading boundary must not reset surviving pane owners.
The web client groups only seven shared navigation glyph modules to avoid
tiny individual requests. Feature components and heavy dependencies retain
their automatic lazy boundaries. The unchanged Dev byte limit applies to the
entry and immediately mounted central renderer together; splitting that
implementation into multiple chunks does not expand its allowance.
The selected-terminal resolver uses the canonical reply decoder from the lazy
runtime-terminal-pane chunk. The initial Dev View entry and layout renderer do
not load that chunk or its runtime-schema dependency; the runtime pane keeps the
decoder in its own lazy boundary alongside stream decoding.
Utility slots are independent:
left and right may each show one pane or be collapsed, and a change on one side
cannot hide the other side. Utility order, side, visibility, size, collapse,
and full-width state are local preferences only. A persisted focus target must
identify a center leaf; a split-node target is corrupt and falls back to the
first valid leaf.

The workspace shell owns one scoped V2 layout controller and utility-selection
state across Dev, Chat, and Virtual. The Dev entry consumes that owner and
remains the only mount for the Dev center, projection, capability snapshot,
and session selection. Chat and Virtual mount a lazy right
utility host on first open; it reuses the Browser, Devices, Agents, and History
panes without mounting a second Dev entry or creating another layout writer.
The shared archive-shelf owner serves the Dev footer and the existing shared
workspace navigation footers in Chat and Virtual. Desktop Chat's direct
project/session sidebar uses that same owner and shelf. These surfaces continue
to use the published shared navigation and its existing domain renderers for
general project, room, and session navigation.

#### History pane

The right-sidebar History tab (`DevUtilityPane` `history`, capability
`dev.session.read`) answers "what did I ask last, and what did the agent say".
Its Turns and Runs views are bound to the one canonical session of the utility
context. A scope switch ("This session", the default, or "All sessions"; the
choice is a device preference) extends the search across the workspace's open
sessions. There is no second store and no server-side index.

- **Data.** `SessionHistorySection` reads `dev.session.get` and `dev.harness.runs`
  through the captured utility fence, then opens a read-direction
  `runtime-events-v1` stream through `openRuntimeEventStream` (the same opener
  Chat uses for its transcript) bound to the session generation. It folds frames
  into the bounded transcript accumulator (1,000 events) and closes the stream
  when the pane unmounts or the context changes.
- **Turns tab.** One row per `turn.user_input`, newest first, from
  `buildHistoryTurns`: the redacted prompt, a short summary of the reply
  (`turn.result` summary, else the latest `turn.assistant_message`), the tool-call
  count (`tool.requested`), generation and relative time. State is `Done` and
  `Failed` only from the reply event itself (`isError`, or `status`
  `failed`/`error`), `Working` only for the newest prompt while the newest
  `HarnessRun` (highest generation, then highest version within it; `newestRunActive`) is working or awaiting input/approval, and otherwise
  `No reply recorded`; nothing is inferred from silence. A row expands in place to
  the full redacted prompt and reply.
- **Search.** The search field filters the same retained window through
  `searchConversationHistory` with `matchOn: 'preview'`, so it matches prompts,
  replies, tool names, approvals, questions and statuses and never the session
  title. Credential-classified events are dropped before matching, exactly as the Turns tab drops them. Results page 100 at a time; "Load more" extends the list from the
  previous cursor. Matches are highlighted. A result's "Go to" button shows the
  event: the mounted `ChatTranscript` scrolls to the event's row and marks it
  (`event-reveal.ts`, a one-slot request the transcript answers). In Dev, which
  renders no transcript, the section keeps the target (session and event) while
  the host opens the session; the pane acts once the feed of that session is
  ready, then clears the search and scrolls to and marks the event's turn in its
  own list. The section consumes the target only after that scroll and mark have
  run, so handing it back cannot cancel them. Until then it judges nothing, because the events it holds belong to the
  session being left. An event the feed already holds is shown at once; one it does
  not hold is reported missing ("That prompt is no longer in the retained history.")
  only after the host has proved the replay finished, never on a timer. While that
  proof is outstanding the feed says "Not confirmed complete: earlier prompts may
  still be loading." and the target is kept. A target for Chat's transcript that
  nothing answers is dropped after 6 seconds ("That event is no longer shown in the
  conversation.").
- **All sessions.** `scanAllSessions` (`all-sessions-scan.ts`) lists open
  (non-archived) sessions (`dev.session.list`, 200 per page, at most 3 pages) and
  runs (`dev.harness.runs`, 500 per page, at most 2 pages), ranks sessions by the
  start of their newest run, and reads the retained event window of the 20 most
  recent structured sessions, four at a time, through `openRuntimeEventStream`.
  A window holds the session's current generation only, so when it has no prompt
  (the agent was stopped or started again since) `withEarlierPrompts` reads back
  through `dev.session.history`, up to six generations, to the newest one that has.
  The host ends a replay with one `heartbeat` whose `throughSequence` is the newest
  sequence held at attach ("0" for an empty log), so a window is confirmed complete
  only when that heartbeat arrived and the events held run through it; the stream is
  then closed at once. A host that sends no heartbeat, or a stream that stalls (no
  frame for 1.2 s, or still delivering at 4 s), is kept but reported unconfirmed;
  no timer decides completeness. A stale, conflicting or unopened stream is an
  unread session. The scan reports `partial` when sessions beyond the 20, pages
  beyond the cap, bounded windows, unconfirmed windows or unread sessions were left
  out ("Searched the most recent events of N sessions. Older history, and any
  session that has not finished loading, may not be included."), and fails with "History search
  is unavailable" only when no window could be read. The scan is kept for 30
  seconds while the pane is open and is identified by the workspace scope alone,
  so it survives a change of open session; when a scan starts while another is
  still reading (retry, resume refresh, scope change) only the newest may publish; the open session's live feed replaces
  its scanned window only once the host has proved its replay (until then the
  complete scanned window stands, and the feed's own note stays visible while
  searching). `buildAllSessionsView` groups matches by session (newest
  match first) with whole-result match counts, pages 50 rows at a time and never
  shows more than 1,000 ("Showing the first 1,000 of N matches. Narrow your search
  to see the rest."); at the cap, every session with a match keeps its newest match
  in place of surplus rows from busier sessions, so none disappears. An empty query
  lists each session's three most recent prompts, however busy another session is; a
  session that kept no prompt is listed by its newest run when Resume can reopen it. The session title matches in this scope, and the session open in the
  pane is marked "Open session". "Go to" in another session opens it through the
  host (`onOpenSession`: Dev resolves the deep link, Chat selects the session in
  the shared store) before showing the event.
- **Resume.** A group's newest run decides: resumable (`completed`,
  `disconnected` or `failed` with a recorded start) shows "Resume"; otherwise the
  reason is shown verbatim (cancelled, still active, no recorded start, unknown
  state). "Resume" opens a confirmation in the group (not a modal dialog, which would
  put its code in the pane's bundle budget) that names the session and the generation
  it starts; Escape or Cancel closes it; confirming re-reads the session's runs and refuses (with the
  reason) unless the same run is still the newest and resumable, then calls
  `dev.session.resumeHarness` with the session's generation, opens the session
  and says which generation started. A refusal keeps the confirmation open with "Try
  again".
- **Runs tab.** The existing `RunHistoryPane` for the session.
- **Truthful states.** A `terminal_fallback` projection has no structured feed, so
  the Turns tab says so instead of showing an empty list; a window that retention
  dropped older events from says "Showing the latest events only"; a feed that lost events (`resync_required`), conflicts, or belongs to an older generation (`stale_generation`) is closed and shown as "History is out of date" with Reload, never as a partial list; an unreadable
  feed offers Try again; before the runtime connects the pane says "The runtime is
  not ready".
- **Keyboard.** Up and Down move focus through the "Go to" buttons (Down from the
  search box enters them, Up from the first returns), Enter activates one, and
  the result count is a polite status.
- **Redaction.** Prompt and reply text pass `redactSearchText` (secrets, private
  paths, control characters, bounded length), and `credential`-classified events
  are skipped.

Archive command construction, pagination, and response validation load on demand;
the shell owner retains shelf state, request revisions, and context fences.
A pending load MUST capture existing authority before runtime readiness or code
loading and revalidate it before dispatch, so a scope or view roundtrip cannot
revive an old operation. Reactive scope transitions advance a synchronous,
monotonic owner revision, including transitions with no intervening pane read.
The first scope published by readiness is accepted only if there was no owner
view/binding transition and no additional scope transition. An unchanged scope
may move from unavailable to ready without being treated as a new authority.
The archive shelf reads pages of up to 500 sessions and follows cursors for at
most 20 pages. Every row on every page MUST be archived and match the active
runtime scope. A malformed row, a mismatched scope, an invalid or repeated
cursor, or reaching the page cap with another cursor MUST report an incomplete
load; it MUST NOT present the partial rows as a complete listing. A restore
must find the selected row in that scope's current shelf, retain its listed
generation, read the exact RuntimeSession with that generation and a nonempty
worktree binding, and unarchive with the same expected generation. List, get, and unarchive results are fenced
by the active view and runtime scope; switching views or changing scope while
an operation is pending MUST discard its result. The same shelf state and
restore path back each Chat, Virtual, and Dev footer; room and channel IDs
never supply a session identity for archive operations.

Session identity is explicit and view-local. Dev publishes only the current
projection-validated selection. Desktop Chat publishes
`conversation.runtimeSessionId` only after the selected canonical conversation
has attached and its scope, project, session, and generation match the
projection. A desktop presentation hint is not runtime authority. Virtual
room, channel, and route IDs MUST NOT be converted into or used as a fallback
for a RuntimeSession ID. Without an authoritative binding, Devices MAY read
runtime-scope inventory and capability state, while Browser lanes, device
sessions and mutations, Activity, Agents, and History MUST report their
session-bound surface unavailable and MUST NOT issue session-bound commands.

Every contextual runtime read or action captures the active view, runtime
scope, project, RuntimeSession ID, generation, worktree, and runtime status
before dispatch. It MUST discard a result or follow-up action when that
identity changes or its host is disposed. Returned session resources MUST
match both scope and RuntimeSession ID before rendering or mutation. A view
switch invalidates pending work even when the user later returns to the same
session. Sessionless utility visibility may be changed in Chat or Virtual, but
it is not written to a session document until a canonical binding exists; an
open right utility may then carry forward into that session's V2 document.

The shell utility owner advances a durable context epoch synchronously on view and canonical binding transitions. Returning to the same view or session does not revive a request fence captured before an intervening transition, even when no pane reads the intermediate context. Repeated publication of the unchanged canonical binding does not invalidate active work.

Utility icon actions use the shared `ActionButton` with accessible names and explanatory
tooltips. Resources refresh stays disabled until the runtime is ready and explains the
connection requirement in its tooltip. File rename and copy use shared ghost icon
actions; pending tree copy uses the same confirmation label in its tooltip and accessible
name. Labelled delete and overwrite confirmations use the shared destructive button
variant. These presentation controls retain the existing runtime fences and plan/commit
authority; a tooltip or visual variant does not authorize an operation.

The shared utility owner and Dev center import structural pane preferences without loading
pane icon components. Side and title lookups use the data-only pane catalogue; icon projection
belongs to the utility host. Scoped layout storage, decoding, and migration load on
demand after a canonical session binding exists. Utility defaults and user
edits remain synchronous while that code loads. Pending utility or center/focus
edits merge over the saved document by pane and field; loading MUST preserve
saved fields the user did not change. Explicit actions retain their intent even
when the requested value matches the default before hydration. Each load belongs
to its captured scope, project, and session.
Changing identity or disposing the owner MUST prevent a late load from publishing
into the current view; pending edits flush only to their captured storage key.
A pending edit is also journaled under its captured V2 storage key with a
`pending-patch.v1` suffix and an owner-specific sequence/nonce. Recovery validates
the complete document and exact identity through the V2 decoder, then applies
only the allowlisted fields recorded as changed. A journal is removed only after
a successful V2 write and an exact raw-value match; failed writes remain
retryable. Invalid or future journal envelopes remain available for recovery
without being applied. Storage adapters provide the CRUD methods and key
enumeration used to recover these journals.
A failed load retains those edits and exposes an unavailable state with an
explicit retry in the shared utility sidebar. If the storage backend also rejects
the initial journal write, edits remain in the live owner but cannot be guaranteed
after disposal until a write succeeds. Successful hydration publishes preferences,
load state, and revision together for the active identity, with listener cleanup
already registered; synchronous observers that switch or dispose the owner MUST
NOT permit stale publication or leave a visibility listener attached. Hydration
advances the layout revision once for the active identity. Scoped persistence imports the published read-only
split-layout tree entry for limits and traversal, keeping pane-editing code
behind the Dev entry's boundary. Client bundle attribution includes lazy pane imports
from shared utility hosts under the Dev shell, excluding unrelated startup
routes; moving a pane into the common host cannot hide its download cost.

### Worktree

```text
discovered → authorizing → creating → bootstrapping → ready
     │             │           │             │          ├→ archived ↔ ready
     │             │           │             │          ├→ merging → ready|conflicted
     │             │           │             │          └→ cleanup_planned
     └─────────────┴───────────┴─────────────┴→ failed (retry from durable step)
cleanup_planned → quiescing → teardown → quarantined → unregistered
  → deleting → branch_cleanup → cleaned
any cleanup state → blocked|partial|recovery_required
```

A worktree still `bootstrapping` when the host starts, with no live process
making it, is `failed` ("Setup was interrupted when Adea stopped."); its
checkout stays as it is.

A worktree Git was still making when the app ended is listed at the next start:
its missing files are written, a file that is there is never replaced or
removed, and it is `ready` when it is whole and has no setup to run, else
`failed` as above. After a restart `retryBootstrap` runs the repository's own
setup only if it is approved and on at that moment.

`external` worktrees cannot transition to managed deletion unless the user runs
a distinct adoption operation that proves repository, gitdir, path identity,
and ownership. Archive does not stop or delete anything. A `primary` worktree
record (the repository's own checkout) stays `ready` for as long as the
repository is registered: it never enters `archived`, `merging`, or any
cleanup state (see "The primary checkout record").

### Terminal

```text
creating → running ↔ detached → exited
                     └→ terminating → exited
```

Orthogonal health: `healthy | degraded | replay_required | faulted`.
Detaching a window/client does not terminate the PTY. A user terminate command
acts on the recorded process group/session after identity revalidation.

A session may own several terminals through splits.
`RuntimeSession.terminalId` names only the session's primary terminal;
`dev.terminal.list` enumerates every terminal a session or worktree owns,
including split leaves and terminals re-created after a restart.

Switching workspaces keeps each scope's live Adea terminals in Herdr Core so they come back when
that workspace is opened again; Resources counts the live ones outside the active scope
(`otherWorkspaceTerminals`). Signing out, signing in as another account, or an ended or removed account ends
every other-scope Adea terminal when the shell returns to its device-local scope: those shells
are not reachable without that account and workspace, so they are not left running.

The desktop workspace projection preserves the session's optional primary
`terminalId` and canonical session generation. A terminal pane resolves its
explicit primary or split-leaf terminal ID through `dev.terminal.list`, filtered
by the selected session and worktree. It requires exactly one matching record
with the same account/workspace/node scope, session, and worktree; it never
selects the first unrelated terminal or creates a PTY as recovery. Session
and terminal generations are separate identities: stream grants use the resolved
terminal record's generation. Resolution scans at most 64 pages of 500 records,
rejects duplicate IDs, off-scope/session/worktree rows, repeated cursors,
oversized pages, ended/faulted terminals,
and retires pending results when the selection's abort signal is cancelled.
The production `DevWorkspaceEntry` mounts this resolver through the lazy
`RuntimeTerminalPane`, after the current scope's attach and input capabilities
are verified. Explicit split-leaf bindings take priority; only the first
unbound terminal leaf may use the session's projected primary terminal. Stable
identity prevents focus and ratio changes from reattaching the stream. Failed
resolution exposes a retry that repeats lookup without creating a terminal.
Mounted entry tests qualify that composition; packaged native stream delivery
remains a separate acceptance lane.

The renderer's terminal connection adapter captures an exact `TerminalRecord`,
never the first item returned by a session query. Each attach mints distinct
read and input grants with matching scope, terminal identity and generation;
both authenticated stream headers must arrive before output is presented.
Read streams send ACKs and accept host heartbeats; input byte offsets are owned
by the adapter and continue only within the same terminal generation. Reconnect
revalidates the captured terminal across the session-filtered terminal pages,
with at most 64 pages of 500 records. A larger page or continuing cursor after
that bound fails closed with `limit_exceeded` before stream grants are minted.
Closing or replacing its socket retires that attempt: a late page reply cannot
request another page or mint grants, and late frames cannot reach the new pane.

### Runtime session and harness run

```text
session: preparing → ready → active ↔ disconnected → completed|failed|cancelled
run:     resolving → starting → working ↔ awaiting_input|awaiting_approval
         → completed|failed|cancelled|disconnected|unknown
```

`stale` is metadata with `source` and `observedAt`, not a replacement success
state. Resume creates a new `HarnessRun` generation under the same compatible
`RuntimeSession`; it does not silently reuse stale write authority.

`dev.session.rename` sets `RuntimeSession.displayName` (1..120 characters after
whitespace is collapsed and trimmed; a blank name is refused `invalid_state`) and
bumps the session version, not its generation. Like archive it is navigation
metadata: it never touches a terminal, harness, or worktree, and an archived
session may be renamed. Renaming to the current name returns the session
unchanged.

`dev.session.archive` and `dev.session.unarchive` produce the `ArchiveRecord`
that drives `archived → restoring → restored` and set/clear
`RuntimeSession.archived`. Session archive is navigation/history metadata: it
removes the session from the active list, never stops a terminal, harness,
browser, device, or process, and never deletes worktree data. Worktree archive
(`dev.worktree.archive`) remains a separate decision. Unarchive refuses a session
whose project was removed: no list would show it again.

Because archive and rename are navigation metadata, they accept any
`expectedGeneration` from 1 to the session's current generation: a harness
launch or input transfer bumps the generation without the client's list hearing
of it, and a person's close bound to the generation the list last read was
refused `stale_generation` ("is owned by generation 2"). A generation the
session never reached is still refused. Unarchive and delete keep the exact
generation check.

`RuntimeSession.hasActivity` is `false` when `dev.session.create` commits the
session and becomes `true`, durably and once, when the session has activity: a
chunk with Enter (CR or LF) written into one of its terminals by a person's
write stream, the person's first prompt delivered at a harness launch, or an
agent turn (an ACP reply or tool call). A launch alone, the memory preamble and
unsubmitted typing are not activity. Setting it changes neither the generation
nor the version, and a sibling authority writing back an older copy never
clears it; absent means unknown (a session from an older host). Closing a
session from its tab or row re-reads it: with `hasActivity: false` the client
ends its live terminals, archives it and deletes it (`dev.session.delete`), so
an untouched session never reaches the archive; otherwise, or when the read
fails, it is archived. A harness run awaiting input in a session with
`hasActivity: false` is the default agent waiting for its first message and
shows as idle, not "Needs you"; a run awaiting approval always needs the
person, and each leaf that needs the person names what it waits for on hover.

#### Session sleep and wake (adea#394)

A session whose terminal agent finished its turn may **sleep**: its agent's
terminal is ended to free memory, and opening the session reopens the agent's
conversation in a new terminal. Sleep touches nothing else: other shells, dev
servers, the worktree, the transcript and the session's place in every list
stay as they are, and a sleeping session is never archived or deleted by it.

The client plans, the host decides. The renderer (which knows what is on
screen) proposes sessions that are not shown and whose own agent is
`awaiting_input` in a terminal and listed with `reopensInTerminal: true` by
`dev.harness.runs` (a host projection, never stored, of the same reopen rule the
sleep recheck applies, so Sleep is never offered for an agent the host would
refuse); the host enforces the idle time. While the agent is in a turn, Sleep is
shown disabled ("Agent is busy"), and a turn that starts between the plan and the
commit is refused as busy. The setting "Sleep idle
agents" (Settings › Agents › Sessions: Off, 15 minutes, 30 minutes, 1 hour,
4 hours; default Off, stored on the device) bounds it, and Sleep in a session's
tab or row menu asks for a `manual` sleep. At most four sessions are put to
sleep per pass; one the host refuses does not count. `dev.session.sleep` (`dev.session.manage`, `runtime_session`
resource) names the exact `expectedGeneration`, `harnessRunId` and
`expectedRunVersion` it planned on, `reason` (`idle` | `manual`) and, for
`idle`, `idleAfterMs` (60 000..86 400 000). The host rechecks on its own
records and refuses, changing nothing, when: the session is archived or already
asleep; the generation moved (`stale_generation`); the run is not the session's
(`not_found`) or its id or version moved (`stale_version`); the run is an
alongside agent, is not `awaiting_input`, or has pending approvals; the session
has no activity yet; another run of the session is active; the run has no
terminal or its harness cannot reopen its conversation natively (a recorded
`nativeConversationId` its family resumes; Codex records none)
(`capability_unavailable`); the terminal cannot be confirmed running or its
program last reported `working` or `blocked`; a structured lane of the session
is open; a viewer on another machine has one of its terminals open; or, for
`idle`, the newest of the run's last status change and the last line typed into
the session is younger than `idleAfterMs`. Otherwise, with no await since the
recheck, it ends the run as `cancelled` (detail: the session went to sleep),
records `RuntimeSession.sleep = { harnessRunId, sleptAt, reason }` with the
version bumped (generation unchanged), publishes `session.sleep`, and only then
ends the agent's terminal through the terminal runtime. The reply is the
session.

`dev.session.wake` (`dev.session.manage`, exact `expectedGeneration`, optional
`fresh`) launches the slept run's installation, agent profile, model and effort
in a new terminal with `resumeFromHarnessRunId` set to the slept run (`fresh:
true` starts a new conversation instead) and clears `sleep`; the reply is the
new run. Concurrent wakes of one session share one launch. A failed wake keeps
the session asleep and records `sleep.wakeFailure = { at, code, message }`;
the client then offers "Try again" and "Start a new conversation", and never
shows an empty thread as if the conversation were restored. Selecting a
sleeping session wakes it; its leaf and tab show a moon and "Sleeping". Sleep
is driven by the open Dev sidebar's run poll: with no Dev window, nothing
sleeps.

#### Session groups (adea#397)

A session group is a person-made, named set of sessions across projects and
machines: `SessionGroup { id, name, objective?, taskId?, pinned, order, members,
createdAt, updatedAt, version }` with `SessionGroupMember { runtimeSessionId,
hostId? }`, where `hostId` names the directly paired machine a peer's session
lives on (absent: this runtime node). Groups are stored in the scope's
authority record (`sessionGroups`, at most 64 groups and 200 members each) and
reference sessions by id only: they never move, copy, archive or stop a
session, and deleting a group leaves its sessions as they are. `dev.sessionGroup.list`
(`dev.session.read`) returns the scope's groups pinned first, then by `order`,
creation time and id. `dev.sessionGroup.put` (`dev.session.manage`, no resource)
creates a group (id `grp_<uuid>`) or, with `groupId` and `expectedVersion`,
replaces one (`stale_version` when it moved, `not_found` when gone); the name is
1..80 characters after whitespace is collapsed, members are deduplicated, and
going past a limit is refused `limit_exceeded`. `dev.sessionGroup.delete` takes
`groupId` and `expectedVersion`. The Dev sidebar shows a "Groups" section above
the projects: each group lists its members with their status and project, the
group's status is its members' combined status, and a member the client cannot
see now (archived, deleted, or on a machine that is offline) is counted, not
named. A session joins a group from Add to group in its row's menu or its tab's.
Groups are local to the runtime node that stores them; they are not
synced through the cloud and are not tied to Octy tasks yet.

### Historical CP Pi child references

The existing authorized lead-turn child-target read may project an optional
`childRemoteSession` alongside the unchanged `leadTurn` and `childTarget`.
It resolves canonical parent/child pins and rechecks workspace, actor and retained
parent identity after the CP read. A validated reference is historical execution
metadata: existing runtime connection/session IDs with `permission: none`,
`history: adapter_journal_only` and `attachment: unavailable`. Its native session ID
MUST NOT be coerced into a product RuntimeSession, HarnessRun or host generation.
It grants no transcript, native load/resume, adoption, job cancellation or completion
publication. CP remains the remote execution owner.

Only this existing child-target SDK invocation may opt into contract 3.2; all
other operations preserve the existing global 3.0 default. Installed SDK method,
manifest/version and new strict response schema must exist, and adoption requires
independently verified actual registry integrity, installed dependency identity,
transitive contracts binding and unchanged source/archive qualification. A source
merge, requested version, candidate fixture or field shape is not publication proof.
Until that released tuple is qualified, preparation remains dependency-pending;
older installed SDKs stay on 3.0 and omit the optional wrapper. No guessed HTTP
fallback or local replacement of the SDK response schema is permitted.

An older CP that omits both new fields leaves the wrapper absent, including when
it echoes a newer request version. A disclosed null reference needs a bounded
`NOT_STARTED`, `NOT_CONFIGURED` or `UNAVAILABLE` reason. A nonnull reference needs
an admitted canonical child attempt and must match an available target's connection
and session. Historical reference availability does not imply current target status;
never synthesize current state from it. Malformed or unstable proof fails closed
without returning a partial reference, starting execution or changing permissions.

### Dev provider and canonical session projection

The Dev UI consumes an authorized typed projection, not a fixture-shaped copy of
runtime data. A provider projection MUST include the active `Scope`, its source
and freshness/generation metadata, and the project bindings, repositories,
worktrees, and `RuntimeSession` records returned by the corresponding registry
operations. The provider may expose loading, stale, offline, unavailable, and
partial states, but it MUST NOT turn any of them into fabricated success data.
The project projection is flat: one entry per register binding, in register
order, keyed by the cloud project id with its repository ids, default base ref,
version, and sessions. No binding is dropped for lacking a parent. The register
carries no project names; hosts inject display names keyed by cloud project id
(`projectNames`), and a binding without a supplied name renders the short form
of its project id (the first UUID group).

The following invariants are mandatory:

1. `selectedRuntimeSessionId` MUST resolve to a session in the selected project,
   workspace, account, and runtime node. An archived, revoked, missing, or
   generation-mismatched selection is cleared or rendered as an explicit
   recovery state.
2. Dev and Chat MUST subscribe to the same `runtimeSessionId` and authoritative
   session query/event cursor. A route or pane change cannot create, stop,
   resume, duplicate, or implicitly transfer a run.
3. Input ownership is changed only by the authorized `dev.session.transferInput`
   operation. Renderer focus is a presentation hint, not ownership proof.
4. The provider MUST expose the authenticated preference scope separately from
   runtime records. Until that scope exists, Dev may render unavailable state
   and pure local fixtures in development/E2E only, but MUST NOT persist a
   production layout under a guessed or synthetic scope.
5. Changing workspace or runtime node cancels in-flight private queries before
   removing the old scope's cache. No projection, selection, path label, or
   preference from the old node may be used for the new node.

The M13 Chat model projects the canonical session and project registry
pages. It resolves those registries before creating or attaching a visible
conversation, and a complete unfiltered session refresh removes records absent
from the canonical list. A missing project must remain unresolved; Chat must
not synthesize a project to make a session appear. A projected event window
without an authoritative retention cursor cannot claim its full history was
loaded. `dev.session.create` records the scoped, hashed idempotency key, body
fingerprint, and canonical session ID in the same durable authority snapshot
as the new session. Within the seven-day result window, a matching retry
returns that session after a process restart; a changed body refuses with
`idempotency_conflict`. Chat's `runtime-events-v1` consumer returns read credit
only after accepting a frame. Its acknowledgements are cumulative: at most one
per animation frame, carrying the newest accepted `throughSequence` and the summed
credit (a hidden page flushes on a 100 ms timer, and every pending credit is sent
before the stream closes). A rejected frame is never acknowledged. Replay delivered
during stream attach queues the acknowledgement until the socket is available; a
decode error, sequence gap, conflict, or stale generation never acknowledges the
rejected frame.
The Chat surface closes its transcript stream when the selected session or
generation changes or the view unmounts. A late stream-open response must close
its own handle without installing a poller or replacing the newer session's
transcript; session-local answer state resets on selection. Composer drafts are
owned by the current authenticated scope's desktop Chat host: a Chat remount
and a new generation under the same `runtimeSessionId` reuse that draft, while
a workspace, account, or runtime-node change replaces the host. An async send
may clear a draft only when its session, generation, and host draft revision
still match; late success from an old composer is ignored, and a failed send
leaves the draft intact. The explicit host callback and the Chat model fallback
use the same session, generation, and revision fence.
Send, Steer and Stop are available only when the host supplies their authorized
operation (or the model supplies send/cancel). Missing handlers cannot clear a
draft or report delivery; unsupported Steer remains disabled with a visible
reason. Authority, connectivity and approval gates apply to Stop as well.
The runtime composer mounts the published `@adea-ai/ui` AtomicChatComposer.
Adea's scoped desktop Chat host owns one in-memory `{ text, blocks }` draft per
canonical session; the shared editor reports both fields in one synchronous
change. Paste block IDs are allocated by the current model only for its current
session generation. Before Chat's existing text-only `chat_user` transport,
the host expands every backed paste marker to its original text, rejects an
unresolved marker, and applies the existing 65,536-character prompt limit to
the expanded value. The block sidecar is never added to a runtime command,
event, local storage record, or new persistence authority. Same-session
remounts and resume preserve the in-memory pair; failure, stale identity, or a
newer revision cannot clear it. Async delivery captures the expanded text and
paired blocks before awaiting and clears only the still-current matching draft.
Shared UI owns input, IME handling, pending presentation, paste editing and
action-row composition. Agent/profile, Auto/Customize pins, resolved location
and authorized Stop/Steer/launch controls are host slots. The authorized
`dev.session.followUps` host queue contract is defined below. Chat draws a Queue
control and the queued messages only after a `read` of that operation succeeds for
the session generation; a host without it, a refused capability or a stale
generation shows neither. Queued messages are never sent on their own: the person
presses Send next, one message at a time, and only while the host reports delivery
`ready`. An `accepted` hand-off is worded as the input accepting the bytes, not as
the agent having read them, and an `ambiguous` one is never retried, only removed.
Desktop Chat retains a bounded presentation-only reading-position snapshot per
session and generation in the active authenticated model host. Scope replacement
clears these snapshots and rejects late writes from the previous scope. A
snapshot records the scroll offset and whether the reader was following live
output; it does not create another transcript or session authority.
Inline approval/question and terminal-jump controls use the published shared
Confirmation, Questionnaire and Button primitives; runtime event projection and
authorized response callbacks remain application-owned.
The mounted transcript uses the published shared MessageScroller (which wraps
ConversationSurface) to restore that snapshot and report native scrolling and
cleanup through the host callback, carrying the immutable mounted session
identity. Shared follow intent stops on
upward reader movement even inside the jump-control visibility threshold; new
events preserve the parked offset until the reader explicitly resumes following.
The jump control returns to the latest event and focuses the native transcript.
During append-only streaming, existing transcript DOM nodes (turns, activity
columns, lines and prose blocks) stay mounted, keyed by stable ids, so the live
region adds only the new content instead of replaying prior announcements. The
canonical session/generation is the explicit reset scope. The host clears local
question answers on scope reset and retains response-authority checks.

The canvas draws turns: a `turn.user_input` event opens a turn, which is the one
boundary taken from an event kind, and everything after it nests under one
assistant response until the next prompt. Events before the first prompt form a
lead turn. Consecutive `turn.assistant_delta` events with the same known harness
run id and generation are joined into one prose block whose id is the first
delta's id; deltas without a run id are not guessed to share a block. Each
fragment is redacted with a bounded window of its neighbours' raw text, so a
secret split across fragments is not rendered; when the window is saturated
inside an unbounded Bearer or PEM separator the fragment is withheld and marked
truncated rather than guessed. Fragment boundaries inside one prose block do not
change layout: a CRLF split across two adjacent fragments of the same run and
generation is one line feed, as in the unsplit payload. Fragments of different
runs, generations or without a run id keep their own line feeds. When the
transcript window is bounded, Chat says "Showing the latest
events only."; a sequence gap uses its resync notice rather than claiming a
checkpoint is required. `turn.assistant_message` and `turn.result` render as
prose when they carry text.
Current opaque runtime payloads provide no validated call identity or phase,
interaction eligibility, synthesis or final-answer boundary, and no
delta-to-message supersession contract; so no event is correlated with another
by payload, a delta block and a later message both render, and no event is
hidden. A line shows a status only when its own event kind states one
(`*.completed`, `*.failed`); `started`, `requested` and `progress` carry no
success claim. A spinner is drawn only from the host's session lifecycle
(`active`), never from the absence of a later event. Only a `requested` approval
draws the Confirmation card; later `resolved` or `expired` events are quiet
lines that make no approved/denied claim. A `turn.result` marks a failure only
when its payload sets `isError`. An unrecognised event kind renders in position
as a line labelled by its wire kind, without payload content; only
`credential`-classified events are not drawn. Payload hints and run completion
cannot authorize grouping or hide an action. Source-reported reasoning and
method-step summaries (`turn.reasoning_summary`, `turn.method_step_summary`,
#1388) and cited answers (`references` on `turn.assistant_message`, #1389) are
drawn only after `decodeRuntimeEvent` accepts them: one node per summary or
step, replaced only by a higher revision, and citation markers placed only where
the displayed text is the exact payload text. Attachments, context
usage and test results are not drawn, because no producer supplies them. A checkpoint is a
marker; it offers Restore (after a confirmation) only when its own payload says
`restore.supported` and the host supplies `dev.session.restoreCheckpoint`, and a restore
is reported only as the host's typed outcome.

How much of a turn's work the canvas opens is the reader's output detail, a
device preference per view (`chat-preferences.ts`: `agentDetail`, default
`minimal`, for the Agent view; `chatDetail`, default `detailed`, for Dev chat),
planned by `model/work-view.ts`. The detail only folds lines behind a
disclosure; it never drops an event, and what folds is decided by entry type,
position and the gate-validated call phase, never by payload text. At every
detail the prompt, the prose after the turn's last step (its answer), approvals,
questions, notices, structured results other than terminal output, and failed
calls are drawn. `minimal` folds the rest into one "Worked for" line (live:
"Working for", with the latest step) and shows a failed call as an alert;
`standard` keeps interim prose and folds each run of two or more steps into one
summary line; `detailed` draws every step, opening failures and the running
command. A step's title and summary words come from its name and input shape
(`model/work-log.ts`); they describe the call and authorize nothing. Agent view
draws a lead turn's work under its message with the same transcript and leaves
out the prompt and answer, which the conversation already shows as messages.
Settings › Agents › Sessions sets each view's detail (Minimal, Standard,
Detailed). In the conversation an agent's message reads as Markdown (tables,
alerts, task lists, chart, stats and diff fences); a person's own stays plain.

Adea's persisted appearance IDs are the complete published `@adea-ai/themes`
catalogue, as carried by the published `@adea-ai/ui` ThemeProvider (pinned to an
exact version) through its lazy entry, so the catalogue is not in the start-up
chunk: the default pair, imported themes and every accent need no import, a saved
or previewed catalogue theme paints from the stylesheet and keeps `variant()` on the
appearance default until the provider's own fetch of the catalogue resolves, and the
appearance editor loads it when it mounts. Every editor projection clears the host's 4.5:1 syntax floor
(`editorRoles: 'floor'`). A removed or unknown stored ID resolves to the
appearance default without deleting the stored preference.
Solid destructive actions carry a separate fill/foreground pair from the
published projection; theme switching and the pre-paint script apply and clear
those tokens with the rest of the palette. Canonical status hues, terminal ANSI
colors, and editor roles retain their published projections.

### Desktop Chat presentation notifications

The canonical `test:e2e` gate includes returning-session and first-run Chat
component journeys. Returning-session coverage observes the actual component
through a synthetic bridge and verifies presentation clearing while attaching
and on disposal; this is separate from native notification delivery.

The desktop shell derives notification intents from the canonical
`RunHistoryStore.list()` snapshot, in which a run held by a question alone reads
`awaiting_input` (`presentedRuns`). A run that waits for its next message is
`awaiting_input` as well: the snapshot marks it with how its last turn ended, and
a finished turn is told as finished (the Turn finished switch, the completion
sound, quiet hours), never as a question. A turn the person stopped, a harness
that only started, and the later exit of a program whose turn was told already
tell nothing. It seeds a baseline after host composition
and compares snapshots only after the harness has durably recorded a
`run.status` transition, published as `dev.harness.updated` with
`kind: 'run.status'`. The store targets 200 retained records by dropping old
terminal runs; active runs are never evicted, so this is not a hard snapshot
size ceiling. The notification path owns no second run index or event watcher. It advances
the baseline even when focus suppresses a request or the native request fails,
so a transition is never replayed later as a new alert.

While ADEA is in front with a session selected, no transition notifies: the
sidebar's dot and the bell's count tell the person there. A wait
(`awaiting_input`, `awaiting_approval`) of a session that was not the one on
screen is held. Once no ADEA window has had the focus for two seconds, one held
wait is told, an approval first; each further time ADEA is left tells one more.
A wait that ended, or whose session a window has shown since, is dropped. Held
waits (`held-waits.ts`) outlive the Dev Runtime host, which is composed again
around sign-in; one of another account or workspace waits until that is back. A
question of Octy or an agent follows the same rule by its conversation: the page
reports the one on screen (`desktop_conversation_presentation`, a hint per
window like the session's), and a question in any other is held. A
finish or an error held back in front is not told later.

The kind switches, quiet hours and the bound on frequent notices in Settings ›
Notifications are this computer's own. They decide what this computer shows and
nothing else: the same event still goes to the person's phones and browsers
(`phones`, a destination with `ownChoices`), where Adea applies each device's
switches and its quiet hours in its own time zone. An agent's own switches apply
to every destination.

Only the mounted desktop Chat host may report its canonical conversation
session, and the Dev surface may report its currently selected canonical
session. Conventional workspace/team Chat does not imply a RuntimeSession. The
shell validates either presentation hint against the current scoped,
non-archived session projection, and keeps one hint per window: the window used
last answers. Window focus comes from the native window's focus/blur events.
With the window in front, only the presented session's own notifications are
left out; every other session still notifies. These signals suppress
presentation only: selection and
focus never grant command or input authority, and the notification path leaves
`authoritySessionId` unset until a separately typed input-owner projection
exists.

The native boundary receives only the fixed title `Adea` and body
`A conversation needs your attention.` Run IDs, session IDs, display names,
prompts, tool output, and paths never reach the OS notification request. A
successful `Utils.showNotification` call returns no delivery receipt, so the
shell records only that the API call returned. An absent or throwing API is a
silent typed unavailable outcome. This path never claims OS delivery.

On Linux a click on a notice brings the main window forward, also when it was
minimized, and opens what the notice is about: the session, the agent's
conversation, or Settings › Machines for a waiting password
(`apps/desktop/shell/src/notifications/desktop-notices.ts`). The shell keeps the place; no identifier reaches the OS. How a click is known
differs, since Electrobun 2.0.5 reports none:

- macOS: a click only brings ADEA forward, as macOS does by itself. Matching a
  click to its notice needs native code that has not run on a Mac yet, so the
  delegate ADEA installs answers `willPresentNotification` and nothing else.
- Linux: the shell runs `notify-send --action=default=Open`, which prints the
  click. A `notify-send` without actions (libnotify before 0.7.10) refuses the
  option, and Electrobun's plain call posts the notice, without a click. No other
  failure posts again: a notification service without buttons shows the notice and
  still makes `notify-send` fail. Each `notify-send` runs until its notice is
  clicked or gone, for an hour at most, and ends when ADEA quits. Whether the
  window may take the focus is the desktop's decision.
- Windows: Electrobun's balloon handler takes the click and removes the icon.
  Nothing reaches the shell and ADEA is not activated, so a click does nothing.

ADEA being activated soon after a notice is never read as a click on it: the
person may have come for something else, and opening the notice's session would
replace the work on screen. The page takes the place once with
`desktop_notice_open_take` (main window only), announced as
`desktop-notice-open`. A place older than a minute, of a closed session, or of
another account or workspace is not opened. A summary of several updates names
no place.

Settings › Notifications shows whether the OS lets these notifications through
(`notifications_status`), opens the fixed notifications pane
(`notifications_open_settings`), and sends one fixed test notification on the
same `Utils.showNotification` path (`notifications_send_test`,
`apps/desktop/shell/src/notifications/notification-permission.ts`). On macOS
the status is the permissions page's `notifications` row. Windows reports
`denied` only when the global `ToastEnabled` switch is 0 and `unknown`
otherwise; Linux is always `unknown`, and the row shows no status. A test on a
denied app answers `denied` without posting; a missing or throwing API answers
`unavailable`. Each answer the row reads also mutes or unmutes background
updates at once.

Chat attaches an existing session by walking the legal paged
`dev.session.list` body and its opaque cursors; the list body has no
`runtimeSessionId` filter. Since the host may start a bounded replay at the
newest retained frame, it emits a `resync` frame with
`reason: 'checkpoint_required'` and the bounded replay checkpoint before replaying
data. Chat accepts the first data frame only at that disclosed checkpoint; a
data frame that jumps past the requested cursor without the checkpoint, or a
later sequence jump, requires resync and is never acknowledged. Remembered
events are admitted only for their canonical runtime session and are capped at
the global 1,000-event retention bound using generation-aware ordering, with the
newest generation preserved when sequence numbers restart. The client keeps
create request fingerprints/results only through the same seven-day replay
window as the host authority, including pending requests. After that window a
same-key retry may safely replay the host's durable create; only the current
request may update the projection or continue to launch, so a late response
from an expired request cannot overwrite newer session state or duplicate the
run side effect. Expired initial prompts therefore cannot remain in an
unbounded cache.
If a Chat create request loses its transport response, the client retains the
key/body fingerprint but clears its rejected in-flight promise. Retrying the
same request then reaches the host's durable result replay; reusing the key for
a changed body still refuses before dispatch.
M13 first-run onboarding consumes identity and model-access facts from the
owning desktop composition. Identity never gates the conversation: a guest and
a signed-in owner traverse the same stages, because the desktop's model path
is the user's own harness under BYOK (the default model-access decision) —
onboarding projects `byok` for both and never shows a sign-in wall to start a
conversation. Onboarding never invents cloud-provided model access or displays
a raw credential field; a typed `none` projection still carries one safe
recovery action, and a future CP-provisioned entitlement (#552's client-facing
projection) is additive — it may grant cloud models, never a gate. When the
device has no harness, onboarding shows the harness install picker (Claude
Code, Codex, Antigravity and Pi up front, the rest behind Discover more) as a
dialog the
person can close; it encourages an install and never forces one. A failed
install shows plain words with Try again, and raw installer output does not
render. An unresolved project or AgentProfile remains a visible
setup gate rather than a fabricated default. Once ready, onboarding creates a
canonical Chat conversation with the initial prompt and a stable idempotency
key across transport retries. It sends no harness or model pin, leaving the
root-default policy and the existing staged launch transaction authoritative.
The adapter exposes `dev.harness.preferenceReset` for explicit reset-to-
discovered; the host's effective projection then returns the person's Pi first.
The initial UI projection and adapter are implemented in
`packages/dev-view/src/chat/onboarding/`. The desktop Chat entry mounts that
surface only after the authenticated runtime projection, ready worktree list,
and workspace `AgentProfile` list resolve from their owning authorities;
missing records leave the existing Chat surface in place and never create a
synthetic launch context. Returning desktop Chat instead attaches the selected live canonical session
from the authenticated runtime projection and paged session registry. It shares
Dev's project/session selection and the donor contextual hierarchy, including
its common collapse state. It does not require first-run worktrees, workspace
AgentProfiles or harness install facts to read an existing conversation.
Selection, scope replacement and unmount fence every deferred attachment;
failures keep a visible canonical retry state rather than silently substituting
team chat. View switches use read/stream operations only and cannot create,
launch or resume a session. First-run creation refreshes that same hierarchy.
The desktop API exposes no Control Plane model-entitlement projection, so
onboarding does not consult one: model access is the harness's own (BYOK),
identity is the device-local guest or the cloud-bound account, and neither
gates the launch. A CP-provisioned entitlement would arrive as an additive
projection, not a precondition. Packaged first-run certification remains an
M13.4 acceptance gate.

The Dev↔Chat switch proof drives the model from the Chat side through repeated
Dev projection and Chat attach cycles. Each cycle must observe the same
`runtimeSessionId`, generation-qualified event sequence and retained window,
draft, and transcript scrollback; the only allowed operations during a switch
are authenticated, mutation-free canonical hierarchy and generation-fenced
session reads. A switch never invokes create, launch, resume, cancel, archive,
or an event-log write.

Inline approval and question controls are fail-closed. The Chat transcript may
render an `approval.requested` or `question.requested` event, but it MUST keep
the corresponding response controls disabled with a visible reason until the
host supplies an authorized, generation-bound response operation through the
`DevRuntimeService` integration. A missing callback is not an invitation to
send a best-effort event, type into a PTY, or report success. The current
runtime operation registry has one approval response command, for a local
structured harness's permission request (`dev.harness.approval-answer`, see
"Harness permission requests" below); any other response command requires an
M11 contract that
binds account/workspace/runtime-node/session/generation, event identity, input
owner, capability, single-use/idempotency, and canonical resolved/expired
events. Until that contract exists, Chat's disabled state is the truthful
projection; a host may direct the user to another separately authorized
control surface when one exists, but Chat must not invent that route.

`packages/data` owns the scoped query keys and cancellation/invalidation seam;
`packages/state` owns only ephemeral selected IDs and presentation state. The
`DevRuntimeService`/provider adapter maps registry replies into this projection
and never creates a second session, event, approval, credential, or runtime-node
authority.

### Chat composer decision-layer consumer (M13 #533)

The Chat composer consumes control-plane `decision-resolution.v1` from
control-plane#558. The Adea-side request and reply types live under
`packages/dev-view/src/chat/composer/decision-layer.ts` and mirror the pinned
contract version `{ major: 1, minor: 0 }`: objective, AgentProfile, available
runtimes, entitlements, required capabilities, cost/latency preference,
project/profile defaults, and explicit pins are submitted as one request. The
reply contains the eight resolved outputs (harness, model, skills,
capabilities, runtime, sandbox, context package, and delegation), precedence
trace, diagnostics, and digest.

Auto mode always sends an empty `explicitPins` object. Customize mode forwards
the user's explicit pins; the composer never applies precedence or chooses a
harness/model locally. The response's logical `harnessId` is not treated as a
local `harnessInstallationId`: the authenticated host adapter must map the
resolved selection into the existing #400 `dev.session.create` plus
`dev.session.launchDefault`/`launchHarness` transaction with the same
idempotency key. If that adapter, the decision contract, or model entitlement
is unavailable, the consumer returns `auth_required` or `unavailable` with one
recovery action and does not launch a default.

Composer mode, agent, favorites, and recents may be persisted only under the
authenticated `(accountId, workspaceId, projectId)` preference key. Preference
records contain IDs and presentation choices only; credentials and credential
values are never persisted by the Chat package. No new Dev Runtime wire
operation is introduced by this consumer.

### Durable project/session authority (desktop host)

The desktop shell's project/session register is the host-side canonical
authority for local project bindings, runtime sessions, and the archive
journal — not a projection of other state. Its v2 authority record is
`{ scope, projects: ProjectBinding[], sessions, archiveRecords, sessionCreates?, sessionGroups? }`
with `ProjectBinding { projectId, repoIds, repos?, preferredRuntimeNodeId?,
defaultBaseRef?, bootstrapWorkflowId?, defaultHarnessId?, executionMode?, lifecycle, version }`.
A binding is keyed by the **cloud project id** (an opaque lowercase UUID the
client supplies) and holds only local facts; the cloud project record owns the
name, order, and grouping, so the register stores none of them and has no
project groups; it does hold person-made session groups (`sessionGroups`, see
"Session groups"). The wire `Project` is the binding projected with `id = projectId` and
the scope. One versioned snapshot payload commits bindings, sessions, and
`ArchiveRecord`s together in the WAL-backed per-scope
`dev-runtime/project-session/authority-v2-<sha256(scope)>.sqlite3` store
(schema version 2), so `dev.session.archive`/`dev.session.unarchive` persist
the session flip and its durable record in one SQLite transaction. The store
enables `journal_mode=WAL`, `synchronous=FULL`, and foreign keys on every
open, uses a format-version guard, and binds its single row to the
`(accountId, workspaceId, runtimeNodeId)` scope key before returning records.
For a device workspace scope the `workspaceId` is the selected cloud workspace
(the account and runtime node stay the local ones), so each cloud workspace
owns its own partition. The device-local guest partition is only read and emptied
when its projects and sessions follow a sign-in into the person's personal
workspace (`desktop-auth.md`, "Signed-out work follows a sign-in"). Each scope has an
independent database and ledger, so switching workspaces never makes one scope
open or overwrite another scope's file. The one sanctioned cross-scope read is the
counts-only `dev.summary.workspaces` operation (see "Cross-workspace run
summary"): it folds the shared harness run registry
(`dev-runtime/harness/runs.json`, which already holds every scope's runs) and
opens no other authority partition, ledger, or per-scope file; it counts only
scopes with the active scope's `accountId` and `runtimeNodeId`; and it returns
nothing beyond each counted `workspaceId` and two integers.

**v1 records are left unread (owner decision, no migration).** The v2 file
name differs from every v1 name (`authority.sqlite3`,
`authority-<sha256(scope)>.sqlite3`, their migration ledgers, and the legacy
`authority.json`/`projection.json` sources), so opening the v2 register never
opens, reads, rewrites, migrates, or deletes a v1 database or JSON source; those
files stay byte-identical on disk and the v2 partition starts empty. A stored
v2 record that carries `groups`, a project `name`, or `groupIds`, a scope
mismatch, a malformed payload, or an unsupported format/schema version fails
closed with `corrupt_state` and retains an unread database copy for recovery.
A good copy of the store (`<file>.good-copy`, `apps/desktop/shell/src/store-good-copy.ts`) is made
at most once an hour after the store read well, by SQLite itself (`VACUUM INTO`), which refuses a
damaged one. A store that answers `corrupt_state` is set aside whole as `.corrupt-<time>` and that
copy is read in its place through the same checks; `desktop_dev_runtime_status` then answers
`broughtBack` once, and the app says when the copy is from. Without a copy that passes, the
damaged store goes back where it was and stays refused. A store of a
newer version answers `unsupported_version` and its message says to update Adea.
One session row that is not JSON or does not decode hides only that session: it
stays in the store as it is, its owner history is kept, and no new remote session
attaches while such a row exists. A row of another scope still refuses the whole
store. The app
still starts then, without a Dev Runtime host: `desktop_dev_runtime_status`
answers `corrupt_state` or `unsupported_version`, every Dev Runtime command is refused, and
chats, tasks and settings keep working. After a start on a full disk it also answers
`retrying`: the window asks again every 15 seconds, and the shell starts the host itself once
the disk takes a file again (three tries at most). Each partition has
an owner-only sidecar ledger (`authority-v2-<sha256(scope)>.sqlite3.migration.json`)
that records the database identity and survives SQLite loss: a first open
creates a native-state ledger before accepting a save, and if the SQLite
metadata survives alone a missing ledger is regenerated before records are
returned. A ledger that is not JSON is kept aside as `.corrupt-<time>` and regenerated the
same way, but only when the database holds the one row of its own scope; with no row, or
for a readable ledger that names another database or scope, the store stays refused. Deleting both files is a complete local state loss with no surviving
identity; external backup or recovery protection must cover that trust
boundary.

The register serves `dev.project.import`/`clone`/`create`/`get`/`list`/
`update`/`archive`/`unbind` and `dev.session.create/get/list/archive/unarchive`. There
are no `dev.group.*` operations and no `dev.project.reorder`: order comes from
the cloud project list. `dev.project.create`, `dev.project.import`, and
`dev.project.clone` (both its `checkout` and `managed` modes; see "Clone sources
(`dev.project.clone`)") take the client-supplied `projectId`; a second binding for an already-bound project id,
or a non-UUID id, is refused with `identity_mismatch`. `dev.project.import`
binds a project to an **authorized root bookmark**: the canonical root is
resolved fail-closed through the roots authority inside the host — a
client-supplied path never reaches the register — and a second binding for the
same bookmark is refused with `identity_mismatch` instead of silently
duplicating. A linked worktree, a submodule (a `.git` file) or a bare repository
is refused with `not_git_repo` and what to add instead, since no session could
start in it. `dev.project.update` patches only binding fields (preferred
runtime node, default base ref, bootstrap workflow, default harness, execution
mode); a `name`
or `groupIds` key is an unknown key the body decoder refuses.
`dev.project.unbind { projectId, expectedVersion }` (`dev.project.manage`,
`project` resource binding) removes the binding record and publishes
`project.unbound`; it never stops a process and never touches repository or
worktree files, and like project archive it refuses with `invalid_state` while
any non-archived session on the project is still live. Before the binding goes
it revokes each root bookmark the project used (its bindings' bookmarks and its
repository records' bookmarks) that no remaining project still uses through a
binding, a shared repository id, or a repository record it owns. `dev.session.create`
binds the session to an in-scope binding and rejects a `repoId` outside its
bound repositories with `identity_mismatch`. It records where the session's
folder is: `hostId`, a folder host id naming this runtime's own device
(`device:<runtimeNodeId>`), and `folderPath`, the worktree's canonical root as
the composition proved it; neither comes from the request body. A folder host
id is `local`, `ssh:<name>`, `direct:<id>` or `device:<runtimeNodeId>`, with
the part after the colon URI-encoded (`packages/types/src/machine-host.ts`,
after Orca's `ExecutionHostId`), and is read relative to the runtime in the
record's scope: a viewer on that device reads its own `device:` id as `local`
(`folderHostForViewer`). Sessions stored before these fields keep decoding and
listing without them; the decoder refuses a malformed host id or a path with
control characters.

A project has any number of folders (adea#316, `packages/types/src/project-folders.ts`,
after Orca's `ProjectHostSetup`). A folder on this computer is one of the
project's repository bindings: `dev.project.folderAdd` with a `rootBookmarkId`
resolves the bookmark through the roots authority (never a body path), binds it
as the project's next repository (or its first, creating the binding) and
auto-adopts it as import does; one root is still bound to one project. A folder
on an SSH machine is one of that machine's approved roots
(`machineRootId`): only the association is stored, and a root can be in one
project. `dev.project.folderRemove` forgets a machine folder (the root stays
approved). A folder on this computer leaves the binding (`removeLocalRepo`:
the binding's version advances and `dev.project.updated` is published), and
its repository record and primary checkout record go as a removed project's
do; the folder stays on disk and its root bookmark stays authorized, so the
same folder can be added again. It is refused with `invalid_state` when it is
the project's first repository ("the project's main folder leaves with the
project"), while a session of the project not archived is bound to it
("archive the sessions in this folder first"), or while a managed or external
worktree of it is not archived ("archive the worktrees in this folder
first"). The associations and each folder's `repoIdentity` (the
canonical git remote key, `origin` then `upstream` then the first other remote,
after T3 Code's `parseGitRemoteRepository`) live in
`<dataDir>/dev-runtime/project-folders/folders-<scope digest>.json`, schema
version 1; with no file (version 0) every binding's repositories are its
folders and the first list writes them, and a file of another version is
refused with `corrupt_state` and never rewritten. Each list reconciles the file
with the register (dropping folders whose binding or approved root is gone).
`resolveProjectFolder` returns `resolved`, `missing` or `ambiguous` (after
Orca's `worktree-execution-host-resolution`): a path on two hosts is ambiguous
and a folder on a machine never resolves to a local path. `projectFolderTarget`
turns a resolved folder into where work runs: this computer, an SSH machine's
root, or (for a `direct:` host, adea#315) that machine's own Dev Runtime
(`kind: 'peer'`, "Dev work on machines this app controls"); a folder on an
account device has no target yet. A harness launched in
a project with more than one folder gets one line per folder (machine name,
path and repository) after the memory preamble, only when a first delivery is
sent anyway.

**One project per machine and folder (adea#326,
`packages/types/src/project-binding.ts`).** Every project folder is its own
project instance, bound to one stable host id and one canonical directory on
that host; the same repository (the same canonical git remote) on two machines
is two instances, never one project with two folders, and a folder on a machine
never resolves to a local path. The main folder's instance id is the project
id itself and any other folder's is the folder's own id, so sessions, pane
layouts, history and the project's name, icon and colour stay keyed by the
project id and nothing they hold is rewritten. `planProjectInstances` places
the main instance on the binding's first repository, else the first folder on
this computer, else the first folder; once a project has instances the project
id never moves onto another folder. The split is recorded in
`<dataDir>/dev-runtime/project-instances/instances-<scope digest>.json`, schema
version 1, written by each folder list (temporary file and rename, only when it
changed) and carried on `ProjectFolder.instanceId`; readers of an older host
derive the same ids. The migration reads only the stored folders, so a project
whose folders are on an offline machine migrates like any other; the folders
file is never written by it, so a build from before adea#326 keeps reading it
unchanged (rollback), and planning is deterministic, so deleting the instances
file plans the same ids again. A second folder of a project at the same host
and path (`duplicate_location`) or one whose host id this build cannot read
(`unknown_host`) is recorded as a conflict with no instance, never merged or
read as local; a file of a later version is refused with `corrupt_state` and
never rewritten. `resolveProjectInstance` places a session by its repository,
root, or host and path, and answers `missing` or `ambiguous` instead of
defaulting to the main instance. Every mutation enforces the scope
triple (`unauthorized`), the ownership epoch (`stale_generation`), and
optimistic concurrency (`stale_version`); a stored record that fails structural
decode fails closed with `corrupt_state` and is retained unread. Other Dev
Runtime authorities remain on the existing JSON store until an independently
reviewed migration slice covers their schema and rollback contract.

`dev.session.attachRemote { intentId, delegationId }` uses the existing
`dev.session.read` capability to represent one existing Control Plane child.
The shell independently reads the authenticated product endpoint twice with
its sealed desktop session, checks the active scope and reauthorizes the
channel before persisting. Both owner observations must agree. Exact replay
returns the same session; a new owner incarnation for the same canonical child
advances its local generation, while changed child or native-session identity
fails closed. The record has no local project, repository, worktree, terminal,
or HarnessRun. Local session lookup, listing, and harness operations do not
accept it. A stored view reads as disconnected until a fresh attach succeeds.
The observation grants neither native control nor transcript access, and is
not an independent restore-generation or all-writer fence. The product
requires a qualified CP contract 3.3 producer and released compatible SDK;
without them attachment remains unavailable.

`dev.session.list` applies its optional project, worktree, and archive-state
filters before pagination. Its signed request contract has no `runtimeSessionId`
filter. It orders matches by the stable
runtime session id using code-unit ordering, then treats `cursor` as a keyset
boundary: only ids greater than the cursor are eligible for the next page.
The default page size is 200; an explicit `limit` is an integer from 1 through 500. `nextCursor` is the last returned id only when another matching session
exists. The host never returns more than the requested page size. A caller
that needs a complete projection follows cursors under its own total bound and
fails closed if the continuation is malformed, repeated, or exceeds that
bound. The page observation time describes the host read and is not native
session snapshot data.

The M18 native-session snapshot adapter keeps only the existing snapshot
contract fields: stable session id, account/workspace/node ownership,
project/worktree references, archive and lifecycle facts, generation/version,
and nullable profile, harness-installation, and active-run identifiers. The
desktop source strips display labels, task/terminal/repository ids, and the
runtime projection kind. It never returns transcripts, terminal output,
process or provider payloads, local paths, credentials, or execution command
payloads. If the authenticated desktop source is absent, offline, or refuses a
read, the native-session domain remains unknown rather than captured empty.

The Workspace Details native inventory action reads this authoritative local
service independently of the cloud runtime-node registration list. It does not
translate a cloud registration ID into the separately minted local node ID.
The displayed workspace must match the signed service scope, and all returned
rows retain the exact account/workspace/local-node ownership checks.

On the client, project/session selection resolves only inside the active
scope's projection and enforces archive state, explicit revocation, generation
binding, and observation freshness; a stale projection renders a visible
staleness state instead of silently trusting the stored selection. Deep-link
selection (`devProject`/`devSession` query params) is deterministic: an
unknown query key survives, and a stale, archived, revoked, generation-stale,
or cross-scope link recovers to the closest live selection with a visible,
announced banner while the URL converges on the corrected selection.

**Shared workspace sidebar (ADR 0011).** The Dev contextual sidebar is the
shared `@adea-ai/workspace-nav` `WorkspaceNav` with the `dev` adapter, mounted
by `packages/dev-view/src/sidebar/dev-workspace-sidebar.tsx` in both the Dev
view and the desktop runtime Chat. Its hierarchy is workspace › project ›
leaf: only the active workspace is expanded; other workspaces are one row
each with running, needs-you, mention and unread chips, and selecting one
switches through the host's authorized workspace switch. The pure projection
is `buildDevNavSource` in `sidebar/dev-nav-model.ts`:

- **Projects** come from the cloud project list (names and order, active
  lifecycle only), joined by project id with the register's local bindings
  (`DevWorkspaceProjection`); the host's names also feed `projectNames`. A
  cloud project with no binding on this device renders as source `none`, and
  New session on it opens the Add project palette for its folder; a binding with no cloud row is hidden and
  logged once (`hiddenBindingIds`). The Dev selection resolves against the
  same list (`selectableDevProjects`): a hidden binding is never selected or
  recovered to, and a listed project with no binding is selectable with no
  sessions, so picking any project the sidebar shows opens it. Without a cloud list (fixtures, direct
  integrations) the bindings render in projection order with their host
  names. The sidebar offers no reorder affordance. A bound project's source
  is the projection's `source` as given (`local_repo`, `remote_only`,
  `none`): a remote-only project (managed bare clone) shows the cloud icon
  and never a checkout row; a `none` binding asks for a repository first.
- **Leaves** come from `dev.worktree.list`: the `primary` record is the
  checkout leaf (house row, labelled with the `headRef` it actually has checked
  out: the list re-reads a checkout whose HEAD file moved; never archived or
  deleted from here); `managed` and `external` records
  are worktree leaves, labelled with their branch and local title. Archived
  and deleted records are omitted. A live session bound to a worktree the list did not
  report keeps a session-derived leaf, so a refused or failed list never hides
  a session. Worktree records carry no timestamps, so list order stands in for
  recency within a project; the checkout leads.
- **Status** is observed, never a session field: `leafActivity` over the
  `dev.harness.runs` of the leaf's live sessions and the agent state reported
  by their live terminals (`dev.terminal.list`, OSC 7501) gives needs you,
  running or idle; a terminal reporting `working` counts on its own even when
  Adea did not launch it as a harness run, and overrules a lagging
  `awaiting_input` run. A leaf carries `runningCount` when more than one agent
  is working in it, and the collapsed project summary counts each running
  agent, so one session with two running terminals shows "2 running"; an idle
  leaf whose `taskId` names a cloud task in `in_review` is in review. **Diff
  counts** come from one `dev.worktree.diffSummary` batch for
  the worktree rows on screen (expanded projects only, checkout and
  session-derived rows excluded, at most 50 ids). A `git.statusInvalidated` for one
  visible worktree re-reads only that id (debounced 500 ms) and merges the count
  into its row.
- **Machines** (`dev.machine.list`, `dev.machine.roots`) follow the cloud
  projects: one row per SSH machine, titled with its `nickname` (else its
  name) and drawn with the icon of its `kind`, with the approved folders on it
  as leaves. The grouping row stays so a machine with no folders yet is still
  listed, but the folders carry the machine themselves.
- **Host marks** (`resolveHostDisplay` in `machines/host-display.ts`, after
  Orca's): every folder row on a machine ends with a small mark for that
  machine (laptop, desktop, server or cloud, its off variant in the
  destructive tone when it is unreachable or needs a login), and once any
  other machine is listed every local worktree, checkout and session row ends
  with a monitor for this computer; with this computer alone no row has one.
  Hovering a mark names the machine ("On devbox · Linux · reachable"), and the
  same words are in the row for screen readers. The title is always the
  person's name for the machine; what the machine reports about itself (its
  hostname) only ever fills the words after it.
- **Project folders** (`dev.project.folderList`, adea#316, adea#326): each
  folder of a project is a project row of its own, on its machine. The main
  folder's row is the project's (its checkout and worktree rows as above, or
  the folder on a machine); every other folder is a row `instance:<folder id>`
  listed right after it, with the project's name, icon and colour, its own
  repository's checkout and worktree rows (a folder on this computer) or the
  folder's leaf with that machine's mark (a folder on a machine: its terminals
  and harnesses go through `dev.machine.terminalCreate` and
  `dev.machine.harnessLaunch` with the folder's root). Records and sessions no
  repository claims stay on the first row on this computer. A row's leaves
  select in the project (its sessions, settings and commands are the
  project's) and the row stays selected; vertical and horizontal layouts read
  the same rows. A machine row keeps only the approved folders no project has,
  and a machine that cannot be reached keeps its rows, its marks in the off
  variant. When two folders of a project hold the same repository (the same
  canonical git remote, `origin` first), each mark's hover adds "Also on" and
  the other machines. New session (the + on a row or over the tabs, ⌘N)
  starts at once in that row's own folder (a project with several folders also has "New session in"): a folder on this computer other
  than the first starts on its repository's checkout (worktrees off) or on a
  new worktree of it branched from its own checkout (worktrees on); a folder
  on a machine opens as its row does and never starts on this computer. The project row menu's "Add on another machine" picks
  This computer (the folder picker, then `dev.project.authorizeRoot` and
  `dev.project.folderAdd`) or Another machine (an approved folder there, or a
  path typed in the shared path field, whose typeahead lists folders inside
  the machine's approved folders with `dev.machine.fileList`, approved with
  `dev.machine.rootAdd` first). The Add project palette lists each machine as
  a source ("On {machine}"): the folder there is approved first, then the
  project is created and bound to it with `dev.project.folderAdd`. Another
  folder's row menu has Project settings (the project's), its checkout's
  actions, Archive sessions (its own) and "Remove project", which asks first
  ("Remove {folder} from {project}?", "The folder stays on {this computer or
  the machine's name}. Sessions in it must be archived first.", Cancel or
  Remove) and takes only that folder out; the checkout row of a folder on this
  computer other than the first, and a machine folder's leaf, have "Remove
  from project" too. A refusal shows the runtime's reason. With more than one
  folder here, each checkout row names its folder beside its branch.
- **Project icon** (adea#326): a row whose project has no chosen icon (no key,
  or `folder`) wears its location's automatic folder icon: a cloud machine a
  cloud folder whatever it runs, else the OS the host itself reported (this
  computer's runtime and webview; SSH machines report none yet), else a server
  folder, never an OS guessed from a host name. The icons come from the
  Catppuccin icon set (`folder-cloud`, `folder-macos`, `folder-windows`,
  `folder-linux`, `folder-server`, with their `-open` variants when expanded),
  matching the Files tree's folders with the platform badge on the folder. A
  chosen icon is never replaced, by migration or by host changes; project
  settings offer "Use automatic icon", which stores the default key. Either way
  the icon's hover and the row's screen reader words name the machine (its
  nickname), its OS when reported, the folder and whether it can be reached
  ("devbox · Linux · /srv/app · unreachable"); an unreachable machine's
  automatic icon dims the folder and shows a destructive indicator dot.
- **Counts** for collapsed workspaces and the "Needs you" strip add the
  desktop `dev.summary.workspaces` counts (polled by the desktop lane every
  60s while the document is visible and again when it becomes visible) to the
  cloud account summary's mentions and unread channels.

Runtime reads are bounded and fail closed: one scope-wide worktree list, one
harness-run read, one terminal-list read and one location read (each at most 4
pages of 500) per refresh — on mount,
scope or projection change, when the document becomes visible, and on a 30s
poll while visible — and one diff batch whenever the visible worktree set
changes or after a refresh; a `git.statusInvalidated` that names a visible
worktree re-reads only that worktree's count (debounced 500ms). Typing, hovering
or selecting never issues a read.
A refused or malformed reply keeps the last observed rows instead of guessing
an empty list. A refresh that changes nothing keeps the rendered rows (the
tree reuses unchanged workspace, project and leaf objects, and counts-only
changes keep the expanded workspace mounted), so polling never drops keyboard
focus or an open menu. The one `stabilizeNavTree` in
`@adea-ai/workspace-nav/model` does this for Dev, Chat and Virtual alike, and
the desktop summary poll keeps its previous array when a read observed the
same counts.

Selecting a leaf selects its worktree's most recent live session (the current
selection when it is already on that leaf) and reports it through
`onSelectionChange`, which keeps `?devProject`/`?devSession` deep links and
`resolveDevSelection` authoritative; the top-bar breadcrumbs follow the
selected leaf's project and checked-out branch. The resolved selection and the
selected session's record are compared structurally (`sameDevSelection`;
worktree, primary terminal, generation and state for the record), so a
projection reload that resolves to the same session is not a selection change:
`onSelectionChange` is not re-reported, the closed-terminal hint is kept, and a
center terminal leaf keeps its mounted terminal (the leaf re-renders only when
its scope, session, worktree or terminal changes) instead of re-attaching and
replaying its scrollback. A leaf with no session starts
one with `dev.session.create` on that worktree and selects it once the
projection reloads. A project's "+" is "New session"; a project with no folder on this
device asks for one first. Worktree menus offer Rename (`dev.worktree.rename`,
local title), Copy link (the leaf's Dev deep link), Open in Finder
(`dev.files.openExternal` on the worktree root), Archive (`dev.worktree.archive`)
and Delete (`dev.worktree.cleanupPlan`, then a destructive confirmation listing
every planned step, the read-only cleanup consequences and any blocker before
`dev.worktree.cleanupCommit`). The
checkout menu offers Copy path and Open in Finder only; Share stays out until
leaf sharing ships and "Switch branch…" stays behind its flag. Where the host
supplies `openInNewWindow` (desktop), session rows, rows with a session,
project rows and (in the horizontal layout, where a project's sessions are its
tabs and have no sidebar row) each live session tab also offer "Open in new
window", which asks the host to show that
session or project in a pop-out window
([desktop authentication](./desktop-auth.md#pop-out-windows-adea404)); Copy
link leaves the pop-out's `adeaWindow` id out of the link. Project menus
offer Project settings, Task folders, Add on another machine, the checkout
folder's actions, Mark all as read, Archive sessions and Remove project (cloud
soft delete, then `dev.project.unbind` when bound; files are never touched).
Share, Archive and Delete for the project are in Project settings. "Add
project" opens the Add project palette. Mutations load on first use; refusals are shown inline
and announced, never swallowed.

The sidebar's shell is the published `@adea-ai/ui` `ContextualSidebar` and
`PixelResizeHandle` composition, shared with the Agent/Virtual
`AgentSidebar`: landmark "Workspace navigation", one stored width
(`adea:workspace-sidebar-width`, 243 to 448px, owned by the one
`@adea-ai/workspace-nav/sidebar-width` module) projected into the workspace
frame, the archive shelf in the footer. Shared UI owns the responsive
desktop/mobile shell, heading, scrolling and footer slots, collapse semantics,
edge resize handle, tree keyboard model and focus treatment; Adea owns the
data, the controlled open state and the width preference. Hosts pass the
initial `wideViewportAtLoad` seed and update the same host state through
`onOpenChange`; a desktop-open state is cleared when a wide-loaded view enters
the mobile breakpoint, while an intentional open at narrow boot is retained.
Closing the mobile sheet returns focus to the global sidebar opener through
`restoreFocusRef`. Selecting a leaf or another workspace closes the mobile
sheet; expanding or collapsing a project is disclosure only and keeps it open.
Row menus use the context's `portalMount()` so they remain inside the mobile
dialog's accessibility tree, and the sheet drops focus tooltips so Escape
dismisses it. The archive shelf uses shared row, action, scrolling,
empty-state, alert and focus-managed destructive confirmation components.
Failed archive reads name their error and preserve previously loaded rows;
absent archive timestamps are labeled unavailable rather than implying
recency. A successful restore returns focus to the persistent shelf control if
its removed button still held focus. Restore calls the authenticated unarchive
contract, and deletion still requires confirmation and reports the missing
host contract rather than fabricating success. With no project selected the
center shows the one standard Dev empty view ("Select a project") rather than a
second empty state; it never authorizes mock data. Dev focus mode and full-width utility surfaces suppress conflicting
contextual navigation while the shared owner remains mounted; the global rail
remains visible.

### Browser lane

```text
provisioning → ready → navigating ↔ ready → suspended → ready → closing → closed
                          └→ crashed → recovering|closed
```

Automation ownership is `none | agent | human_takeover`. Transfer increments
generation and invalidates old input. Browser lane kind and profile identity are
immutable for the lane lifetime.

A lane outlives its browser process. A lane that no pane has watched and no
engine call has used for 10 minutes has its Chrome closed; a `ready` one rests as
`suspended`, with the same generation and grants and the page it showed. The next
attach or engine call starts Chrome again on the same profile, and the page is
admitted afresh through the navigation gate. Only `laneClose` ends the lane.

### Device session

```text
discovering → available → starting → attached ↔ suspended → stopping → stopped
```

A physical device additionally requires paired/authorized state. Adea may stop
only simulator/emulator processes it launched and still owns.

`dev.device.capabilities` is a read-only, host-probed report with one row each
for iOS and Android. The iOS probe uses the fixed `xcrun simctl list devices
-j` command. Android requires successful `adb devices -l` and `emulator
-list-avds` probes; a successful probe with no devices or AVDs means the
toolchain is available with an empty inventory. A missing executable, nonzero
exit, or malformed inventory response is `unavailable` and identifies the
fixed `missingPiece` where known. The report never includes command output,
stderr, or host paths. Device inventory MUST only be built from successful,
validated probes, so a missing tool cannot masquerade as an empty inventory.

### Cleanup job

Every transition is journaled before its side effect:

```text
draft → preflighted → approved → running → completed
          └→ blocked             ├→ partial → running
                                 └→ recovery_required → running|rolled_back
```

The plan contains immutable observed facts and their versions. Commit refuses
if any fact changed. Retrying the same idempotency key resumes; it does not
repeat a completed side effect.

### Cleanup preview

`dev.worktree.cleanupPlan` returns the immutable plan plus a read-only
`consequences` list computed from the same observed facts: one entry per
dirty, untracked, conflicted, unpushed, protected, leased, attached-owned,
nested, external/dangerous or removal consequence, each with a stable `kind`,
`blocking` and bounded `detail`. The list is display-only — it never
authorizes execution — and the plan's `steps`, `blockers` and `digest` remain
the only commit inputs. A plan whose selected steps include a destructive step
requires a blocker-free preflight, while a narrowed plan of non-destructive
steps (for example `prune_retained_data`) stays commit-eligible under the
same blockers. The automatic policy path accepts no step outside
`quarantine_worktree`, `unregister_worktree`, `delete_quarantine`,
`delete_branch` and `prune_retained_data`, and a malformed or unprovable
policy lifetime fails closed at evaluation.

A reusable `CleanupPolicy` is `draft → approved → disabled|expired|superseded`.
Only an authenticated user with the cleanup-policy capability may approve it.
Approval binds project, policy version, exact predicates, allowed step kinds,
and optional expiry; editing any field creates a new draft/version. The
draft's user-requested lifetime travels in the dedicated `policyExpiresAt`
body field — the transport authority field named `expiresAt` stays forbidden
in every command body — while the trusted stored/reply record keeps the
`expiresAt` shape. An automatic
policy MUST include `clean`, `pushed`, `pull_request_merged`,
`no_active_leases`, and `no_active_owned_resources`; implementations may require
additional predicates but may not omit these five. It MUST reread every
predicate and ordinary cleanup proof at execution time.

Automatic execution may perform only `quarantine_worktree`,
`unregister_worktree`, `delete_quarantine`, `delete_branch`, and
`prune_retained_data`, and only when each appears in `allowedSteps`. It MUST NOT
run teardown or stop any process, terminal, harness, server, browser, or device;
`run_teardown` and `stop_owned_resource` always require confirmation on the
current run. Automatic execution proceeds only when every predicate is
authoritative and true and there are no blockers. `unknown`, `stale`, missing
PR/push/lease/process truth, or any owned/external resource requests
confirmation instead. Each evaluation and run emits a secret-free audit record.
Disabling/superseding is immediate for runs that have not committed their first
destructive step; expiry is checked again before every step.

## Command envelope and authorization

All privileged commands use a versioned authenticated channel. The operation
list here is a selection; the [operation registry](./dev-runtime-operations.json)
is the complete one:

```ts
type DevOperation =
  | `dev.capability.${'snapshot'}`
  | `dev.project.${'list' | 'get' | 'import' | 'clone' | 'scan' | 'create' | 'update' | 'archive' | 'unbind' | 'bookmarks'}`
  | `dev.repo.${'list' | 'inspect' | 'refresh' | 'authorize' | 'adopt' | 'remove' | 'credentialRefs'}`
  | `dev.connections.${'get' | 'setGitHosting' | 'setHarnessAccount'}`
  | `dev.worktree.${'list' | 'create' | 'retryBootstrap' | 'lease' | 'releaseLease' | 'mergePlan' | 'mergeCommit' | 'archive' | 'unarchive' | 'cleanupPlan' | 'cleanupCommit' | 'cleanupResume' | 'cleanupJobs'}`
  | `dev.terminal.${'create' | 'attach' | 'detach' | 'input' | 'resize' | 'signal' | 'terminate' | 'search' | 'list' | 'shellProfiles'}`
  | `dev.session.${'create' | 'get' | 'list' | 'launchDefault' | 'launchHarness' | 'resumeHarness' | 'restoreCheckpoint' | 'cancelHarness' | 'answerHarnessApproval' | 'answerHarnessQuestion' | 'events' | 'transferInput' | 'archive' | 'unarchive'}`
  | `dev.harness.${'install' | 'installStatus' | 'acpConnect' | 'acpConnections' | 'acpClose' | 'preferences' | 'preferenceUpdate' | 'preferenceReset' | 'runStatus' | 'runs'}`
  | `dev.harness.accountProfiles.${'list' | 'create' | 'delete'}`
  | `dev.files.${'list' | 'stat' | 'read' | 'write' | 'create' | 'rename' | 'delete' | 'copy' | 'search' | 'openExternal' | 'readStream' | 'writeStream' | 'renameOverwritePlan' | 'renameOverwriteCommit' | 'deleteTreePlan' | 'deleteTreeCommit' | 'copyTreePlan' | 'copyTreeCommit'}`
  | `dev.git.${'status' | 'history' | 'diff' | 'stage' | 'unstage' | 'discardPlan' | 'discardCommit' | 'commit' | 'fetch' | 'checkpoint' | 'restorePlan' | 'restoreCommit'}`
  | `dev.browser.${'laneCreate' | 'laneClose' | 'lanes' | 'attach' | 'navigate' | 'targets' | 'viewport' | 'screenshot' | 'annotate' | 'inspect' | 'diagnostics' | 'takeover' | 'release' | 'input' | 'capture' | 'cookieImportPlan' | 'cookieImportCommit' | 'cookieSources' | 'cookieSourceDomains' | 'profileReset' | 'profilePolicies'}`
  | `dev.computeruse.${'capabilities' | 'lanes' | 'laneCreate' | 'laneClose' | 'consent' | 'attach' | 'input' | 'takeover' | 'release'}`
  | `dev.device.${'capabilities' | 'list' | 'sessions' | 'start' | 'attach' | 'input' | 'screenshot' | 'stop'}`
  | `dev.github.${'account' | 'repository' | 'issues' | 'milestones' | 'pullRequest' | 'pullRequests' | 'checks' | 'pushPlan' | 'pushCommit' | 'createPullRequest' | 'updatePlan' | 'updateCommit' | 'mergePlan' | 'mergeCommit'}`
  | `dev.github.${'pullRequestSummaries' | 'pullRequestSummary' | 'timeline' | 'commits' | 'files' | 'checkLog' | 'labels' | 'assignableUsers' | 'branches' | 'compare' | 'comment' | 'threadReply' | 'threadResolve' | 'metadataUpdate' | 'submitReview' | 'rerunFailedJobs' | 'autoMergePlan' | 'autoMergeCommit' | 'syncBranchPlan' | 'syncBranchCommit'}`
  | `dev.resources.${'snapshot' | 'processes' | 'ports' | 'metrics' | 'usage' | 'stopPlan' | 'stopCommit' | 'retainedData' | 'restartPlan' | 'restartCommit' | 'foreignStopPlan' | 'foreignStopCommit' | 'janitorScan' | 'janitorMeasure' | 'janitorPlan' | 'janitorCommit' | 'worktreeStorage' | 'preferences' | 'preferencesUpdate'}`
  | `dev.cleanupPolicy.${'list' | 'createDraft' | 'approve' | 'disable' | 'evaluate'}`

type DevCommand<K extends DevOperation, T> = {
  schemaVersion: 1
  operation: K
  requestId: string
  nonce: string
  idempotencyKey?: string
  issuedAt: string
  expiresAt: string
  scope: Scope
  capabilities: readonly DevCapability[]
  resource?: { kind: string; id: string; generation: number }
  body: T
}

type DevReply<K extends DevOperation, T> =
  | {
      schemaVersion: 1
      operation: K
      requestId: string
      ok: true
      value: T
      observedAt: string
    }
  | {
      schemaVersion: 1
      operation: K
      requestId: string
      ok: false
      error: DevError
    }

type AuthorizedDevFrame<K extends DevOperation, T> = {
  channelId: string
  clientCredentialId: string
  command: DevCommand<K, T>
  proof: string // M10 signature/MAC over the canonical command digest and channel binding
}
```

The only control-plane transport method names are
`dev.runtime.handshake.v1` (negotiate versions/capabilities and obtain a
channel), `dev.runtime.execute.v1` (one `AuthorizedDevFrame`/`DevReply`),
`dev.runtime.events.v1` (cursor-resumable event stream), and
`dev.runtime.stream.attach.v1` (terminal/browser/device/computer-use bulk
stream negotiated from an authorized execute reply).

Scope admission is identity-first and account-optional: the shell mints a
durable device-local identity on first boot (a guest scope triple persisted
owner-only; see [desktop authentication](./desktop-auth.md)), so the whole
catalog serves a signed-out, offline machine with no prompt. The trusted
window selects a device workspace scope (`desktop_identity_select_workspace`)
for each cloud workspace the presented desktop session or guest temporary
credential is a verified member of: `{ local accountId, cloud workspaceId,
local runtimeNodeId }`, kind `device`. Membership is proven against the cloud
workspace listing and cached per credential digest for 24 hours, so offline
selection reaches only already-verified workspaces; a non-member, an
unverifiable workspace, or a lapsed membership fails closed with a typed error
(`unauthorized`, `workspace_unavailable`). The refusal never strands the local
runtime: the window then calls `desktop_identity_use_device_local`, which drops
the device selection and returns the shell to its device-local identity (kind
`guest`), and Dev binds to that scope, so projects, terminals and source control
need neither an account nor the cloud. A scope change revokes every channel
and the host recomposes under the new scope. A paired cloud bind takes
precedence over the device selection until sign-out returns to the device
selection or the device-local identity; the renderer can never self-assert any
of them. `dev.capability.snapshot`
projects the ACTIVE identity's availability surface: the shell's own window —
guest or cloud-bound — holds the machine's FULL capability catalog, because
the real authorization lives in scope admission and the command providers
(path containment, owner approvals, generation fences), not in this
projection; `unavailable` is empty for the local owner. Scoped capability
subsets arrive with remote callers (M14 runtime nodes), which authenticate as
a different identity class than this trusted local channel. The normative
[`dev-runtime-operations.json`](./dev-runtime-operations.json) registry provides
all 244 operation names, exact body shapes, exact reply types, complete required
capability sets, resource requirement/kind, and stream protocol/direction. Code
generation and decoders use that registry; prose or a handler cannot add or
weaken an operation. `apps/web/src/lib/desktop-dev-runtime.ts`
constructs typed commands but cannot read credential secret material; the
injected desktop bridge sends them through the authenticated M10 channel and
keeps the channel secret in its closure while binding `channelId`,
`clientCredentialId`, and `proof`. The host rejects a bare `DevCommand`.

Every registry operation has a strict unknown-key-rejecting request decoder in
`packages/types/src/dev-runtime.ts`. The foundation decoder accepts typed error
replies and fails closed for every success reply until the operation-owning
provider slice adds that reply DTO's strict decoder and tests before registering
a handler. No generic object fallback is permitted. The registry's `body` field
is the sole request-shape DSL: braces denote the
entire flattened object; every named field is required unless marked `?`; `|`
denotes an exact closed union; `[]<=N`, string/number ranges, and byte units are
inclusive limits; `sha` is lowercase hexadecimal Git object ID accepted only at
the repository's object format; `sha256` is 64 lowercase hexadecimal digits;
`timestamp` is UTC RFC 3339; `uint64-string` is canonical unsigned decimal
for every unbounded uint64 value; named types resolve to the exact DTO in this
spec and reject unknown keys.
`reply` is the complete success value; `Page<T>` is
`{ items: T[]; nextCursor?: string; observedAt: timestamp }`. The registry is
machine checked against the catalog. No prose wrapper, alternate nesting, or
implicit extra field is allowed.

Browser-safe command-construction metadata is generated from this same registry
in `packages/types/src/dev-runtime-operation-metadata/`. Each operation has its
own pure module, and `@adea-ai/types/dev-runtime-operation-metadata` is the
tree-shakeable barrel for eager callers and the unavailable-provider capability
list. `@adea-ai/types/dev-runtime-metadata` preserves the dynamic-client
compatibility aggregate by importing those same generated definitions. Eager
callers bind their exact operation entry; the shared builder uses the operation
carried by that entry together with its capability and resource requirements.
These generated forms carry the same registry facts and do not create a second
authorization source.
The dynamic map projects each named binding through one shared helper, retaining
exactly `capabilities` and `resource` with their literal types. This avoids
repeating the projection code for every operation while keeping per-operation
imports independent and the wire/registry contracts unchanged.

No body accepts `unknown`, an open record, a shell command string, an absolute
path where a `WorkspacePath` is required, or identity/capability/channel
authority. `resource` is absent only where the operation registry says `null`; otherwise
it is mandatory, its `kind` is the registry prefix before `:`, and its `id`
duplicates the body's target ID for confused-deputy rejection. A paired commit
is only an operation for which the registry also contains the same stem ending
in `Plan` (for example `cleanupPlan`/`cleanupCommit`, `pushPlan`/`pushCommit`, or
`discardPlan`/`discardCommit`). Its body intentionally contains only
`planId`/`planDigest`; the host loads the immutable unexpired plan, and envelope
resource kind/ID/generation MUST equal that plan's bound target before digest or
side effects are evaluated. `dev.git.commit` is not paired with a plan; its body
therefore includes `worktreeId` and must duplicate the envelope resource ID. Its numeric
generation is the record's `generation` when present, otherwise the record's
`version`; provider snapshots expose a monotonic cache generation; file/root
operations use the owning Worktree generation. The host returns these values in
read models and rejects a value it did not issue or that no longer matches.
Concrete aliases and success DTO decoders are generated/transcribed exactly
from the operation registry and written with decoder/property tests before their
handler in the manifest-owning slice; implementations do not choose different
fields. The
envelope's sorted `capabilities` MUST equal the registry set exactly; the M10
gate independently derives the same set from `operation` and rejects missing,
extra, duplicated, or differently ordered values. Canonical order is ascending
Unicode code-point order over the ASCII capability strings. `resource` presence, kind,
and ID/generation binding MUST equal the registry entry.

The M10 gate MUST verify, in this order:

1. channel credential/signature and trusted client/webview identity;
2. expiry, nonce/replay status, schema, payload size;
3. authenticated user and account/workspace capability;
4. eligible runtime node and RuntimeConnection route;
5. resource belongs to scope and expected generation;
6. operation-specific root, lease, credential, and state preconditions;
7. idempotency record before mutation.

`nonce` is base64url without padding, contains at least 128 bits from a
cryptographic RNG, and is generated for one request by the authenticated client
channel. The channel signature/MAC binds nonce, request ID, canonical command
digest, client credential ID, operation, sorted required capabilities, scope,
resource/generation when required, issued/expiry times, and idempotency key. The M10 gate atomically stores the consumed nonce under
`(clientCredentialId, accountId, workspaceId)` through expiry plus 30 seconds;
a repeated nonce is `replay_rejected` even when the body matches. A logical
retry uses a fresh request ID and nonce but the same idempotency key. Nonces are
never reused after reconnect or credential rotation.

The in-process dispatch seam (`authority.dispatchLocal`, M12) lets trusted shell
code — today only the git watcher lane's `readStatus` seam — dispatch a
FULLY-FORMED `DevCommand` through the same terminal steps the socket path runs:
structural validation by the exact `decodeDevCommand` decoder the authorized
frame path reaches, the freshness/expiry window, scope admission through
`authorizeCommand` (which receives no channel identity on this lane), capability
derivation against the registry, registered-provider invocation, and the same
`DevReply`/audit/refusal machinery. The seam fails closed: it accepts only the
authority's module-private `INTERNAL_DISPATCH_MARKER`, and any other value
throws `channel_unauthenticated` before the command is examined. The marker
stands in for exactly the proofs an internal caller satisfies STRUCTURALLY,
because it authors the envelope in-process and holds no client-supplied bytes:
trusted origin (the shell process itself is the trust boundary the socket path
proves with loopback origin checks), channel credential and identity proof
(there is no channel to authenticate and no secret to verify), and replay
(the envelope is minted fresh per dispatch inside the trust boundary, is never
serialized onto a transport, and remains bounded by the freshness window). The
seam never accepts a raw frame, a proof, or any client-supplied bytes; resource
binding, the generation fence, and ready-lifecycle re-proofs stay with the
provider exactly as for an external caller. Audit records for this lane carry
no channel fields, which is what makes an internal dispatch distinguishable
from socket traffic; counters and typed refusals are shared with the socket
path.

A remote client never connects directly to an arbitrary host port. It uses the
authorized RuntimeConnection route, whose host repeats scope/generation checks.
A host refusal is not translated into local success.

Defaults:

- command expiry: 60 seconds; maximum accepted clock skew: 30 seconds;
- credential-vault master keys are held by the host OS credential store (macOS
  Keychain in the desktop lane), never by a `vault.key` file in app data;
  unavailable or denied stores fail closed. Packaged macOS startup defaults to
  the established `/usr/bin/security` adapter; native `Bun.secrets`
  availability alone does not qualify its use by the Electrobun Worker.
  Explicitly injected ports remain available for tests/qualification, and
  non-Darwin builds retain supported runtime-based selection. Both macOS
  adapters address the existing generic-password service/account
  (`com.adea.desktop.dev-runtime` / `master-key-v1`) and preserve its exact
  32-byte key. Whenever `Bun.secrets` is selected, migration still reads,
  writes, and verifies the legacy key before opening the vault; backend errors
  fail closed without generating or replacing a key.
- vault metadata uses `dev-runtime/vault/credentials.sqlite3` with WAL and
  full-sync durability. The SQLite row contains only strictly decoded
  `CredentialRef` metadata; sealed credential files remain separate, and
  plaintext, sealed bytes, and any vault key material are refused before a
  record reaches SQLite. The prior `credentials.json` envelope is retained as
  a recovery source and is imported transactionally through an owner-only
  migration ledger that binds the source digest and SQLite database identity.
  Restart retries an interrupted migration from the untouched source;
  scope-mismatched, corrupt, or lost SQLite state fails closed and retains the
  unread database for recovery. The legacy source is never deleted; migration
  leaves it unchanged, while revocation writes a redacted metadata tombstone
  there after the sealed file is removed so an older runtime cannot resolve a
  revoked reference during a downgrade or crash recovery.
- attach/input tokens: single-use where possible, at most 60 seconds;
- control payload: 256 KiB; bulk operations use bounded streaming, not a larger
  control message. The loopback gateway counts streamed UTF-8 bytes before
  decoding and cancels a body that crosses its route-specific limit;
- idempotency key: 1–128 printable ASCII characters, scoped to operation +
  account + workspace + node + resource;
- completed mutation result retention: 24 hours minimum, 7 days maximum;
- no automatic retry of destructive commands; the coordinator resumes them by
  idempotency key after rereading state.

### Bulk stream attach protocol

```ts
type DeviceGesture =
  | { kind: 'tap'; x: number; y: number }
  | {
      kind: 'swipe'
      fromX: number
      fromY: number
      toX: number
      toY: number
      durationMs: number
    }
  | { kind: 'key'; code: string; action: 'down' | 'up' }
  | { kind: 'text'; text: string }

type DevStreamGrant = {
  schemaVersion: 1
  grantId: string
  protocol:
    | 'terminal-bytes-v1'
    | 'browser-frames-v1'
    | 'device-frames-v1'
    | 'desktop-frames-v1'
    | 'file-bytes-v1'
    | 'runtime-events-v1'
  channelId: string
  scope: Scope
  resource: { kind: string; id: string; generation: number }
  direction: 'read' | 'write'
  fromSequence: string
  expiresAt: string
  maxFrameBytes: number
}

type DevStreamAttach = {
  schemaVersion: 1
  grantId: string
  requestId: string
  nonce: string
  fromSequence: string
  proof: string
}

type DevStreamFrame =
  | {
      type: 'opened'
      protocol: DevStreamGrant['protocol']
      generation: number
      nextSequence: string
    }
  | { type: 'data'; sequence: string; bytes: Uint8Array }
  | {
      type: 'video'
      sequence: string
      timestampMs: number
      generation: number
      viewportSequence: number
      width: number
      height: number
      keyframe: boolean
      bytes: Uint8Array
      page?: BrowserVideoPage
    }
  | { type: 'input'; sequence: string; generation: number; bytes: Uint8Array }
  | {
      type: 'gesture'
      sequence: string
      generation: number
      gesture: DeviceGesture
    }
  | {
      type: 'resize'
      sequence: string
      generation: number
      cols: number
      rows: number
    }
  | { type: 'ack'; throughSequence: string; availableCreditBytes: number }
  | { type: 'heartbeat'; observedAt: string; throughSequence: string }
  | {
      type: 'resync'
      reason: 'sequence_gap' | 'checkpoint_required'
      checkpointSequence: string
    }
  | { type: 'error'; error: DevError }
  | {
      type: 'close'
      code: 'normal' | 'expired' | 'revoked' | 'stale_generation' | 'backpressure' | 'incompatible'
      reason?: string
    }
```

The execute reply issues the grant; it is random, single-use, expires within 60
seconds, and is MAC-bound to client credential, channel, protocol, scope,
resource/generation, direction, sequence, and limits. Attach consumes it and
rechecks channel credential, nonce, scope, generation, and current capability.
Gesture coordinates are normalized 0–1, swipe duration is 10–10,000 ms, key
codes come from the versioned device allowlist, and text is at most 4 KiB.
Frames after `close`, frames in the wrong direction, mis-sequenced client
input, oversize frames, stale generations, or sequence wrap are rejected and
close the stream. The two directions sequence client frames differently, and
the validator enforces each per its grant: on `read` grants only client credit
(`ack`) rides inbound; on `write` grants byte-bearing `input` frames carry
byte-offset sequences — the first chunk lands exactly on the grant's
`fromSequence` and every later chunk on the running offset end (previous
offset + bytes length), so gaps, replays, and overlaps are all refused typed —
while byte-less `gesture`/`resize` frames keep strictly increasing event
sequences that never fall behind bytes already consumed. `data`/`input` bytes
on the authenticated WebSocket are never JSON/base64-transcoded. Browser/device
video uses `video`; terminal output uses `data`; control frames are canonical
CBOR with a 64 KiB maximum unless the grant's lower bound applies. Server output
pauses when credit is zero; client input never exceeds the grant and subsystem
queue caps. Reconnect obtains a new grant and starts from the last acknowledged
sequence/checkpoint; it never reuses attach proof or guesses continuity.
If a newly authenticated `opened` frame changes the terminal generation, the
client may continue reading from that frame's generation-scoped cursor, but it
MUST discard queued input from the old generation and report typed
`stale_generation`; later writes use only the newly authenticated generation.
If a client input send throws, delivery is ambiguous; the client MUST close the
stream, discard queued input, report typed `delivery_ambiguous`, and never retry
those bytes automatically. The pane presents safe copy derived from the error
code rather than rendering host-provided error text.

The real terminal pane routes both raw key input and composed drafts through
one bounded, generation-fenced transport queue. It clears a composed draft
only after that queue accepts it; a rejected draft remains editable. Fitted
PTY dimensions use that same authenticated transport, which sends changes
immediately when open and coalesces them until an authenticated reconnect.
Automatic PTY resizing can be disabled when manage capability is absent.
Native connections use server-only heartbeats.

The renderer's terminal adapter is constructed from the exact selected
`TerminalRecord` and never discovers a replacement by taking the first ready
terminal. The first commands use that captured record's scope and bind its
terminal ID and generation; the runtime session remains part of the selected
record identity. On reconnect, the adapter lists only that runtime session,
requires one exact terminal ID in the same scope, and mints fresh read and
write grants for its current generation. The read grant starts at the terminal
transport's current output cursor if its generation is unchanged; after a
generation change, it starts at that generation's `0` anchor. The write grant
has its own byte-offset cursor, initialized from its grant and advanced only
after the local write socket accepts a frame. The output cursor is never reused
for input. Larger renderer writes are split into frames no larger than the
write grant's `maxFrameBytes`. Each grant must match the requested protocol,
direction, scope, terminal resource, generation, and cursor; both grants must
use the same channel and distinct grant IDs. Each `opened` frame must match its
grant's protocol, generation, and cursor before the pane is told the socket is
open. The adapter routes ACKs only to the read stream and byte input only to
the write stream. Resize uses the registered `dev.terminal.resize` control
operation bound to the same terminal generation, never a read grant. The
adapter requires measured relay buffering and refuses a stream provider that
cannot report it; it does not assume an empty queue. While the paired grants
open, it retains at most 1 MiB and 256 read frames; overflow is retryable
backpressure, so the next read grant restarts from the unchanged output cursor.

The desktop relay exposes measured `bufferedAmount` for its locally retained
JSON-safe frames, including frames waiting for attach and in-flight invokes.
This value does not claim to measure the kernel socket or host input queue.
Each input snapshots the submitted bytes and obeys the grant frame bound;
terminal input retained by one relay is capped at 1 MiB, including a stricter
1 MiB encoded backlog and 4,096-frame bound covering ACKs and empty inputs.
Local subscriptions are removed immediately, before waiting for host cleanup.
Overflow returns
non-retryable `backpressure` and closes the relay. A terminal consumer whose
provider lacks this measurement must not substitute zero. Closing while proof,
event subscription, or host open is pending fences the eventual result,
releases listeners and queued input, and retires a late host bind. Invokes that
already began may have reached the host; subsequent queued invokes are dropped.

The desktop renderer's signed `desktop_file_stream` event bridge is a JSON
relay, so browser video crossing that leg is split into strict `video_chunk`
envelopes rather than sending a whole image through a command or event. Each
chunk carries the authenticated generation, monotonic frame sequence,
viewport sequence, timestamp, keyframe flag, pixel dimensions, total byte
length, index/count, byte offset, and canonical base64 bytes. Raw chunks are
at most 64 KiB; the complete frame is at most 8 MiB and 128 chunks; the
serialized envelope is at most 128 KiB; dimensions are at most 4096×4096.
Offsets and metadata must remain contiguous and stable. The web transport
holds at most one incomplete frame per attached stream and drops partial state
on timeout, close, or generation mismatch. A reassembly timeout reports a
retryable typed `timeout` and tears down the relay so the caller can obtain a
fresh grant and attach again. The consumer runs only after a complete frame
passes reassembly; partial chunks are never acknowledged. Input remains a
separate write-direction grant. This transport does not authorize pixels for
display: BrowserPane remains closed to image projection while host redaction
provenance is `redacted: false`.

Browser annotations respect the same boundary (#718). The pane's annotate
surface is the shared `AnnotationSurface`, displaying viewport geometry, never
page pixels: the user drags a region (or anchors a bounded note), or presses
Space for a centered mark before adjusting it with the keyboard, over a
frame-shaped box expressed in normalized
0..1 coordinates, and only `dev.browser.annotate` reaches the host, which
captures the screenshot at submit time and binds the reply's `screenshotId`
to the frame it captured. A draft is bound to one lane generation and page
target; any context change, Escape, or the discard control drops it without a
command. While submission is pending, pointer and keyboard geometry changes,
tool selection, note editing, and duplicate submits are disabled; Escape can
still discard the draft.
Completion or draft invalidation releases the pending gate so the next
annotation can be drawn and submitted. Runtime, account/workspace/session,
lane generation, target, and disposal changes retire pending replies and clear
obsolete annotation results; a late reply cannot restore them.
The annotate control is disabled with a stated reason whenever the
lane cannot serve a capture — service unavailable, no lane or page target, a
crashed/closing lane, or the packaged human-embedded lane whose CDP handle
Electrobun does not expose. Annotating sends the page no input, so any visible
lane can be annotated whoever owns it (agent-owned, task-owned or under
takeover); no takeover is needed. Takeover keeps the lane's engine attached:
annotate, capture and navigation work under it. The pane does not offer to
create a human-embedded lane, and does not read targets for one. Element picking stays
selector-driven through `dev.browser.inspect`; the operation deliberately
provides no preview-pixel click picking.

On the desktop shell the channel rides one loopback WebSocket
(`/__adea/channel`) upgraded only for a request that passed the trusted-origin
gate. Its first text message completes `dev.runtime.handshake.v1`; later text
messages carry `{ method, frame | attach | payload }` for
`dev.runtime.execute.v1`, `dev.runtime.stream.attach.v1`, and
`dev.runtime.events.v1`. Every subsequent message is binary: one marker byte
followed by canonical CBOR of the control-frame object (`opened`, `ack`,
`heartbeat`, `resync`, `error`, `close`) or of the byte-frame metadata plus an
exact `byteLength` (`data`, `video`, `input`, `gesture`, `resize`) followed by
the raw bytes. `packages/types/src/dev-runtime.ts` owns the canonical-JSON and
proof-message builders and the canonical-CBOR codec so the client adapter and
the host MAC byte-identical inputs; the channel MAC is HMAC-SHA256 under a
256-bit per-credential secret returned exactly once by the handshake and never
persisted, logged, or exposed to renderer state. A page load's own handshake
reply also carries `windowSecret`, the key that renews its credential
([desktop-auth.md](desktop-auth.md)); the reply to a renewal does not.

## Command catalog

Exact transport method names are stable once shipped. These are the families;
adding a privileged command requires this spec, decoder, M10 policy,
audit classification, and deny-by-default tests in the same change.

| Family                       | Required operations                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `dev.capability`             | `snapshot`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `dev.project`                | `list`, `get`, `import`, `clone`, `scan`, `create`, `update`, `archive`, `unbind`, `bookmarks`, `authorizeRoot`, `browse`, `createNew`, `folderAdd`, `folderList`, `folderRemove`                                                                                                                                                                                                                                                                                                               |
| `dev.repo`                   | `list`, `inspect`, `refresh`, `authorize`, `adopt`, `remove`, `credentialRefs`                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `dev.connections`            | `get`, `setGitHosting`, `setHarnessAccount`                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `dev.worktree`               | `list`, `create`, `retryBootstrap`, `lease`, `releaseLease`, `mergePlan`, `mergeCommit`, `archive`, `unarchive`, `rename`, `diffSummary`, `cleanupPlan`, `cleanupCommit`, `cleanupResume`, `cleanupJobs`, `prepare`                                                                                                                                                                                                                                                                             |
| `dev.action`                 | `list`, `approve`, `configure`, `run`, `cancel`, `runs`                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `dev.taskFolder`             | `plan`, `create`, `list`, `review`, `archive`, `removePreview`, `remove` (adea#401)                                                                                                                                                                                                                                                                                                                                                                                                             |
| `dev.terminal`               | `create`, `attach`, `detach`, `input`, `resize`, `signal`, `terminate`, `search`, `list`, `shellProfiles`, `pathComplete`                                                                                                                                                                                                                                                                                                                                                                       |
| `dev.session`                | `attachmentUpload`, `attachmentOpen`, `attachmentRemove`, `create`, `get`, `list`, `launchDefault`, `launchHarness`, `resumeHarness`, `cancelHarness`, `answerHarnessApproval`, `answerHarnessQuestion`, `events`, `transferInput`, `archive`, `unarchive`, `sleep`, `wake`, `attachRemote`, `delete`, `history`, `followUps`, `rename`, `restoreCheckpoint`, `steer`                                                                                                                           |
| `dev.sessionGroup`           | `list`, `put`, `delete`                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `dev.summary`                | `workspaces`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `dev.harness`                | `install`, `installStatus`, `acpConnect`, `acpConnections`, `acpClose`, `preferences`, `preferenceUpdate`, `preferenceReset`, `runStatus`, `runs`, `accountProfiles.list`, `accountProfiles.create`, `accountProfiles.delete`, `signIn`, `updateCheck`, `update`, `deviceDefault`, `deviceDefaultUpdate`, `inventory`, `inventoryRefresh`, `launchDefaults`, `launchDefaultsUpdate`                                                                                                             |
| `dev.memory`                 | `propose`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `dev.files`                  | `list`, `stat`, `read`, `write`, `create`, `rename`, `delete`, `copy`, `search`, `openExternal`, `readStream`, `writeStream`, `renameOverwritePlan`, `renameOverwriteCommit`, `deleteTreePlan`, `deleteTreeCommit`, `copyTreePlan`, `copyTreeCommit`, `find`                                                                                                                                                                                                                                    |
| `dev.git`                    | `status`, `history`, `diff`, `stage`, `unstage`, `discardPlan`, `discardCommit`, `commit`, `fetch`, `checkpoint`, `restorePlan`, `restoreCommit`, `checkpointPrune`, `hunkStagingCommit`, `hunkStagingPlan`, `pushCommit`, `pushPlan`, `watch`                                                                                                                                                                                                                                                  |
| `dev.browser`                | `laneCreate`, `laneClose`, `lanes`, `attach`, `navigate`, `targets`, `viewport`, `screenshot`, `annotate`, `inspect`, `diagnostics`, `takeover`, `release`, `input`, `capture`, `cookieImportPlan`, `cookieImportCommit`, `cookieSources`, `cookieSourceDomains`, `profileReset`, `profilePolicies`                                                                                                                                                                                             |
| `dev.computeruse`            | `capabilities`, `lanes`, `laneCreate`, `laneClose`, `consent`, `attach`, `input`, `takeover`, `release`                                                                                                                                                                                                                                                                                                                                                                                         |
| `dev.device`                 | `capabilities`, `list`, `sessions`, `start`, `attach`, `input`, `screenshot`, `stop`                                                                                                                                                                                                                                                                                                                                                                                                            |
| `dev.github`                 | `account`, `repository`, `issues`, `milestones`, `pullRequest`, `pullRequests`, `checks`, `pushPlan`, `pushCommit`, `createPullRequest`, `updatePlan`, `updateCommit`, `mergePlan`, `mergeCommit`, `repositories`, `updateBranchCommit`, `updateBranchPlan`                                                                                                                                                                                                                                     |
| `dev.github` (collaboration) | `pullRequestSummaries`, `pullRequestSummary`, `timeline`, `commits`, `files`, `checkLog`, `labels`, `assignableUsers`, `branches`, `compare`, `comment`, `threadReply`, `threadResolve`, `metadataUpdate`, `submitReview`, `rerunFailedJobs`, `autoMergePlan`, `autoMergeCommit`, `syncBranchPlan`, `syncBranchCommit`                                                                                                                                                                          |
| `dev.resources`              | `snapshot`, `processes`, `ports`, `metrics`, `usage`, `stopPlan`, `stopCommit`, `retainedData`, `restartPlan`, `restartCommit`, `foreignStopPlan`, `foreignStopCommit`, `worktreeStorage`, `preferences`, `preferencesUpdate`, `janitorCommit`, `janitorMeasure`, `janitorPlan`, `janitorScan`                                                                                                                                                                                                  |
| `dev.cleanupPolicy`          | `list`, `createDraft`, `approve`, `disable`, `evaluate`                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `dev.appearance`             | client preference only; privileged host command only for capability snapshot                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `dev.appLibrary`             | existing verified catalog/install-plan authority; no new dynamic-code command                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `dev.design`                 | `save`, `state`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `dev.gitbutler`              | `cancelInstall`, `install`, `openApp`, `setPreferences`, `status`                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `dev.gitlab`                 | `account`, `assignableUsers`, `autoMergeCommit`, `autoMergePlan`, `branches`, `checkLog`, `checks`, `comment`, `commits`, `compare`, `createPullRequest`, `files`, `labels`, `mergeCommit`, `mergePlan`, `metadataUpdate`, `pullRequest`, `pullRequestSummaries`, `pullRequestSummary`, `repositories`, `repository`, `rerunFailedJobs`, `submitReview`, `syncBranchCommit`, `syncBranchPlan`, `threadReply`, `threadResolve`, `timeline`, `updateCommit`, `updatePlan`                         |
| `dev.machine`                | `add`, `askpassAnswer`, `askpassList`, `describe`, `directCheck`, `directList`, `directPair`, `directRemove`, `directUse`, `grantList`, `grantRevoke`, `adeaSetup`, `adeaService`, `grantSet`, `octyGet`, `octySet`, `linkList`, `nearby`, `fileList`, `fileRead`, `fileWrite`, `gitDiff`, `gitStatus`, `rootAdd`, `rootRemove`, `roots`, `harnesses`, `harnessLaunch`, `terminalCreate`, `list`, `reconnect`, `remove`, `rename`, `scanHostKeys`, `sshHosts`, `trustHostKey`, `trustKnownHost` |
| `dev.peer`                   | `exec`, `list`, `placementPlan`, `placementStart`, `previewOpen`, `previewClose`, `projects`, `sessions`, `worktrees`                                                                                                                                                                                                                                                                                                                                                                           |
| `dev.prerequisites`          | `cancel`, `defer`, `install`, `status`                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `dev.sandbox`                | `status`, `restart`, `gitIndex`, `saveFile`, `guest`                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `dev.skills`                 | `installed`, `inventory`, `search`, `preview`, `plan`, `apply`, `cancel`                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `dev.sync`                   | `list`, `now`, `set`                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `dev.usage`                  | `report`, `setEnabled`, `status`                                                                                                                                                                                                                                                                                                                                                                                                                                                                |

`dev.appearance` and `dev.appLibrary` intentionally have no operation in this
contract: `dev.capability.snapshot` is their only consumer — it reports each as
granted or typed-unavailable for the scope, and the client falls back to local
preference storage or the existing verified App Library surfaces accordingly.

Capability/resource binding is deny-by-default:

| Family                             | Read operations                                                                                               | Mutation operations                                                                                                                                                                                                                        | Resource kind                                                                        |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------ |
| capability                         | authenticated channel; no feature capability (this snapshot reports grants)                                   | none                                                                                                                                                                                                                                       | no resource                                                                          |
| project                            | `dev.project.read`; `scan` additionally `dev.files.read`                                                      | `dev.project.manage`; `clone` and `createNew` additionally `dev.repo.manage`                                                                                                                                                               | `project` for `get`, `update`, `archive` and `unbind`; no resource for the rest      |
| repo                               | `dev.repo.read`                                                                                               | `dev.repo.manage`                                                                                                                                                                                                                          | `repository`                                                                         |
| connections                        | `dev.harness.read` + `dev.repo.read` (`get`)                                                                  | git hosting `dev.repo.manage`; harness account `dev.harness.manage`                                                                                                                                                                        | no resource; optimistic `expectedVersion` on the binding document                    |
| worktree                           | `dev.worktree.read`; `diffSummary` additionally `dev.git.read`; `cleanupJobs` needs `dev.resources.read` only | `dev.worktree.manage`; cleanup additionally `dev.cleanup.approve`                                                                                                                                                                          | `worktree`; none for `list`, `create`, `prepare` and `diffSummary` (ids in the body) |
| action                             | `dev.worktree.read`                                                                                           | `dev.worktree.manage`                                                                                                                                                                                                                      | `worktree`                                                                           |
| taskFolder                         | `dev.worktree.read`; `plan` additionally `dev.repo.read`; `review` additionally `dev.git.read`                | `dev.worktree.manage`; `create` additionally `dev.repo.read`; `remove` and `removePreview` additionally `dev.cleanup.approve`                                                                                                              | no resource                                                                          |
| terminal                           | `dev.terminal.attach`                                                                                         | input requires `dev.terminal.input`; lifecycle/signal requires `dev.terminal.manage`                                                                                                                                                       | `terminal`                                                                           |
| session                            | `dev.session.read`                                                                                            | harness lifecycle/input transfer requires `dev.session.manage`                                                                                                                                                                             | `runtime_session`                                                                    |
| sessionGroup                       | `dev.session.read`                                                                                            | `dev.session.manage`                                                                                                                                                                                                                       | no resource                                                                          |
| sandbox                            | `status` `dev.session.read`; `guest` `dev.files.read` + `dev.git.read`                                        | `restart` `dev.session.manage`; `gitIndex` `dev.git.write`; `saveFile` `dev.files.write`                                                                                                                                                   | no resource                                                                          |
| summary                            | `dev.summary.read` (counts only; same account + runtime node)                                                 | none                                                                                                                                                                                                                                       | no resource                                                                          |
| harness                            | `dev.harness.read`                                                                                            | installation/connection/run/account-profile control requires `dev.harness.manage`                                                                                                                                                          | `acp_connection`, or `runtime_session` for `acpConnect`/`runStatus`                  |
| skills                             | `dev.harness.read`                                                                                            | `dev.harness.manage`                                                                                                                                                                                                                       | no resource                                                                          |
| memory                             | none (entries are read through the trusted `memory_*` shell commands)                                         | `propose` requires `dev.memory.propose` and an active harness run; it writes `pending` entries only, and records the run, session, profile and harness the host resolved as the entry's origin (the body names none)                       | `runtime_session`                                                                    |
| files                              | `dev.files.read`                                                                                              | `dev.files.write`                                                                                                                                                                                                                          | `workspace_root`                                                                     |
| git                                | `dev.git.read`                                                                                                | `dev.git.write`; commit/restore/discard additionally require their current M11 approval when policy says so                                                                                                                                | `worktree`                                                                           |
| browser                            | `dev.browser.read`                                                                                            | `dev.browser.control`; cookie/profile additionally `dev.browser.cookies`                                                                                                                                                                   | `browser_lane`                                                                       |
| computeruse                        | `dev.computeruse.read`                                                                                        | `dev.computeruse.control`; input additionally requires an active consent record                                                                                                                                                            | `computeruse_lane`                                                                   |
| device                             | `dev.device.read`                                                                                             | `dev.device.control`                                                                                                                                                                                                                       | `device_session`; `device_inventory` for `start`                                     |
| github                             | `dev.github.read`                                                                                             | `dev.github.write`; merge/push additionally require plan digest and current M11 approval/policy                                                                                                                                            | `repository` or `pull_request`; none for `account` and `repositories`                |
| gitlab                             | `dev.gitlab.read`                                                                                             | `dev.gitlab.write`; plan and commit pairs as for github                                                                                                                                                                                    | `repository` or `pull_request`; none for `account` and `repositories`                |
| resources                          | `dev.resources.read`                                                                                          | stop and restart require `dev.resources.stop`; stopping a process Adea did not start requires `dev.resources.stopForeign`; settings updates require `dev.resources.configure`; the janitor plan and commit require `dev.resources.janitor` | `process`, `foreign_process` or `janitor_plan`; none for reads and settings          |
| design, gitbutler, usage           | `dev.resources.read`                                                                                          | `dev.resources.configure`                                                                                                                                                                                                                  | no resource                                                                          |
| cleanupPolicy                      | `dev.resources.read`                                                                                          | create, approve, disable and evaluate require `dev.cleanup.approve`; evaluate executes nothing                                                                                                                                             | `cleanup_policy`                                                                     |
| machine, peer, prerequisites, sync | `dev.machine.read`                                                                                            | `dev.machine.manage`; `fileWrite` requires `dev.machine.write`                                                                                                                                                                             | no resource                                                                          |

An operation not present in this matrix is rejected at registration and dispatch.
Read operations still require scope and capability. “Plan” responses contain a
short-lived digest over exact facts; “commit” requires that digest and rejects
changed state.

## Event model

Canonical session events are append-only and sequence ordered:

```ts
type RuntimeEvent = {
  schemaVersion: 1
  eventId: string
  runtimeSessionId: string
  harnessRunId?: string
  generation: number
  seq: string
  occurredAt: string
  receivedAt: string
  source: 'native' | 'acp' | 'authenticated_hook' | 'terminal_fallback' | 'host'
  sourceEventId: string
  confidence: 'authoritative' | 'bounded_projection' | 'untrusted_hint'
  classification: DataClassification
  kind: RuntimeEventKind
  payload: unknown
}
```

Required kinds:

- session/run `created`, `starting`, `ready`, `disconnected`, `resumed`,
  `completed`, `failed`, `cancelled`;
- turn `user_input`, `assistant_delta`, `assistant_message`, `result`,
  `reasoning_summary`, `method_step_summary`;
- attachment `added`, `removed` (authoritative host facts, references only);
- tool `requested`, `started`, `progress`, `completed`, `failed`;
- approval/question `requested`, `resolved`, `expired`;
- file/checkpoint/subagent/usage `observed`;
- authoritative host `queue.updated` snapshots (see #1393 below);
- terminal `command_started`, `command_finished`, `cwd_changed`,
  `transcript_reference`;
- capability `degraded`, `restored`.
- structured activity `test_run.observed`, `terminal.output`,
  `failure.observed`, `files.changed`, `plan.observed`, `task.observed`.

Precedence is native/ACP, then authenticated Adea hook for its owned event, then
terminal fallback. A lower source cannot overwrite a higher-source fact. Raw
PTY output, process names, titles, URLs, OSC, and JSON are untrusted input.
Terminal fallback MUST NOT synthesize tool calls, approvals, questions, or
successful prompt delivery.

Event constraints:

- the decoder receives source provenance out-of-band from the authenticated
  transport/adapter and rejects a JSON `source` that differs; terminal fallback
  cannot claim `authoritative` confidence and can emit only bounded assistant
  text or terminal-observation kinds;
- one monotonic `seq` per runtime session generation;
- `sourceEventId` is required on the canonical stored event. Native/ACP/hook
  adapters use the source protocol's stable ID. If the source lacks one, the
  host derives it before append from the source connection generation,
  frame/message digest, and monotonic receive ordinal; terminal chunks use
  terminal sequence. It is never derived from timestamp alone;
- dedupe by `(runtimeSessionId, generation, source, sourceEventId)`. The exact
  same canonical digest is an ignored duplicate; a different digest under that
  key is `idempotency_conflict`, is quarantined, and cannot update projections;
- unknown kinds and envelope versions are refused by the decoder;
- JSON payload maximum 256 KiB, maximum nesting 32, maximum string 64 KiB;
- authenticated hook frame maximum 8 KiB; OSC payload maximum 2 KiB;
- parser rate maximum 1,000 frames/second/session before degradation (this rate
  and the hook and OSC maximums are constants in `terminal/limits.ts` that nothing enforces yet);
- event page maximum 500; default 100;
- event retention at most 1,000 events per session and 5,000 per scope, oldest
  dropped first, with no age limit; older terminal bodies are references to separately bounded terminal storage;
- gaps return `resync_required` with checkpoint anchor; clients never advance
  past an unexplained gap.

### Harness-advertised commands (2026-11-10)

`commands.available` records the commands a harness itself said it accepts as
`/<name>`: ACP `available_commands_update`, and Claude Code's `slash_commands` in
its stream `init` message (names only; it reports no description or input hint).
The canonical decoder admits it only from `acp` or `native` sources, with
`authoritative` confidence and `workspace_metadata` classification.

```ts
type RuntimeCommandsAvailablePayload = {
  schemaVersion: 1
  commands: {
    name: string // 1-64 of [A-Za-z0-9._:-], starting with a letter or digit
    description?: string // 1-256 characters, no control characters
    takesInput?: true // the harness said the command takes input
  }[] // at most 64, distinct names
}
```

- Each report is the whole set for the generation; the newest replaces earlier
  ones and an empty set means none are offered.
- The ACP producer drops a leading `/`, keeps only names that fit, leaves out a
  description that does not fit (never truncated), keeps at most the first 64,
  and records a report only when the set changed.
- Agent view offers the newest set of the generation on screen as one-click
  Suggestions above the composer. A chip sends exactly `/<name>` through the
  ordinary send path; a command that takes input is not offered, because one
  click could never complete it. The chips are disabled, with the reason in
  words, while sending is unavailable, disconnected or archived.
- A command is a name only. Nothing in Adea runs, expands or vouches for it; the
  harness decides what `/<name>` does.

### Harness plans (2026-11-10)

The ACP producer maps the harness's own `plan` session update to `plan.observed`
(the existing `RuntimePlanPayload`), appended with producer ownership of that kind
(`ownedActivityKinds: ['plan.observed']`), `source: 'acp'`, `authoritative`, and
`workspace_private` classification, because entries describe the person's work.

- ACP requires every `plan` update to carry the whole plan, so the payload is
  `complete: true` and uses one `planId` per run (`acp-plan-<harnessRunId>`); the
  newest snapshot replaces the earlier one in Agent view. An empty plan is recorded.
- Each entry becomes an item `{ id: 'entry-<n>', title, status }` with the entry's
  text and its ACP status (`pending`, `in_progress`, `completed`). ACP priority is
  not carried.
- The plan's own status is `unknown` and no `summary` is sent: the harness reports
  neither, and the producer never counts or derives one.
- An entry with no text, text over 512 characters, or a status ACP does not define
  refuses the whole update. Part of a plan is never recorded as the whole of it.
- A repeated identical plan is not recorded again.
- Claude Code's stream sends no plan update. Its to-do tool is a tool call, and a
  tool call is never turned into a plan.

### Harness diffs and subagent nesting (2026-11-10)

- A tool call's ACP `diff` content (`{ type: 'diff', path, oldText?, newText }`)
  becomes one `files.changed` set per call (`changeSetId: 'acp-diff-<toolCallId>'`),
  appended with ownership of that kind, `acp`, `authoritative`, `workspace_private`.
  Each absolute path is made relative to the session's worktree root, which the host
  supplies from `resolveWorktreeRoot`. A diff with no old text is `added`, otherwise
  `modified`. Line counts are never computed. Each file also carries
  `addedLineDigests` (#405, "Change attribution") when the call's diffs introduced
  attributable lines.
- A path outside the worktree, a relative path, or one the contract refuses (such as
  under `.git`) is left out, and the set is then `complete: false`. Without a
  worktree root, diffs record nothing. An identical set is recorded once.
- Claude Code marks a subagent's messages with `parent_tool_use_id`. Its tool calls
  carry that id as `parentToolCallId`, so they are recorded and drawn inside the call
  that started the subagent. Its streamed text is not the assistant's reply to the
  person, so it is not mapped; the subagent's answer arrives as that call's result.
  No `subagent.observed` is produced, because no harness reports one and a tool's
  name is never read as its kind.
- Usage: the host passes the launch's own model to the ACP producer when the launch
  named it provider-qualified (`<provider>/<model>`, split at the first `/`, as Pi and
  OpenCode name models, e.g. `opencode-go/mimo-v2.6-flash`). The harness's
  `usage_update` then records `usage.observed` for that model. A bare model name names
  no provider, so no usage is recorded for it.

### Context and token usage observations (#1391)

`usage.observed` has a strict, versioned `RuntimeUsageObservedPayload`. The
canonical event decoder and the host event log validate it before projection,
persistence, or subscriber delivery. `RuntimeEvent<'usage.observed'>` gives
producers the typed payload; other kinds retain their existing opaque payloads.
The codec and payload type are exported by both `@adea-ai/types/dev-runtime-wire`
and the complete `@adea-ai/types/dev-runtime` entry.

```ts
type RuntimeUsageObservedPayload = {
  schemaVersion: 1
  model: { providerId: string; modelId: string }
  generation: number
  context: { used: number | null; total: number | null }
  breakdown?: {
    input?: number
    output?: number
    cacheRead?: number
    cacheWrite?: number
    reasoning?: number
  }
  cost?: { amount: string; currency: string }
}
```

- A payload is a reported snapshot for exactly one provider/model and runtime
  session generation. Both model identifiers are required, 1–256 characters,
  without controls or surrounding whitespace. They must contain well-formed
  Unicode: lone surrogate code units are refused before snapshot/admission;
  valid astral pairs survive UTF-8/CBOR round trips unchanged. If model identity is unknown,
  the producer MUST NOT emit a usage observation. `generation` is a nonnegative
  safe integer and MUST equal the enclosing event's generation. Session and
  optional harness-run identity come from the event envelope.
- `context.used` is the source-reported **current context occupancy**;
  `context.total` is that model's source-reported effective context window for
  this session. Each is independently `null` when unknown. Both keys are
  required; unknown MUST NOT become zero or a guessed model default. Counts
  are safe integers: used is nonnegative, total is positive, and used MUST NOT
  exceed a known total. Reject invalid/overflow values rather than clamp them.
- `breakdown` contains only known, source-reported cumulative token counts for
  this model in this generation. Every count is a nonnegative safe integer;
  omit unknown counters and omit the entire block when none is known.
  `input` includes cache-read/cache-write tokens; those two counters are
  disjoint subsets whose sum cannot exceed known input. `reasoning` is a
  subset of output and cannot exceed known output. A source with different
  semantics MUST omit counters it cannot faithfully map. Input/output totals
  can exceed current context occupancy across multiple requests. They MUST NOT
  be added to derive context usage or a missing total, and cache/reasoning
  MUST NOT be counted again. Partial breakdowns do not fill missing counters.
- `cost`, when present, is the source-reported cumulative cost for this model
  in this generation. `amount` is an exact nonnegative decimal string of at
  most 64 characters (integer part `0` or no leading zeros, optional decimal
  point followed by digits; no sign, exponent or whitespace). `currency` is
  exactly three uppercase ASCII letters supplied by the source. Preserve both
  verbatim; do not convert to floating point, calculate a rate-card estimate,
  infer currency, or convert between currencies. Omit the block if unknown.
- Usage requires `authoritative` confidence from an authenticated source.
  Terminal fallback cannot emit it. Validation establishes shape and bounds;
  the authenticated adapter remains responsible for proving the figures and
  their semantics. Do not relabel estimates as observations.
- Usage envelopes and nested payload records contain enumerable own data
  properties only; accessors, hidden serialization hooks and symbols are
  refused. The usage codec returns a detached, deeply frozen payload, and the
  event decoder returns a frozen detached usage envelope. The host persists
  and delivers that same admitted snapshot, so subsequent caller mutation
  cannot change figures or serialize required keys away. Ordinary JSON values
  retain their exact meaning. Other event kinds keep their existing behavior.
- All payload/model/context/breakdown/cost keys are exact; unknown keys,
  versions, malformed values and generation mismatches fail closed. This is
  a strict producer-contract change: legacy opaque usage payloads are rejected,
  rather than translated into fabricated figures. Other event kinds retain
  their existing envelope and payload rules.
- Existing schema-version-1 event files are not assumed to satisfy the new
  usage schema. Before a read, latest-sequence calculation, or append into a
  generation, validate every retained usage observation in that selected
  session/generation, even observations before the requested cursor or outside
  the requested page. An incompatible observation logically quarantines that
  **whole generation** with typed `recovery_required` (not retryable); no row
  is dropped, rewritten, resequenced, or replaced with invented usage. Scope-wide
  event introspection also refuses incompatible retained usage. Healthy
  sessions and explicitly selected healthy generations remain usable.
- A stream whose retained generation requires recovery closes `incompatible`
  with the fixed reason `runtime event history requires recovery` before any
  replay data, checkpoint/resync frame, completion heartbeat or live
  subscription. A cursor beyond the incompatible row cannot skip this check.
  This is a recovery state, not a sequence gap or evidence of complete replay.
- There is no automatic legacy backfill or migration. Reads preserve the
  original durable bytes for operator review/export. Recovery requires
  source-backed compatible records that preserve canonical IDs and sequences,
  or an explicitly authorized resume/new generation; a new generation does
  not make the quarantined history readable. Resume preflights the old
  generation before mutating the run; when quarantined, it records the
  superseded run's disconnection in the new generation and completes in that
  command. Repeating the old generation-bound request is stale and cannot
  create another run. Ordinary status changes refuse before mutating a
  quarantined generation. Command refusals project the typed error onto the
  strict wire fields, including the message, on both dispatch lanes.
  Do not delete a single row or
  resequence the log to bypass recovery. Normal bounded retention still
  applies; this contract adds no unbounded quarantine store or hidden copy.
- Consumers key observations by session, generation and provider/model, use
  existing event ordering/deduplication, and treat each snapshot as a
  replacement, never an increment. A newer `null` clears an earlier known
  figure; do not carry values across models or generations. Draw a context
  proportion only when both figures are known. No usage producer, provider
  lookup, model window catalog, pricing table, or Context UI is fabricated by
  this contract; sources that do not report these facts remain unavailable.

### Conversation checkpoint evidence and restore (#1390)

Conversation checkpoints are distinct from Herdr Core scrollback and Git
file snapshots. Restoring one MUST NOT truncate, rewrite, or delete the
canonical conversation event log. `packages/types/src/dev-runtime-checkpoints.ts`
owns their strict versioned DTOs. A `checkpoint.observed` payload with
`schemaVersion: 1` contains a nonblank `checkpointId`, a nonblank `name`
(1–512 characters), source `createdAt` (UTC timestamp),
`harnessInstallationId`, and an exact restore-capability fact:
`{ supported: true }` or
`{ supported: false, reason: 'harness_restore_unavailable' }`. IDs are bounded
to 256 characters. The enclosing event binds the canonical session, harness
run, generation and authenticated source; confidence is `authoritative` and
classification is `workspace_private`. Legacy unversioned markers remain
opaque; an unversioned restore-capability claim is refused.

The trusted host producer is `HarnessRuntimeRegistration.checkpoints.observe`.
It rechecks canonical scope/session/generation and the current installation/run,
validates the supplied name and timestamp, and derives restore capability from
the host's matching native/ACP adapter. A marker or a renderer callback is never
restore authority. The metadata observation seam is not a renderer write API.

`dev.session.restoreCheckpoint` is an authenticated M10 command requiring the
existing `dev.session.manage` capability and a `runtime_session` resource.
Its strict body is `{ runtimeSessionId, expectedGeneration, checkpointEventId }`;
an envelope `idempotencyKey` is mandatory. It adds no new credential or grant.
The host rechecks the account/workspace/node scope, exact session/resource,
body/envelope generation, live unarchived session, active run/installation,
command expiry, and the exact retained checkpoint event before recording an
attempt. A checkpoint from another session/installation is `identity_mismatch`;
an unretained checkpoint is `resync_required`; a new stale request is
`stale_generation`. Checkpoints from an older generation of the same session
may be targeted, but the command fences the current generation and installation.
No external session or harness is adopted or launched as a restore fallback.

The durable journal uses the existing scoped, owner-only, WAL/full-sync SQLite
host-store boundary under `dev-runtime/harness/checkpoint-restores/`. Its
scope-derived file identity prevents workspace crossover. Each request gets a
host `restoreId`; only hashes of its idempotency key and body fingerprint are
stored. Request, outcome, session-commit, and publication acknowledgements are
new immutable records, never updates to prior audit entries. A session-commit acknowledgement binds the original
confirmed outcome; a failed restore cannot carry one.
A damaged journal (`corrupt_state`) refuses every restore. Without a restore adapter nothing was
ever dispatched, so the Dev Runtime still starts and session input stays open; with one, an
unfinished restore cannot be ruled out and the host stays closed.
The journal keeps 1,000 attempts per scope. A new one then drops the oldest whose
outcome is published and which is finished: refused before dispatch, or resolved
with its session committed. Neither can take effect twice, because the first
never reached the harness and the second moved its session's generation. An
attempt without a known outcome is never dropped, and `limit_exceeded` is
returned when only such attempts are left. The session store keeps the newest
1,000 commit witnesses. Existing conversation events remain intact.

The host durably records the request before dispatch and publishes
`checkpoint.restore_requested` with `schemaVersion: 1`, `restoreId`,
`checkpointId`, `checkpointEventId`, `requestedGeneration`, and `requestedAt`.
Exactly one canonical outcome shares those identity fields (with `completedAt`
instead of `requestedAt`):

- `checkpoint.restore_resolved`: `status: 'resolved'`, exactly the next
  `restoredGeneration`, a nonblank `providerRestoreId`, and the adapter's UTC
  `restoredAt` observation;
- `checkpoint.restore_failed`: `status: 'failed'` and a typed Dev Runtime
  error `code`, without success fields.

These three command/audit events are host-owned and retain the request
generation in their envelope. The wire decoder checks that it matches
`requestedGeneration`. A provider cannot self-publish canonical restore success.
The new generation is carried explicitly in the successful result. Failed
commands return a typed error while their canonical failed event remains
available; successful commands return the strict `CheckpointRestoreOutcome` DTO.
Neither an acknowledged delivery nor an untyped provider return is success.

The optional `CheckpointRestoreAdapter` is an installation-bound native/ACP
driver seam, absent in production at this revision. It must recheck the supplied
`assertCurrent` fence immediately before its own generation-bound side effect,
honor cancellation, and return an observed receipt naming the same checkpoint,
session and run, the host `restoreId` and expected generation, plus its stable
restore proof ID and observation time. The host
checks the fence before dispatch, requires the adapter to check it too, and
rechecks scope/generation/version/run/installation/archive after the receipt.
Expiry gates initial dispatch; an already-running adapter's valid late receipt
may resolve durable ambiguity under that same original binding after the
command deadline, without redispatch. It strictly validates the complete success DTO before changing any
canonical state. The validated confirmation is durably journaled before the
existing session generation and version increment by one, fencing prior input
grants without inventing another run or modifying old transcript rows. A failed
confirmation write cannot advance the session. Because the journal and session
store are separate durability boundaries, an interrupted session write leaves
the confirmed decision pending for recovery, never a contradictory failed
outcome. Recovery applies that decision once only while the original session
generation, version, run, installation, and unarchived ownership still match;
it never overwrites a changed owner or dispatches the adapter again. An already
advanced session is not incremented twice. Success is returned/published only
after the generation commit, and an unapplied confirmation blocks another
restore for that session. The session authority publishes its in-memory cache
only after the durable upsert succeeds, so a rejected SQLite write cannot be
mistaken for a committed generation. The session transaction atomically retains
a private, restore-specific commit witness binding the restore ID, session ID,
resulting generation, and version. These bounded witnesses survive ownership
transfers and are not conversation DTO fields. Recovery copies that witness to
the journal's session-commit phase; it requires the witness before returning or
publishing success. If the journal marker write fails, recovery reads the atomic
witness and repairs the outbox without another session mutation, even after a
later takeover. Without that witness, matching generation/version/run values
cannot prove this restore committed: even an exact next-generation input
transfer remains a takeover. The host restore seam requires this witness
facility as well as a verified adapter. Neither capability is fabricated from
a renderer callback.

There is currently no verified Pi or ACP conversation restore API wired
to this seam. Production therefore emits unsupported checkpoint evidence and
refuses an admitted restore with `capability_unavailable`, preserving session
state and one canonical failed outcome. Real restoration remains blocked on a
separately verified upstream harness adapter; synthetic driver receipts in tests
are contract evidence, not packaged or real-harness acceptance. No PTY escape
sequence, Git restore, terminal scrollback rewind, or fictional success is used.

Concurrent retries with the same key/body share one in-flight dispatch; a changed
body is `idempotency_conflict`, and another restore for that session must wait.
Completed replay returns the original outcome without dispatching again, even
after restart or checkpoint-event eviction, while still checking scope/session
and the expected current generation (the resulting generation for successful
replay). A later takeover makes that replay stale. Fresh retries use a fresh M10
frame/nonce/expiry while retaining the logical idempotency key.

A pending journal record found after restart becomes `delivery_ambiguous`, never
an automatic harness retry. A bounded 30-second deadline also aborts and records
ambiguity when no receipt is proven. Late completions cannot replace an existing
failed outcome or advance session state. The journal doubles as a durable outbox:
missing canonical request/outcome publications are replayed by stable source IDs,
and append-only publication acknowledgements prevent repeated emission after
event-log retention. A crash between harness completion and durable confirmation
remains ambiguous rather than claiming restored state.

`packages/types/tests/dev-runtime-checkpoints.test.ts` pins strict evidence,
reply and event schemas. `apps/desktop/tests/dev-runtime-checkpoints.test.ts`
pins authenticated admission, capability absence, foreign/stale refusals,
single-dispatch replay, takeover fencing, malformed/unfenced receipts, deadline
and restart interruption, durable confirmation/session-write fault recovery,
durable outbox recovery, and audit-prefix preservation.

### Structured activity producer contracts (#1394)

`packages/types/src/dev-runtime-activity/` owns the six version-1 payload
schemas. The focused `@adea-ai/types/dev-runtime-activity` entry exports their
types, bounds, status vocabularies and shape decoder; the full runtime entry
re-exports the same implementations. These Adea-specific schemas are not
supplied by the mapped donor lifecycle/write-gate units; no donor code is
copied. The wire entry's `decodeRuntimeActivityEvent` validates the envelope,
schema and producer ownership before returning typed activity facts.

| Kind                | Required observed data                                                 | Optional observed data                                                                                   |
| ------------------- | ---------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `test_run.observed` | `testRunId`, explicit status                                           | Summary counts/duration, suites, test cases, failures, collection completeness                           |
| `terminal.output`   | Terminal/command IDs, canonical uint64 sequence, phase, status, stream | Exact text, command label, worktree-relative cwd, exit code, observed duration                           |
| `failure.observed`  | Failure ID and message                                                 | Error name, test reference, raw stack and structured frames                                              |
| `files.changed`     | Change-set ID and files with explicit change kinds                     | Rename/copy origin, line-count claims, summary counts, collection completeness, attribution line digests |
| `plan.observed`     | Plan ID, explicit status and ordered items with IDs/titles/statuses    | Plan title, item descriptions, summary counts, collection completeness                                   |
| `task.observed`     | Task ID, title and explicit status                                     | Parent/plan references, description, todos with IDs/titles/statuses, inert HTTPS URL                     |

Every payload requires `schemaVersion: 1` and rejects unknown keys, versions,
non-JSON values, duplicate record identities and malformed records. IDs are
opaque 1–256 character tokens beginning with an ASCII alphanumeric and then
ASCII alphanumerics, `.`, `_`, `:` or `-`. They grant no authority over a cloud
task, command, file or source. An absent field remains absent; no decoder
inserts a count, duration, completion, location, test result or success.
Every new structured string and map key, including envelope identifiers, MUST
be well-formed Unicode. Lone UTF-16 surrogates are refused before comparison or
admission; the CBOR encoder also refuses them instead of substituting U+FFFD.
Valid surrogate pairs and an explicitly supplied U+FFFD remain unchanged.

Test statuses are `unknown`, `pending`, `running`, `passed`, `failed`,
`skipped`, `cancelled`. Work statuses are `unknown`, `pending`, `in_progress`,
`completed`, `failed`, `cancelled`. Parent/summary statuses and counts are
independent producer claims; they MUST NOT be calculated or reconciled from
the retained child rows. Missing/partial collections do not establish a total.
Counts and observed durations are nonnegative safe integers. Test/suite and
failure references may point outside the retained partial list and do not
establish that an unlisted row exists or was successful.

Payload JSON has a 64 KiB encoded UTF-8 maximum, depth 12, 4,096 value nodes,
256 array/object entries per container and 16,384 UTF-16 code units per string.
The encoder budget includes key escaping and JSON punctuation and is checked
incrementally before encoding. Narrower bounds are 64 suites, 256 tests,
64 failures, 64 stack frames, 256 changed files, and 128 plan items or todos.
Titles/test names are at most 512 code units, descriptions 4,096, error messages
8,192, source URLs 2,048, and portable relative paths 1,024. The entire
canonical-CBOR `RuntimeEvent`, including IDs, timestamps, provenance and every
payload field, MUST also fit the existing 65,536-byte runtime-events data-frame
grant before admission. Independent field or JSON budgets do not waive this
aggregate check. An authenticated-hook event additionally fits an 8 KiB JSON
envelope; its adapter still owns the raw hook-frame bound.

Paths are canonical portable worktree-relative data: no absolute/drive/UNC or
home paths, traversal/dot/empty segments, backslashes, controls/bidi controls,
encoded traversal/separators, Git-internal paths, reserved device names or
ambiguous trailing dot/space. The terminal cwd alone permits `.` as an explicit
worktree root. Stack locations are either a relative path or an inert public
HTTPS source URL, never both; a column needs a line and line/column need a
location. URLs reject credentials, IP/loopback/local addresses, unsafe schemes,
whitespace/backslashes, malformed escapes and raw/encoded controls. No path or
URL authorizes navigation, retrieval, execution or filesystem access; a future
resolver must separately prove scope, classification and network/filesystem
admission, including DNS and redirects.
The bidi ban includes U+061C, U+200E, U+200F, U+202A–U+202E and U+2066–U+2069
in paths and both raw and percent-decoded URL text.

Terminal phases are `started`, `output`, `finished`. Started/output status is
`unknown` or `running`; finished status is `unknown`, `succeeded`, `failed` or
`cancelled`. Output requires exact text, including inert markup/ANSI; there is
no semantic parsing. An exit code may appear only on a finished observation,
and even zero never implies success. Chunk identity binds session, generation,
optional harness run, producer source, terminal, command, stream and sequence.
Identical retained chunks are ignored; conflicting content or classification
is refused. Missing/evicted chunks or a terminal phase do not synthesize other
output or success.

New host-log activity appends receive a separate trusted adapter provenance
argument and explicitly supplied source, confidence and classification; host
lifecycle defaults do not fill those facts. Known activity requires authoritative native/ACP/owned-hook
provenance and an exact `ownedActivityKinds` allowlist from that adapter;
capabilities, process exit, payload fields and host lifecycle receipts cannot
provide ownership. Validation and aggregate size checks precede persistence,
retention, sequence consumption and subscription delivery. Published snapshots
are detached and deeply frozen. A repeated source event with changed run,
classification, explicit observation time, kind or canonical payload is an
`idempotency_conflict`; key order and host-assigned IDs/times do not create new
facts.

Replay candidates still validate all schema, Unicode, provenance, ownership
and identity/content constraints before duplicate comparison. An identical
source event or terminal chunk returns only a duplicate result and creates no
new envelope. It MUST NOT be rejected because a provisional new host sequence
or receipt would be larger (for example, sequence 9 becoming 10). Changed
valid claims conflict; malformed claims and missing ownership are refused.
Every new record then passes the full 65,536-byte CBOR and, when applicable,
8 KiB hook envelope checks before receiving a publishable event value.

Generic replay continues returning an opaque `RuntimeEvent`: legacy payloads
without a version remain bounded and readable, and well-formed versioned rows
can remain plain Trace lines without an ownership allowlist. Versioned claims
are shape/provenance/size checked, but only the explicit activity decoder and
host admission establish owned typed facts. Legacy data is never upgraded and
new legacy appends are refused. No production adapter currently emits these
six kinds; no runner, terminal parser, UI renderer, queue or reasoning producer
is added. The integration handoff lists the shared aggregation conflicts in
the #1394 evidence note.

### Structured questions and correlated outcomes (#1395)

`packages/types/src/dev-runtime-interactions.ts` defines the versioned producer
contract for the six approval/question kinds. A payload with `schemaVersion: 1`
MUST pass its kind-specific decoder; unknown keys and versions are refused.
The complete decoder also bounds the entire canonical CBOR event to 65,536
bytes, including UTF-8 expansion and envelope fields. Replay candidates retain
separate pre-dedup validation and exact-fit retry semantics; the lean browser
decoder does not import interaction validators.
Legacy text or unversioned objects remain opaque: they establish neither a
structured question, response eligibility, nor an approved/denied outcome.
An unversioned payload carrying `eligibility` is refused rather than elevated to
a host permission fact. This contract does not change Chat presentation or
introduce an approval/question response operation.

A versioned request carries a nonblank `requestId` from the owning protocol and
the host's validated `eligibility`. An approval request also carries `prompt`.
A question request carries 1–32 questions with unique nonblank `id`, `prompt`,
explicit `required`, and one of:

- `kind: 'text'` for a free-text answer;
- `kind: 'choice'`, explicit `multiple`, and 1–32 options with unique nonblank
  `id`, `label`, and optional `description`.

IDs are bounded to 256 characters, prompts to 4,096, option labels to 512, and
option descriptions to 2,048. Questions may mix required choices and optional
free text within one request. Option IDs are scoped to their question; question
IDs are scoped to their request. No display label serves as identity.

Every versioned outcome MUST carry both the protocol `requestId` and the
canonical `requestEventId` of the exact requested event. Decisions are explicit:
`approval.resolved` uses `approved | denied`, `question.resolved` uses
`answered`, and either `expired` kind uses `expired` (never approved or denied).
`actorId` and UTC `decidedAt` are optional facts from the authenticated owning
adapter; the host MUST NOT fill them from the viewer, receipt clock, or event
ordering when the source does not know them. Actor IDs have the same 256-character
bound. They are observations, not grants of response authority.

A question resolution carries at most 32 uniquely keyed answers. Each names
`questionId` and exactly one of `text` (1–65,536 characters), `optionIds`
(1–32 unique IDs), or `skipped: true`. Admission checks these answers against
the retained request: required questions must be answered, skipped answers are
allowed only for optional questions, unknown questions/options are refused,
text/choice forms must match, and a single-choice question accepts exactly one
option. Omitted optional questions are unanswered. Expiry carries no answers.
The enclosing event's 256 KiB encoded payload budget also applies.

For example, the payloads for one optional-note question and its known answer
are:

```ts
// question.requested (canonical eventId: 'event-1')
{
  schemaVersion: 1,
  requestId: 'provider-request-1',
  questions: [{ id: 'notes', prompt: 'Any notes?', required: false, kind: 'text' }],
  eligibility: { eligible: false, reason: 'response_unavailable' },
}
// question.resolved; actor/time remain absent when unknown
{
  schemaVersion: 1,
  requestId: 'provider-request-1',
  requestEventId: 'event-1',
  decision: 'answered',
  answers: [{ questionId: 'notes', text: 'Keep the existing defaults.' }],
}
```

The host admits versioned interactions only from the trusted adapter append
path, with authoritative provenance, `workspace_private` classification, and
a `harnessRunId`. Immediately before persistence/publication it resolves the
existing canonical session and rechecks account/workspace/runtime-node scope,
session identity, current generation, current harness run, and archive state.
New requests require a ready or active session; an already admitted request may
still receive its observed outcome when that same generation/run completes.
It requires a retained request in that same binding and from the same adapter
source; a lower event tier cannot close another source's request. Missing
retained requests return `resync_required`. Kind/ID/source mismatches are
`identity_mismatch`; a reused request ID is `idempotency_conflict`. A second
distinct outcome is `already_completed`. Exact source-event replay stays
idempotent, including across restart. Refusals persist and publish nothing.
Interaction decoding returns a detached, recursively frozen snapshot of bounded
enumerable data. Accessors, symbol/non-enumerable properties, serialization
hooks, sparse arrays and cycles are refused; accessor/serialization hooks are
never invoked. The
existing 256 KiB encoded payload and 64 KiB string bounds still apply. Admission
uses this inert event/payload snapshot consistently for correlation, dedupe,
persistence, subscribers and return values; replay reads detach/freeze versioned
interaction payloads too. Opaque legacy interaction JSON is also snapshotted
under its existing generic bounds, so a hidden hook cannot turn it into an
unadmitted versioned record during storage. It remains opaque and grants no
response eligibility. Caller aliases and session-resolver callbacks cannot
rewrite previously validated questions, choices or outcomes.

Eligibility is deliberately fail-closed: outside the closed list of response
commands (the Pi lead's relay answers, `dev.harness.approval-answer` for a
local harness's permission request, see "Harness permission requests", and
`dev.harness.question-answer` for its own question, see the same section), the
only admitted fact is `{ eligible: false, reason: 'response_unavailable' }`. `eligible: true`, caller
authority fields, missing reasons, or a claimed callback cannot create
permission. Positive eligibility and dispatch require the separately owned
M11 authorization contract described above: authenticated scope and capability,
canonical session/generation/run/request binding, current input owner, expiry,
and single-use/idempotency enforcement revalidated at the side effect. An
observed resolution from an owning native/ACP/hook adapter does not imply that
Chat was authorized to submit that response. No PTY response or parallel
approval authority is introduced by this producer contract.

#### Harness permission requests

A structured harness on the ACP lane asks the client before it runs a tool
(`session/request_permission`). The host is the authority over that request:

- The stdio driver holds the JSON-RPC request open while the host observes the
  connection and the harness offers a one-time allow; otherwise it answers at
  once with the one-time reject (cancelled when none is offered). It hands the
  held request on as a `permission_request` update.
- The host (`acp-approvals.ts`) records one `approval.requested` event (source
  `host`, `workspace_private`) whose prompt says the tool call in plain words
  (`Run npm test`, `Edit src/app.ts`), whose eligibility names
  `dev.harness.approval-answer`, and whose `effectDigest` is the SHA-256 of the
  canonical session, generation, run, request id and the harness's own tool
  call. `dev.harness.runs` projects the held requests on their run as
  `pendingApprovals` (never stored), and the run waits in `awaiting_approval`.
- `dev.session.answerHarnessApproval` (`dev.session.manage`, runtime_session
  resource) takes the session, generation, run, `approvalRequestId`,
  `effectDigest` and `decision: 'approved' | 'denied'`. It is refused unless the
  request is still held, in that session at that generation, its run is the
  session's active run and has not ended, and the digest matches. The host then
  tells the driver the decision; the driver, never a renderer, picks the
  harness's `allow_once` or `reject_once` option (cancelled when no one-time
  reject is offered; a lasting `allow_always` or `reject_always` is never
  chosen). `approval.resolved` records the decision, `actorId` (the signed-in
  account) and `decidedAt`. A second answer is `already_completed`.
- Fail closed: a held request is refused to the harness and recorded
  `approval.expired` when its run ends or is stopped, its session moves to
  another generation or is archived, the connection closes (the driver answers
  cancelled), the harness takes it back (Claude's `control_cancel_request`), or
  nobody answers within `HARNESS_APPROVAL_TIMEOUT_MS` (ten minutes). Held requests live in memory only, so the next start records one an
  earlier app process still held as expired when it ends that run. A request the
  event log cannot admit is refused at once.
- A question a harness asks the person (Claude Code's `AskUserQuestion`, adea#504)
  is held by the same authority on the same terms. It is recorded as
  `question.requested` with `eligibility.command` `dev.harness.question-answer`,
  and the run projects it as `pendingQuestion` while it waits.
  `dev.session.answerHarnessQuestion` takes the session, generation, run,
  `questionRequestId` and `answers`, which the host checks against the questions
  it recorded before the driver hands them on. An answer never settles a
  permission request, and only a person can give one: Octy is refused, as for
  approvals. A question nobody answered is recorded `question.expired` and the
  harness is told so. A harness without a structured question is answered in
  its terminal.
- OpenCode in its terminal asks for a permission or an answer through its own
  local server too (`native-session.ts`). The host holds such a request on the
  same terms, so the person answers it in the terminal or from any device, and
  the first answer stands. It has no time limit, and one that expires is left
  to the terminal: the host never answers for the person. Questions this
  contract cannot show whole stay in the terminal only.

`packages/types/tests/dev-runtime-interactions.test.ts` pins the schema and
wire boundary; `apps/desktop/tests/dev-runtime-interactions.test.ts` pins host
admission, correlation, answer validation, restart/replay, and retention refusal.

### Assistant message identity (#1386)

The known `turn.assistant_delta`, `turn.assistant_message`, and `turn.result`
kinds require a nonempty `harnessRunId` and a validated payload `messageId`.
The opaque ID is 1–256 UTF-16 code units without whitespace, control characters,
or unpaired surrogates, so UTF-8/CBOR round trips preserve it exactly.
A native/ACP/authenticated-hook adapter allocates a stable source message ID
before the first event (or persists a host-allocated mapping when the source
has no message ID), retains it across retries/reconnects, and uses it for that
message's deltas, final, and result. Never derive it from text, timestamps,
receive order, or the current run alone: a run may contain multiple messages.
A new message gets a new ID. Terminal fallback can bind its own bounded text
observations but cannot assert another source's identity or emit a result.

```ts
type RuntimeAssistantDeltaPayload = {
  messageId: string
  deltaIndex: number // safe integer >= 0, contiguous per scoped message
  text: string
}
type RuntimeAssistantMessagePayload = {
  messageId: string
  text: string // complete replacement, not another delta
  supersedes: 'deltas'
}
type RuntimeAssistantResultPayload = {
  messageId: string
  summary?: string
  isError?: true
  failure?: RuntimeProviderFailure // only with isError (#420)
}
type RuntimeProviderFailure = {
  class: 'rate_limited' | 'usage_limit' | 'auth_required' | 'outcome_unknown' | 'provider_error'
  code: DevErrorCode // rate_limited, limit_exceeded, auth_required, delivery_ambiguous, unavailable
  providerCode?: string // the harness's own code, at most 128 characters
  retryable: boolean
  resetAt?: string // ISO 8601, limit classes only
  scope?: 'model' | 'account' // limit classes only
}
```

A failed result says why the turn failed (#420). The desktop harness drivers
classify only what the harness itself reported: `rate_limited` is a refusal for
now with no subscription window behind it (an HTTP 429 or a gateway cooldown);
`usage_limit` is a subscription window the harness reported as exhausted, with
`resetAt` only when every exhausted window named its reset and `scope: 'model'`
when only one model is parked; `auth_required` means signing in again is the
fix; `outcome_unknown` means the harness went away while the prompt was in
flight, so resending could run it twice; `provider_error` is anything else. The
producer drops a `failure` that does not validate, or that rides on a result
without `isError`, and keeps the turn's other fields. Provider text in
`summary` is redacted (credentials in URLs, bearer tokens, key, token and secret
values) before it is bounded. A run stopped by a limit may continue once after
the reset: a pure guard decides arm, wait, resume or none from the run, its
profile's sign-in, the armed and resumed keys and the time, never on a reset
that is not later than the failure, more than a day after the reset, after a
cancel, with a request pending or while the profile cannot sign in. The host
acts on it only when the person opted in (see Provider accounts, "Resume after
a limit").

Delta and final `text` and result `summary` must be well-formed UTF-16: an
unpaired surrogate would be rewritten by UTF-8/CBOR replay, so adapters split
deltas at code-point boundaries. The whole stored assistant event, in canonical CBOR including the envelope
and any extra or `references` fields on any of the three kinds, is at most
64 KiB (65,536 bytes), the `runtime-events-v1` frame limit, so an appended
message can always be streamed and replayed. JSON size is no proxy: CBOR
expands numbers (a `0.1` is nine bytes) and the envelope adds its own. The host
measures the exact event to be stored, with its allocated sequence, before
persistence or publication; an oversize event fails with an explicit error, is
never truncated, and consumes no sequence. An exact retry of a stored event
stays a no-op even after the cursor gains a digit. A complete answer beyond the
bound cannot be finalized under this contract; a chunked-final contract is
separate work. Other payload fields remain bounded JSON; these reserved fields
are validated by `decodeRuntimeEvent` and by the canonical log before
persistence or live publication. Missing or malformed identity fails closed. Retained assistant
payloads must also pass kind-specific validation before their message identity
can establish ordering, confidence or settlement fences for new appends. A
malformed retained payload remains opaque historical data and cannot block a
valid new event merely because it contains the same `messageId`. Legacy opaque
assistant records cannot establish supersession and must not be silently
assigned an identity. At this increment there is no production structured
assistant-event subscription/emitter; future adapters must provide this
contract. Host lifecycle facts remain insufficient to fabricate an answer.

The message key is the tuple `(runtimeSessionId, generation, harnessRunId,
source, payload.messageId)` within the authenticated account/workspace/node
scope. Equal IDs in another run, generation, session, or source are different
messages. Neither a lower-confidence source nor a payload field can overwrite
another source's text. Within one message key, new events may retain or raise
confidence but cannot lower it; a weaker observation cannot append to, supersede,
or close stronger text (`invalid_state`). Only `turn.assistant_message` with `supersedes: 'deltas'`
replaces the deltas for that exact key. Its complete `text` remains usable when
all deltas have fallen out of retention. A `turn.result` references the same
key and closes it, but never replaces text, implies success, or proves that a
final assistant message exists. Results without a final are valid (for example,
a failed/cancelled source operation); retain the partial text as partial.

For new appends, delta indexes start at zero and increase by one for each
message independently; events for other messages and tools may interleave.
A missing index is `resync_required` and appends nothing. An already-used index
under a new source event ID is `idempotency_conflict`. A final may arrive
without preceding deltas because it is self-contained. Once a final exists,
only that message's result may follow; after its result no further text,
second final, or second result may append. Invalid settlement is `invalid_state`.
An exact retry using the original `sourceEventId` is checked before settlement
and returns no event, allocates no sequence, and publishes nothing. Dedupe binds
kind, canonical key-order-independent payload, harness run, confidence, and
classification; a supplied source timestamp must also match. Opaque IDs cannot
collide through delimiter characters in the tuple encoding. Changed content
under that key is `idempotency_conflict`. Sequence allocation follows dedupe;
an exact retry at uint64 exhaustion is still a no-op, while a new event at that
boundary fails `invalid_state` rather than wrapping the generation's cursor.

Replay is a read of original stored events, never a new append: event IDs,
message IDs, delta indexes, generation, and sequences remain unchanged. Order
by the canonical generation/uint64 sequence, never `occurredAt`, arrival time,
or message ID. An inclusive replay cursor can redeliver the boundary event;
consumers dedupe by canonical event identity/sequence before accumulating text.
A replay starting at a final can immediately replace only its matching partial
message, without having seen its deltas. It does not need delta zero. A replay
starting mid-delta cannot claim complete text. An unexplained transport gap or
`resync` discards incomplete accumulated deltas and requires a fresh bounded
replay/checkpoint; never concatenate partial text across the missing range or
across generations. Existing stream resync and replay-end heartbeat rules apply.
Identity/order checks use the canonical log's retained window, including after
restart: a retained final/result still fences late deltas even when delta zero
has been evicted. Retention is not a permanent idempotency ledger. Adapters must
not re-ingest evicted source history as new live events or reuse message IDs;
source-cursor recovery outside that window requires resync rather than a new ID
for the same response.

### Versioned tool and subagent call observations (#1387)

`packages/types/src/dev-runtime-call.ts` owns the Adea-specific call contract;
the mapped donor lifecycle/write-gate units do not supply this versioned,
bounded Adea wire schema. No donor code is copied for this contract.
`decodeRuntimeCallEvent` on the existing wire and aggregate entry points
validates the envelope, transport provenance, and the following payload:

```ts
type RuntimeCallPayload = {
  schemaVersion: 1
  callId: string
  parentCallId?: string | null
  phase: 'requested' | 'started' | 'progress' | 'completed' | 'failed' | 'cancelled'
  permissionEligibility: 'unknown' | 'requires_approval' | 'not_required'
  name?: string
  input?: RuntimeCallData
  output?: RuntimeCallData
  durationMs?: number
}
type RuntimeCallData =
  | { type: 'inline'; value: Json }
  | {
      type: 'reference'
      referenceId: string
      byteLength?: number
      sha256?: string
    }
```

- Call identity includes the event's `runtimeSessionId`, `generation`,
  `harnessRunId`, `source`, and the payload's `callId`;
  `harnessRunId` is required for validated calls. Calls from separate
  runs, sources or generations MUST NOT pair. IDs are opaque 1–256 character
  tokens starting with an ASCII alphanumeric, followed by ASCII alphanumerics,
  `.`, `_`, `:` or `-`; they are neither paths nor URLs.
- Each `tool.*` phase MUST equal its own kind suffix. `subagent.observed`
  carries an explicit phase from the above set. No missing observation implies
  a spinner, a completion, or a phase transition. This is an observation
  contract, not a lifecycle state machine. Validated calls require a native,
  ACP or owned-hook source; host lifecycle and terminal fallback cannot supply
  call facts, even with unknown permission eligibility.
- An absent parent means no relationship is established. `null` is an
  explicitly observed root. A call cannot parent itself; the host refuses a
  changed known parent, a tool/subagent identity collision, or a cycle proved
  by its retained same-namespace observations. It does not claim to validate
  evicted or unobserved history and does not require a parent/start row to be
  retained before accepting a child/completion.
- Missing input, output and duration remain absent. Inline JSON is bounded
  independently for each input/output: 32 KiB of encoded UTF-8 JSON, depth 16,
  2,048 nodes, 256 array/object entries per container, 16,384 UTF-16 code units
  per string and 256 per nonempty key. Nonfinite numbers, non-JSON values and
  sparse arrays are refused. The enclosing 256 KiB event limit still applies.
  Independently valid input/output fields MUST also fit together with all
  event IDs, timestamps, provenance and metadata in one canonical-CBOR event
  of at most 65,536 bytes, the unchanged runtime-events data-frame grant.
  `assertRuntimeEventFrameSize` enforces this aggregate envelope bound before
  persistence or publication, including UTF-8 expansion. It measures the
  canonical encoding with `cborByteLength`, a size-only calculator tested
  byte-for-byte against `encodeCbor`, so decoders do not carry the full encoder. A producer must use
  bounded references or less inline data when the whole event does not fit;
  individual field budgets never justify increasing the transport cap.
  The aggregate budget evidence
  pins the combined-field, exact-limit, UTF-8 and real-channel cases.
- References contain an opaque ID, optional nonnegative safe-integer byte
  length and optional lowercase SHA-256 digest. They grant no file/network
  access or proof that bytes exist; a future resolver must independently
  authorize, classify and bound retrieval. Names are 1–256 code units and
  duration is observed nonnegative safe-integer milliseconds, never a
  difference between arrival timestamps.
- Call observations require an explicit event classification; they never
  inherit the generic event log's `workspace_metadata` default. Credential-
  classified calls are refused before persistence or publication, and any
  inline input/output requires `restricted_local` classification. References
  carry only opaque metadata here; the referenced content remains subject to
  independent authorization and classification by a future resolver.
- Eligibility MUST be explicit, with `unknown` when the producer lacks the
  fact. Known values require authoritative native/ACP/owned-hook provenance
  and, at host-log admission, an affirmative out-of-band
  `verifyCallPermissionEligibility` result from the owning adapter. Source
  names, advertised capabilities, payload labels and booleans do not supply
  this evidence. No production adapter currently supplies that verifier.
  `not_required` is a permission observation; it is not an approval grant or
  proof that all content is noninteractive or safe to fold.
- New host-log call appends MUST pass this contract before persistence,
  sequence consumption, eviction or subscriber notification. The admitted
  snapshot is detached and deeply frozen before verifier/subscriber code sees
  it. The generic envelope decoder retains legacy payloads without a `schemaVersion` as
  bounded opaque data; the strict call decoder refuses them. A versioned call
  claim is fully checked even through the generic decoder. Unknown versions
  fail closed and cannot acquire validated call semantics. An exact retry of a
  retained legacy opaque call remains deduplicated without promoting it; new
  call records must use the versioned contract.
- A repeated call `sourceEventId` with a changed run, confidence,
  classification, explicitly supplied observation time, kind or payload is
  `idempotency_conflict`, never an ignored duplicate. Host-assigned event ID,
  receive time and sequence are not producer facts and are excluded from this
  comparison.
- Retry candidates validate the complete schema, Unicode and provenance before
  identity/content comparison, without assigning a new persisted envelope
  budget to an existing event. Exact duplicate source tuples reuse the retained
  event for eligibility/continuity validation; its permission verifier still
  applies. A duplicate at sequence 9 therefore remains idempotent when the next
  host sequence would be 10. Every genuinely new record then passes the full
  envelope budget before callbacks, persistence or publication. Source tuples
  compare their fields directly, never an ambiguous delimiter-joined key.
- Structured call strings, keys and envelope values require well-formed
  Unicode; lone surrogates are rejected without replacement. The CBOR encoder
  applies the same rule, while valid scalar text remains byte-for-byte intact.

Decoder entry points. `decodeRuntimeEvent` is the complete decoder used by host
admission, persistence and replay: envelope, generic payload bounds and every
kind-specific contract (calls, visible summaries, cited responses, and any later

interaction or attachment contract). `decodeRuntimeEnvelope` is the lean generic
envelope decoder: it enforces the authenticated envelope, generic payload bounds
and the full-frame bound for versioned call and activity claims, but does not interpret a
kind's payload. Browser stream and replay consumers use
`decodeRuntimeBrowserEnvelope`, which adds strict authoritative-host validation
and frozen decoding for prompt-free `queue.updated` facts. A consumer that
renders or acts on a payload MUST narrow it with the explicit contract (for
example `decodeRuntimeCallEvent`) rather than trust the envelope decode.
Kind-specific validators are reachable only through `eventSemantics` in
the internal `packages/types/src/dev-runtime-event.ts`; the browser decoder imports only the
focused queue contract, and new contracts register there so the shared utility
bundle never carries them. `dev-runtime-envelope.test.ts` bundles the lean
entry and fails if a validator or a size regression reaches it.

Shared envelope checks and the unchanged canonical CBOR codec live in internal
`dev-runtime-envelope.ts` and `dev-runtime-cbor.ts`. The `dev-runtime-browser`
entry re-exports the same generic and strict browser decoder functions without
evaluating full admission. Pure kind lists/predicates live in internal
`dev-runtime-event-kinds.ts`. Opaque private-body withholding follows canonical source replay validation, so
it cannot conceal malformed versioned claims or bypass generic payload bounds.
Full history uses the complete canonical decoder;
`dev-runtime-history-admission.test.ts` pins admission, privacy and generation fences.

This change adds no native/ACP subscription or tool/subagent emitter. Existing
production lifecycle receipts do not become call facts. UI rendering, folding,
nesting and approval-response authority remain separate integration work;
neither UI #416 nor consumer PR #1385 is modified by this contract.

### Response sources and inline citation references (#1389)

`turn.assistant_message` MAY carry a self-contained cited response. It is the
final message of [Assistant message identity](#assistant-message-identity-1386)
plus references, so its payload is exactly `{ messageId: string, text: string,
supersedes: 'deltas', references: RuntimeResponseReferences }`. Appends and
wire events without that identity are refused like any other assistant final.
The reference contract validates `text` and `references`; the identity fields
are validated by the assistant contract:

```ts
type RuntimeResponseReferences = {
  schemaVersion: 1
  sources: { id: string; title: string; url: string; snippet?: string }[]
  citations: { sourceId: string; start: number; end: number }[]
}
```

The response identity is its message key `(runtimeSessionId, generation,
harnessRunId, source, messageId)`; the canonical `(runtimeSessionId,
generation, eventId)` identifies the stored final. Sources
and citations MUST travel atomically with that response's exact `text` in
both live delivery and replay. A source ID is case-sensitive, unique within
that response, 1–128 ASCII characters matching
`[a-zA-Z0-9][a-zA-Z0-9_.:-]*`. It is never an array index or a lookup in a
different message, run, generation, session or workspace. Each citation MUST
resolve against that same response's source list. Its nonempty half-open
`[start, end)` span uses UTF-16 code units in `text`, before Markdown parsing,
redaction or any display transformation; offsets MUST be safe integers,
within the text, and MUST NOT split a surrogate pair. Cited text, titles,
snippets and URLs MUST contain well-formed UTF-16; unpaired surrogates that
UTF-8 replay would replace are refused. Consumers that transform
text MUST remap spans or omit citation presentation, never attach stale offsets.
Repeated identical `(sourceId, start, end)` tuples are refused. Citation order
is preserved; overlaps and multiple sources for one claim are allowed.

Bounds are enforced before append, live publication and wire acceptance,
and again on durable replay: at most 32 sources and 128 citations; nonblank
titles of at most 512 UTF-16 units; optional snippets of at most 2,048 units;
URLs of at most 2,048 units; text of at most 65,536 units; and at most 48 KiB
for the entire cited payload encoded as UTF-8 JSON. The last limit leaves room
for event metadata in the existing 64 KiB canonical-CBOR stream frame.
Unknown keys in this cited payload, its reference object, sources or citations,
unsupported reference versions, duplicate IDs, dangling citations and malformed
or over-bound input are refused as a whole. No truncation or index repair occurs.
Invalid append does not consume a sequence, evict a record or notify a live
subscriber. Invalid retained reference data fails replay without rewriting it.

The producer boundary owns link safety. Source URLs MUST be absolute HTTP(S)
URLs with a multi-label DNS hostname and a default port; credentials (including
empty userinfo), relative URLs, whitespace, controls, bidi formatting controls,
backslashes, percent-encoded ASCII controls/backslashes or host delimiters,
IP literals, single-label hosts, trailing-dot hosts, and local/internal suffixes
(`localhost`, `local`, `internal`, `lan`, `home`, `onion`) are refused. Valid
URLs and text are preserved verbatim; title and snippet are untrusted plain
text, never markup. This contract authorizes only a source-link representation.
It performs no DNS resolution, retrieval, prefetch or credential forwarding;
DNS names can resolve privately, so any future fetching requires the separate
SSRF/redirect/DNS-rebinding authority from the threat model.

Native, ACP, authenticated-hook and host producers may supply this metadata
under their existing authenticated provenance. Terminal fallback MUST NOT
synthesize it. The contract validates structure and locality, not whether a
claim is true. Producers that cannot supply validated references MUST omit
`references`; consumers MUST NOT infer sources from Markdown links, tool text,
an earlier response or a completed run. An absent reference object remains
unknown/no-source; explicitly empty lists are allowed and invent nothing.
Legacy assistant payloads without `references` and unknown event retention
keep their existing behavior; a final without `references` keeps no sources.
Unrelated opaque payloads keep their existing behavior. A retained row written
before message identity existed still passes the reference check on replay but
stays opaque to the assistant lifecycle. This producer contract does not parse
a harness's prose or enable Sources/Inline Citation rendering on its own; the
Chat canvas draws Sources and Inline Citation only from validated references
(see the Chat section above).

Implementation is isolated in
`packages/types/src/dev-runtime-response-references.ts`, re-exported through
`@adea-ai/types/dev-runtime`. Contract and URL tests live in
`packages/types/tests/dev-runtime-response-references.test.ts`; real durable
append/restart/retention and canonical-CBOR replay tests live in
`apps/desktop/tests/runtime-response-references-replay.test.ts`.

### Explicit user-visible summaries (#1388)

`turn.reasoning_summary` and `turn.method_step_summary` are separate, opt-in
contracts for summaries a structured source explicitly reports as user-visible.
They MUST NOT expose hidden chain of thought, raw analysis, reasoning tokens,
tool transcripts relabelled as reasoning, or prose/status/duration inferred by
the host. Ordinary assistant text and run/tool completion never create either
event. Missing summaries remain unavailable; no placeholder summary is invented.

Both payloads have exactly these common fields:

```ts
type SummarySnapshot = {
  schemaVersion: 1
  provenance: 'source_reported'
  visibility: 'user_visible'
  format: 'snapshot'
  revision: number
  text: string
  durationMs?: number
}
type ReasoningSummary = SummarySnapshot & {
  summaryId: string
  status: 'streaming' | 'completed' | 'failed' | 'cancelled' | 'unknown'
}
type MethodStepSummary = SummarySnapshot & {
  methodId: string
  stepId: string
  position: number
  title: string
  status: 'pending' | 'running' | 'completed' | 'failed' | 'cancelled' | 'unknown'
}
```

The canonical event MUST name a `harnessRunId`, have authenticated `native`,
`acp` or `authenticated_hook` provenance, authoritative confidence about the
source observation, and an explicit `public`, `workspace_private` or
`restricted_local` content classification. `host`, terminal fallback,
untrusted hints, credential and metadata classifications cannot supply these
content facts. Source visibility does not establish that the summarized claims
are true, and it grants no additional disclosure or transport permission.

Payload labels are not admission proof. Before any durable append, sequence consumption,
retention eviction or live delivery, the host requires a configured
`verifyVisibleSummary` callback to confirm an independently authenticated
source observation. It binds the exact scope, session, run, generation,
source, source-event identity, confidence, classification, kind and payload.
The verifier receives a defensive copy and MUST verify the source's actual
explicit user-visible-summary signal; it MUST NOT approve by checking the
payload's own `visibility`/`provenance`, by classifying raw private reasoning,
or by interpreting free text. Missing verification, false or nonboolean
verification fails closed. No current adapter is enabled merely by adding
these event kinds; actual source protocol support must supply this verifier.
Replays validate already admitted durable facts and do not re-run a live
source verifier or redisclose source-private content.

Streaming consists of bounded full snapshots, not append-only reasoning-token
deltas. Every snapshot is independently readable after a retained-window gap.
`revision` is an integer 0–2,147,483,647 and MUST increase within the retained
identity `(scope, session, generation, harnessRunId, source, kind, summaryId)`
or `(scope, session, generation, harnessRunId, source, kind, methodId, stepId)`.
It orders genuine source snapshots; it does not authorize generating text.
Skipped revisions are allowed. Exact source-event duplicates remain ignored;
conflicting duplicates remain refused. Terminal statuses (`completed`, `failed`,
`cancelled`) cannot be revised while retained, and a method step's `position`
cannot change. Run completion cannot complete an individual summary or step.

`durationMs`, when supplied, is a source-reported measurement: elapsed duration
for an active snapshot and total duration for a terminal snapshot. It is a
safe integer 0–86,400,000 and cannot decrease across retained snapshots with
known timing. `pending` and `unknown` statuses MUST omit it. Missing timing is
unknown, never zero, a reused previous value, or a subtraction of host receive
timestamps. Status is always supplied by the source, including explicit
`unknown`. Different runs, generations, sources and method steps do not share
status or timing. The source verifier owns source continuity beyond the
bounded retained history; this event log does not introduce an unbounded
stream ledger.

IDs are 1–128 ASCII characters matching `[a-zA-Z0-9][a-zA-Z0-9_.:-]*`;
method positions are integers 0–127. Summary text is at most 4,096 UTF-16 code
units; step titles are nonblank and at most 512 units. Text/titles MUST be
well-formed UTF-16 so UTF-8/CBOR replay preserves exact content. Each entire
payload is at most 16 KiB of UTF-8 JSON, below the existing 64 KiB stream frame
limit. Unknown fields, hidden/inferred provenance, unsupported versions,
delta formats, malformed bounds and invalid source metadata are rejected.
Raw chain-of-thought fields have no accepted shape. Retained summaries are
revalidated, including revision/status/timing/position consistency; invalid
retained bytes are refused without rewriting the evidence. Unrelated opaque
payloads, unknown event retention and existing no-summary behavior remain
unchanged.

The isolated contract is `packages/types/src/dev-runtime-visible-summaries.ts`,
re-exported through `@adea-ai/types/dev-runtime`; producer admission and bounded
history checks are in the host's `harness/visible-summaries.ts`. Contract and
durable replay tests are `packages/types/tests/dev-runtime-visible-summaries.test.ts`
and `apps/desktop/tests/runtime-visible-summaries-replay.test.ts`. The Chat canvas
consumes these summaries through the shared Reasoning and Chain of Thought
presentation (see the Chat section above); the contract itself does not.

## Terminal protocol

### Terminal backend: Herdr Core

Every terminal runs in Herdr Core (`hc`), pinned in
`apps/desktop/shell/src/herdr-core/pin.json` (release version, protocol
generation, and the per-platform archive SHA-256). Core is the sole terminal
backend: there is no second PTY implementation, no detached Adea sidecar, and no
fallback. The build stages the pinned release archive after verifying its
digest and records the extracted binary's SHA-256 and the SHA-256 of every file beside it
(`Resources/app/herdr-core/herdr-core.json`); the app refuses a binary whose
digest or version differs, and the release-payload verifiers require both files. On macOS the app
build signs the shipped binary again (ad hoc, hardened runtime, with the build tool's entitlements),
so the file digest cannot match the staged one; the record therefore also carries `machoCodeSha256`,
the binary's digest with its code signature, the signature's load command and the `__LINKEDIT` sizes
left out (`apps/desktop/scripts/macho-code-digest.ts`), and a macOS app accepts a binary that
matches either digest. Any other byte of code or data still fails. On Windows the archive also carries a `conpty/` directory (the console host Core uses to open terminals) that must stay beside `herdr-core.exe`; the staging copies the whole directory and the payload verifier requires `conpty/conpty.dll` and `conpty/x64/OpenConsole.exe`.

The app talks to Core through one connection in its own Core session (`adea`):
`herdr-core connect` carries JSON-RPC over stdio and starts the core if none is
running. After `hello` the connection switches to Core's framed mode
(`[channel u32][kind u8][len u32][payload]`, 16 MiB maximum payload; channel 0
is JSON-RPC, other channels carry attached terminals and the event stream). On
connect the app checks the protocol generation, the exact pinned version, that
every method Adea calls is present, and that framed streams and attach are
offered; anything else is a typed `incompatible` that leaves the terminal lane
unavailable (not retried). A missing binary is likewise permanent
(`binary_missing`); a dropped connection reconnects with backoff (500 ms
doubling to 8 s) and rebuilds its terminal mirror from a fresh snapshot, then
applies events after the snapshot sequence. The raw Core API is never exposed
to renderer code: the renderer sees only the `dev.terminal.*` operations and
`terminal-bytes-v1` streams below, each authorized and scope-bound by the Dev
Runtime.

Core owns the PTYs, programs, screens, scrollback and process recovery. Adea
owns what Core does not know: the account/workspace/runtime-node scope, the
runtime session and worktree a terminal belongs to, and the
`(terminalId, generation)` identity the rest of the Dev Runtime binds to. That
binding lives in the terminal's Core labels (`adea.account`, `adea.workspace`,
`adea.node`, `adea.session`, `adea.worktree`, `adea.process`, `adea.profile`,
`adea.generation`, `adea.pid`) and its Core name (the terminal UUID without
hyphens), so it survives an app restart: a terminal found in Core is visible
only to the scope whose labels it carries, and is never visible to another
workspace on the same machine. Core is not a sandbox; path validation,
authorization and credential handling remain Dev Runtime responsibilities.

**Generation.** A terminal's generation increases when Core gives it a
different program: a kept terminal whose program died is replaced by a fresh
shell, and Adea sees a different pid than it last recorded (in memory, or in
`adea.pid` when the replacement happened while Adea was closed). The new
generation is persisted in `adea.generation`, streams and write grants of the
old generation end with `stale_generation`, and the old program is never
presented as surviving. An app restart, a closed window, or a Core server
restart does not change the generation: Core keeps programs in holder processes,
so they outlive both the app and the Core server. A reboot or a killed holder
ends the program; Core's recovery then starts a new shell, which is a new
generation.

### Output

```ts
type TerminalChunk = {
  terminalId: string
  generation: number
  seq: string
  bytes: Uint8Array
}
```

A read stream starts with Core's first paint (the screen as it stands) and then
carries the program's raw bytes, untouched and unsplit by Adea, so invalid UTF-8
survives. `seq` counts chunks of one read session from `0` at the first paint;
it is not a byte offset and is not stable across sessions. Core cannot replay
from a cursor, so an attach whose `fromSequence` is not `0` receives
`resync { reason: 'checkpoint_required', checkpointSequence: '0' }` and the
stream closes with `backpressure`: the client restarts from the first paint.
Core's credit-based flow control paces a slow viewer. The app grants a 1 MiB initial
window (Core's 256 KiB plus a top-up at attach) and returns credit from the viewer's
cumulative acknowledgements. Core keeps up to its 4 MiB terminal ring of unsent output
for a paused viewer. Beyond the ring, Core does not replay the skipped output: it
resyncs the viewer with an in-band repaint of the current screen, and the stream does
not report how much output was skipped. The history the product searches (`dev.terminal.search`) is the
screen and scrollback Core retains, read through `terminal.read`.
Adea keeps no terminal history of its own, so there are no checkpoint or
history-delete operations (`dev.terminal.checkpoint` and
`dev.terminal.historyDelete` were removed from the contract).

Core answers a program's colour questions (OSC 10/11, `CSI ? 996 n`) itself. The
window reports the terminals' background, foreground and cursor with
`terminal_appearance_set`; the app gives them to Core as the `display` of every attach
and in a FACTS frame to open viewers when the theme changes. A new terminal gets an
unseen viewer until its first pane attaches, so a program that asks as it starts is told
too. Without them Core answers as a dark terminal. Core has no field for the 16 ANSI
colours, so OSC 4 gets its built-in palette.

The host emits a canonical heartbeat on each read stream every 15 seconds,
carrying the latest chunk sequence (the empty-stream anchor is `0`) and only
while the terminal's generation is current. A read-grant client sends only ACK
frames and MUST NOT send heartbeat frames. The generic 30-second SSE keepalive
is not terminal liveness.

### Input and signals

Core accepts input only through an attached viewer channel. The backend writes
through the newest attached viewer, or through a silent, drained attach it opens
for the purpose, so prompt delivery works with no window open. Every write is
fenced by the terminal's input authority (one writer at a time; a displaced
writer's later chunks are dropped, without ending its stream, while another
owner holds the terminal, and re-take it once that owner has let go, or as
soon as the person types or pastes into it while another pane's writer holds
it; a pane's own replies, such as a focus report or a cursor-position answer,
never take it, and a prompt delivery or browser takeover in progress is never
cut into; a closed pop-out window's streams end with it). `interrupt` presses the program's stop key;
`terminate` and `kill` both end the program with Core's escalation. Core has
no per-signal delivery, so the contract's finer signals map to those two.

### Launching harnesses and credentials

A harness launched into a terminal is started by Core with the host-resolved
executable identity as argv in the authorized worktree root; renderer input
never contributes argv. Core persists the `env` a terminal is started with in
its own state (to restart it), so **no credential travels in `env`**: a launch
that carries a provider key starts a minimal launcher that reads the value from
an owner-only (mode 600) FIFO under the runtime root, exports it, and `exec`s
the harness. Core's recorded argv holds only the FIFO path, the variable name
and the executable. Delivery has a 10-second timeout. This uses `mkfifo` and
`/bin/sh`.

#### Windows credential handoff

Windows has no FIFO, so the same guarantee is built from a single-use named
pipe (`apps/desktop/shell/src/dev-runtime/terminal/launch-credential-windows.ts`).
Adea starts a short-lived Windows PowerShell helper (`-EncodedCommand`, no
profile) that creates `\\.\pipe\adea-launch-<uuid>` with one instance and a DACL
that grants only the current user, then prints `ready`; creating the pipe first
means a name already taken, or any ACL failure, ends the helper before any
secret exists to send. Adea then writes the secret to the helper's own stdin as
one base64 line, once. The terminal's child is a PowerShell launcher that
connects (10-second timeout), reads that line, sets the variable in its own
process environment only, clears its copies, and runs the harness; it exits 1
without running the harness when the secret does not arrive. Core's recorded
argv holds the encoded launcher, which names the pipe, the variable and the
executable, never the secret. The scripts take only validated values (a
generated pipe name, an `[A-Z][A-Z0-9_]*` variable name) or a PowerShell
single-quoted literal in which all five quote characters are doubled and
control characters are refused. Every failure path (helper missing, pipe not
created, no reader in time, helper exiting non-zero) kills the helper and
refuses the launch with `spawn_failed`.

Evidence and its limit: the unit tests prove the construction (no secret in any
script or command line, one stdin write, quoting, every failure path). The DACL
and the end-to-end handoff only exist on Windows and have not been run there;
that run is a release check, as is confirming that no other local user can open
the pipe.

OSC sequences in the stream are unauthenticated hints from the program. The
renderer accepts an OSC 52 clipboard write of up to 1 MiB, never answers an OSC
52 read, and blanks OSC 52 from a controlled machine's terminal; cwd and
prompt-marker hints only improve display and never carry authority. Agent
status comes from OSC 7501 as reported by Core, never from guessed output. A
request a program reports from its prompt, with no `working` between, counts as
a new one: the run passes `working`, so it is recorded and notified.

### SSH machines

A runtime node can reach other machines over ssh; Herdr Core dials them, keeps
the connection, and runs terminals, programs and file edits there (a remote
terminal has an address such as `vps/t7`, and Adea's terminal id and scope
labels travel with it, so an app restart adopts it exactly like a local one).
Core has no terminal for ssh and never asks anything, so the decisions about
trust are Adea's, and anything ssh has to ask while dialing is asked in Adea:

- A machine is described by structured fields (`name`, `host`, optional
  `port`, optional `user`, optional absolute `identityFile`), validated before
  they reach ssh. A renderer never supplies a command line, and a host or user
  that starts with `-` or carries shell characters is refused
  (`invalid_state`). The host may be an alias from the person's
  `~/.ssh/config`: ssh is handed the alias, so the config's user, port, key and
  jump host apply, and only the fields the person typed are passed as
  overrides. Adea asks `ssh -G` what the host resolves to (no connection is
  made), so the key it scans, stores and checks is under the name ssh checks:
  the resolved host name and port, or the config's `HostKeyAlias`.
- `dev.machine.sshHosts` lists the concrete `Host` aliases of the person's
  `~/.ssh/config` (following `Include` with OpenSSH's glob rules, leaving
  patterns and `Match` blocks out, at most 64; the discovery is ported from
  T3 Code), each as ssh resolves it and with `known` set when Adea or the
  person's own known_hosts already trusts its key, with `source:
  "ssh-config"`. Then come the hosts the person's own `known_hosts` and
  `known_hosts2` name in the clear that no alias already covers (hashed `|1|`
  lines and wildcard names skipped, at most 32), with `source: "known-hosts"`
  and their pinned port. After them come the online machines of
  the person's tailnet (`tailscale status --json`, at most 32, phones left out,
  none the config already names), with `source: "tailscale"` and their short
  `label`; their `alias` is the MagicDNS name, or the tailnet IPv4 address
  without MagicDNS. Their host keys are approved like any other host's. Each
  host carries `alreadyAdded` (a listed machine was added from it) and
  `previouslyRemoved` (a machine added from it was removed: the Add machine
  sheet still lists it, but Add all skips it until it is added again). Nothing
  is connected to.
- Adea keeps what it knows about a machine beyond its connection in
  `<dataDir>/dev-runtime/ssh/machines.json`, never in Core: the person's
  `nickname` (control, format and separator characters removed, at most 64,
  as Orca's `sanitizeDeviceLabel` does), its `kind` (`this-computer`,
  `laptop`, `desktop`, `server` or `cloud`), the `direction` chosen when it was
  added (`this-controls-it`, `it-controls-this` or `both`), the host it was
  added from, and the removed hosts' tombstones (at most 50). `dev.machine.add`
  takes an optional `nickname` (the host as typed, which is the SSH Host alias,
  when absent), `kind` and `direction`; an SSH machine is only ever controlled
  from here, so any other direction is `invalid_state`. `dev.machine.directPair`
  takes `kind` and `direction` and keeps them for the paired id; what each
  side may do is granted elsewhere. `dev.machine.list`, `rename`, `reconnect`,
  `remove` and the `direct*` replies carry the description.
  `dev.machine.describe` with one of `name` (an SSH machine) or `directId` (a
  paired one) sets a listed machine's `nickname`, `kind` or default
  `executionMode`; an unknown machine is `not_found`.
- `machines.json` and the approved roots beside it (`roots.json`) are replaced
  whole. A damaged one is renamed to `<file>.damaged-<time>` before the next
  save. One a newer Adea wrote, or that cannot be read, is never written over:
  approving a root or describing a machine is refused. While approved roots are
  missing for either reason, no project folder on a machine is dropped.
- Host keys are approved by a person. `dev.machine.scanHostKeys` returns the
  fingerprints the host presents now; `dev.machine.trustHostKey` accepts only a
  fingerprint this process just showed (it expires after ten minutes) and a
  body cannot carry key material of its own. `dev.machine.trustKnownHost`
  copies the keys the person's own `~/.ssh/known_hosts` (and `known_hosts2`)
  already holds for the host, which they approved there before, written under
  the plain lookup name; a host with a `@revoked` line, or none, is refused
  (`remote_host_untrusted`) so the caller scans and asks instead. A host
  reached through `ProxyJump` or `ProxyCommand` is not scanned directly
  (`remote_unavailable`). Approved keys are written to a
  known_hosts file Adea owns (mode 600) and Core's ssh runs with
  `StrictHostKeyChecking=yes` against that file, so an unapproved or changed
  key is a refusal (`remote_host_untrusted` / `remote_unavailable`), never a
  prompt or a silent accept. Core splits that command on whitespace, so the
  file's path must not contain any; it lives under the data directory, or
  under `~/.adea/ssh` when the data directory path has a space (macOS).
  The command also sets `RemoteCommand=none` and `RequestTTY=no`, so a host
  whose config opens tmux on login still runs Core.
- `dev.machine.add` with `install: true` copies the pinned Core to a machine
  that has none. That changes the other machine, so it is its own flag that
  the person agrees to, never implied; without it a machine with no Core is
  `capability_unavailable`.
- A machine's state is Core's: `connecting`, `connected`, `needs_login` or
  `unreachable`, with Core's reason. `dev.machine.reconnect` dials now.
- A password, a key passphrase or a one-time code ssh needs while dialing is
  asked in Adea (`herdr-core/askpass.ts`). On macOS and Linux Core's dial
  command starts ssh through `/usr/bin/env` with `SSH_ASKPASS` naming a helper
  written beside Adea's known_hosts (mode 700, with its script mode 600) and
  `SSH_ASKPASS_REQUIRE=force`; Core's own environment, and every terminal it
  runs, never carries them. The helper hands ssh's question to the app over
  loopback with a per-run bearer token (a request with an `Origin` header or
  without the token is 403) and prints the answer for ssh. A yes/no
  confirmation is refused and a notice (touch your security key) needs no
  answer. `dev.machine.askpassList` lists the waiting questions (`machine`,
  `kind`: `password`, `passphrase` or `code`, and ssh's printable question,
  never an answer); `dev.machine.askpassAnswer` with an `id` and a one-line
  `secret` of at most 1024 characters answers one, and without `secret`
  cancels it. A question that already ended is `not_found`. An answer goes to
  the ssh that asked and is not stored, logged or returned. A question no one
  answers ends after two minutes, and when the app is not running the helper
  cannot reach it: either way ssh fails as it did in batch mode. So that
  installing Core (several dials) asks once, those dials share one login
  (`ControlMaster=auto`, a private socket directory beside the helper or
  `~/.adea/ssh`, named for the Core session, `ControlPersist=60`).
  On Windows, which has no `env`, `sh` or shared login, Core's dial command
  starts a launcher script under the app's Bun that starts ssh with
  `SSH_ASKPASS` set to that Bun and `BUN_OPTIONS` naming the helper script, so
  ssh's question reaches the helper as an argument with no `cmd.exe` in between;
  paths with spaces keep batch mode. Where there is no shared login (Windows, or
  a socket path that cannot fit), an answer is kept in memory for one minute and
  handed to the next ssh of the same dial asking the same question; the same ssh
  asking again (a wrong answer) goes back to the person and drops it.
  When a question arrives and no Settings, Machines view has read the list in the
  last six seconds, or the window is in the background, the shell sends one OS
  notification with fixed text ("A machine needs your password. Answer it in
  Settings, Machines."), honoring the "needs your input" notification setting
  and its sound. Machines added before this keep the dial command they were
  added with.

#### Directly paired machines

A machine that runs `adea serve --listen` (docs/specs/adea-cli.md, "Direct
pairing") is paired from the line its `adea pair` prints, without an account
or SSH:

- `dev.machine.directPair` takes that `adea-pair:CODE@ip:port,...` line and a
  `name` (1 to 32 letters, digits, `.`, `_` or `-`, unique among paired
  machines). The shell runs CPace with the code (`pi-device/direct-client.ts`)
  and keeps the session's signing and encryption keys. A malformed line or name
  is `invalid_state`, an address that does not answer `remote_unavailable`
  (retryable), and a wrong, expired or exhausted code `permission_denied`, with
  a message the window shows as it is.
- The records live in `<data dir>/pi-device/direct-machines.json`, sealed with
  AES-256-GCM under a key derived from the device seed in the OS credential
  store (`deriveDirectMachinesKey`), so the data directory alone opens nothing.
  A file that does not open is `corrupt_state`.
- `dev.machine.directList` returns `DirectMachine` summaries: id, name,
  addresses, the machine's code and this app's session code (as `adea sessions`
  lists it there), when it was paired, and its `state`. No key or code is in a
  reply.
- `dev.machine.directCheck` reads the machine's signed keyring. `reachable`
  means it verified and still lists this session; `unreachable` means no
  address answered; `revoked` means the keyring no longer lists the session
  (its owner ran `adea sessions revoke`), and is final.
- `dev.machine.directRemove` forgets the machine and its keys here. The machine
  keeps listing the session until its owner revokes it, and nobody holds the
  keys it would accept.
- `dev.machine.directUse` with an `id` runs this app's agent turns on that
  machine instead of its own Pi host (`local-agent/direct-host.ts`); with no
  `id` they run here again. One machine at most is chosen, a revoked one never
  is, and the summary marks it `runsAgents`. The conversation stays in this
  machine's store: each prompt is opened here and sealed again under that
  machine's content key, from the wraps its listener hands this session, and
  each answer is opened from that key and kept under this machine's own.
- `dev.machine.directPair` also takes an optional `direction`. `this-controls-it` (the
  default) pairs as above. `both` then offers the machine a one-time code for
  this machine's own `adea serve --listen` (asked for the way `adea pair` asks),
  sent as one authenticated relay command (`metadata_command`, the protocol's
  HPKE seal and signature) from the session just paired to the machine's device
  key (`pi-device/direct-reverse-offer.ts`). The machine's operator approves the
  offer there (`adea sessions approve <code>`), and only then does it pair back,
  so each direction is approved on the machine it controls. Nothing listening
  here records `not_listening`; the pairing itself still succeeds.
  `it-controls-this` asks only to be controlled: it needs this machine's
  listener first (otherwise `permission_denied`, since the pairing would give
  this app control instead), sends the same offer marked reverse-only, never
  runs agents there, and once the machine links back it revokes this
  session's grant, so only the machine's link to this one remains.

#### Control grants

Every machine keeps who may control it in `<data dir>/components/machines/
control-grants.json` (`pi-device/control-grants.ts`): one grant per peer, with
`access` (`full` runs work, the keyring's command scope; `view` only reads
history, its content scope), `direction` (`it-controls-this`, or `both` when this
machine also links to the peer), `via` (`direct`, `account` or `ssh`) and its
grant and revocation times. A file that does not parse is never replaced, and
then every peer but this machine's own keys is refused.

- A direct pairing records its grant when this machine's listener approves it,
  with the access `adea pair` was asked for (`--view` for view). Before an
  envelope reaches the Pi host, the listener checks its sender's grant
  (`pi-device/control-gate.ts`): no grant, a revoked one or a `view` one is
  refused with 403 and never forwarded. On the first run with grants, every
  session the direct keyring already listed before this machine first ran a
  gate keeps its access as a grant marked `migrated`; the store records that
  time (`installedAt`) as soon as a gate exists, and a key approved later is
  never carried in (it needs a grant made here). Revoking a direct grant also revokes the key in the next keyring
  revision, and a key revoked there loses its grant.
- `dev.machine.grantList` lists this machine's grants ("Who can control this
  machine"), live and revoked, including those of an `adea serve` on the same
  machine. `dev.machine.grantRevoke` revokes one by id; a grant held by
  `adea serve` is revoked by serve on its next round, through the same request
  file `adea sessions revoke` writes.
- Grants on SSH machines: control of this machine reaches its SSH machines (folders on `ssh:<name>`)
  only through a grant naming each one (`target`), kept in the app's own grants file and checked by
  the peer Dev host (`dev-runtime/peer/peer-host.ts`) before a request that names a session,
  project, worktree or terminal there runs: `view` there for reads, `full` for work, never wider
  than the grant on this machine. Without one the answer is `unauthorized` (`No access to
  <machine> from this machine.`), and session, project, folder and terminal lists leave those items
  out. A target grant counts only while the grant on this machine it was made from is the live
  one. The first run with target grants carries every live `full` controller onto each SSH machine
  already added (`migrated`, recorded once as `ssh-targets`); later controllers and machines start
  with none. `dev.machine.grantList` with `target` lists the live grants on that SSH machine, each
  with `controllerGrantId`, the grant on this machine it extends; without `target` it lists this
  machine's grants only. `dev.machine.grantSet` (`{ grantId, target, access }`) gives one of this
  machine's controllers `view` or `full` on an SSH machine this computer added, or changes it;
  `dev.machine.grantRevoke` with a target grant's id turns it off, and revoking a controller here
  revokes its grants on SSH machines too. `dev.machine.remove` revokes every grant on the SSH
  machine it removes, so another host added under the same name starts with none.
- Octy as a controller (Settings › Machines › Octy): the workspace's Octy holds a grant of its own
  on each machine, kept under `octy:<workspace>` (`peerKind: 'octy'`, label `Octy`) whichever
  machine runs it. The machine that runs Octy signs with an Octy key of its own per workspace
  (`pi-device/octy-identity.ts`, sealed under the device seed, never copied), which its device key
  certifies; a move of Runs on makes a new key there and keeps every grant. Octy's Dev requests go
  through the account relay as `payloadSchemaVersion` 3 (`PEER_DEV_OCTY_RELAY_SCHEMA_VERSION`) with
  an `octy` assertion beside the request; the machine skips the sender's own grant, checks the
  assertion, that the sender is the workspace's Octy host now, and Octy's grant
  (`pi-device/octy-gate.ts`): none asks its person (`Octy wants to control this computer.`),
  `view` refuses work. A change (an `operate` operation) also carries `octyAsked: 1` beside the
  assertion, because Octy's tools ask the person or match a standing rule first; without it the
  machine asked refuses with `OCTY_APPROVAL_REQUIRED`. A change whose answer was lost is answered 502
  `RELAY_OUTCOME_UNKNOWN` with a message to read the state there first, since it may have run. `dev.machine.octyGet` (`{ workspaceId }`, also a
  peer read) answers Octy's access here as `off`, `view` or `full` with the grant id; `dev.machine.octySet` (`{ workspaceId,
  access }`) sets it here, carrying Octy's grants on SSH machines onto the new grant (never wider)
  and revoking them with `off`. Octy reaches an SSH machine only through a target grant made from
  its grant here (`dev.machine.grantSet`).
- `dev.machine.linkList` lists the machines this app controls, with which way
  each link goes and where the reverse half of a two-way link stands.

#### Setting Adea up on an SSH machine

An SSH machine can be given Adea over the SSH connection this computer already has
(`herdr-core/machine-adea.ts`, `dev-runtime/machines/adea-register.ts`); nothing else runs there
for it. The SSH machine is kept: once Adea runs there, it is the same machine's management link,
and the directory joins the routes on one row.

- `dev.machine.adeaSetup` (`{ machine, step, install?, connect?, listen?, returnLink? }`) runs one
  step on an SSH machine this computer added and answers `MachineAdeaStep`. The shell uses Herdr
  Core's `machine.exec` with an argument array. `check` reads OS, architecture and any installed
  `adea`, using `uname` on Linux and macOS and native PowerShell when the POSIX shell is absent.
  After explicit approval, Linux and macOS setup run the official installer with
  `ADEA_INSTALL=server|desktop` and `ADEA_NO_LAUNCH=1`. Windows uses the official PowerShell installer
  with `ADEA_INSTALL=server` on x64, then manages the installation through its stable `adea.cmd`
  shim. The installer checks for a qualified Windows x64 archive on the requested release channel
  and needs the Windows `tar.exe`. Install Herdr Core on the Windows machine before adding its SSH
  route. For Windows Desktop, start the installer at the Windows machine. The Windows service runs
  as the signed-in Windows user. `signIn` runs
  `adea login --begin` and answers its authorize URL (only an `https` `/api/auth/desktop/authorize`
  URL is passed on), which the window opens on this computer; `signInFinish` sends the pasted
  `adea://auth/callback?…` link to `adea login --finish` on stdin, then `adea workspace use` with
  this scope's workspace. `service` runs `adea service install` (`--listen` or `--listen=lan` for
  Direct pair), and on Linux tries `loginctl enable-linger` (a refusal only adds a note).
  The Direct pair setup for a selected Adea Server also passes `--dev-runtime` so the
  managed service can own the paired Dev sessions. A direct service request from an earlier
  client that omits the install kind retains its existing behavior.
  `pair` runs `adea pair` there (asking again for up to half a minute while the listener starts) and
  completes the direct pairing from this computer with the code it printed; the code never reaches
  the window, and the paired machine takes the SSH machine's nickname and kind. On Linux every
  `adea` call names `--secret-store file`. A failed step is `invalid_state` and retryable; an `adea`
  too old for a subcommand is `incompatible` ("Update Adea on <machine> first").
- `dev.machine.adeaService` (`{ machine, action }`) runs `adea service start|stop|restart`,
  `adea update` (then `adea service restart`), or `adea service logs --lines 200` there, then
  `adea status --json`, and answers `MachineAdeaService` (`installed`, `running`, `version`,
  `lines` for logs). `status` only reads.
- Only one setup step or service change runs per machine at a time. Status and
  logs remain available while setup or a change runs.

#### Dev work on machines this app controls

A signed-out Adea Server started with `adea serve --listen --dev-runtime` owns a durable
Dev scope of its own. The direct listener admits paired requests under the usual grant checks.
The server submits them to the shared runtime composition in process. Herdr Core runs in a
session specific to this server. A server started without the flag can hand admitted requests
to its co-located desktop app, which owns the Dev scope in that configuration. See the
[headless CLI](./adea-cli.md#headless-dev-runtime) for lifecycle and platform behavior.

The machine directory uses the permanent Core ID reported over the approved SSH
connection for known SSH aliases. An Adea direct pairing identifies the host by the
full SHA-256 digest of its pinned primary key. When setup obtains a direct pairing
invitation over an already authenticated SSH connection, the host can record a link
between the Core ID and the direct key. The Core identity must match before and after
the invitation is read. A later SSH alias for that Core uses the same directory identity.
Hostname and mDNS labels never authorize this association. An mDNS advert with the
fingerprint of a known direct pairing only decorates that row when the match is
unambiguous. The directory keeps the old route IDs as aliases without forwarding
operations between independent grants.

The direct client verifies a signed keyring against the pairing's pinned primary
key before sending commands to an address. Each machine tracks its routes
independently. Routes with the newest verified revision are eligible, and initial
selection uses the measured keyring round-trip time. A failed route backs off
before it can be selected again. A newer signed revocation ends the session
across all of its addresses. Once the client attempts a command, it never
automatically sends that command again. It reports an unknown outcome when it
cannot verify the reply. The next independent command can use another verified
address for the same host.
Settings shows the most recently verified direct address, the verification
round-trip time, and any recent connection error. A route whose verification
expired is labelled as the last verified route. An expired saved check alone
shows the machine as paired. A verified reconnect clears route errors and
preserves an unknown outcome from an earlier command. Reconnect checks the
routes for that machine again. When a single nearby advert carries the pairing's code,
Reconnect can also check the advertised addresses. It saves a new address only
after verifying a keyring against the same pinned primary key and keeps the
existing pairing and session keys.

The direct client keeps one request slot per machine available for control
operations or a short echo read on the terminal that last received input.
Other output reads take turns while they wait for bytes. The waiting queue is
bounded per machine. A full queue returns a busy refusal before sending the
request.

A machine this app paired directly (above) runs Dev work for it when its grant allows (adea#315,
`dev-runtime/machines/peer-register.ts`). The work, its folders, sessions and terminals stay on that
machine; this app only sends sealed requests and reads the answers (`dev.peer.*`, all in this app's
own scope, `channel_unauthorized` otherwise).

- `dev.peer.list` lists every direct machine this app controls (not one linked only the other way)
  as `PeerMachine`: `grant` is `live` once the machine answered `peer.hello` through a route whose
  keyring the pinned primary key signed, with its `access` (`full` or `view`), its own Dev `scope`
  and its label; `revoked` once it refused this app's key or grant; `unknown` until it answers. An
  answer is reused for 30 seconds (`refresh` asks again). A machine that answers with this app's
  runtime node id, or with one another machine also claims, is listed `unknown` with no scope, so
  nothing is routed to it. When the answer names the install it came through (`install`: `kind`
  `desktop` for Adea Desktop or `server` for Adea Server, and its `version`; serve adds its own),
  the machine carries it, kept while the machine is out of reach; an answer without one leaves it
  out.
- `dev.peer.projects`, `dev.peer.sessions` and `dev.peer.worktrees` read that machine's
  `dev.project.list`, `dev.session.list` and `dev.worktree.list`. `dev.peer.exec` sends one listed
  operation (`peerOperation`, its `body` and an optional resource `binding`); an operation off the
  list is `unsupported_capability` and is never sent. The reply is the machine's own reply value,
  or its own `DevError`.
- Direct harness launch, resume and wake, a new worktree, a commit, a confirmed placement, listing,
  bundling or fast-forwarding a synced folder, and an inventory refresh that runs probes wait up to
  60 seconds for a response, also between `adea serve` and the app that answers for it. The host
  extends the response window only after authenticating the operation and checking its grant.
  Detection-only refreshes and other Direct Dev requests keep the ordinary 10-second deadline. A
  lost reply remains ambiguous and does not trigger a second launch.
- A controller with `full` access can archive, restore or delete a Dev session on its owning
  runtime. The binding names that session and its generation. The owning runtime applies the same
  archive rules as its desktop, checks the current generation before restore or delete, and
  deletes only archived sessions. Its existing execution provider handles any worktree or sandbox
  cleanup. When the session lives on an SSH machine behind the peer, these operations also require
  an `operate` grant for that SSH machine.
- A paired host with a Worktree provider advertises `worktreeSessions` in its signed hello.
  A controller with `full` access can choose Worktree in New session for that host's project.
  It creates the checkout from that project's Git base on the host, then starts the session
  and terminal on the returned checkout. Missing support or a rejected create stops the
  action. Local remains the default for paired projects. Lightweight SSH keeps its existing
  execution capabilities.
- A paired host with a ready Sandbox provider advertises `sandboxSessions` to full grants.
  The controller checks Docker Sandboxes readiness on that host before requesting Sandbox mode
  and waits for that session's own guest to be ready before opening a terminal. An unavailable
  provider or missing guest folder prevents terminal creation. The host still enforces its checks
  at session creation. Sandbox status and restart require the full grant. For a stopped paired
  Sandbox, Files and Source Control offer Restart using the generation observed in its report.
  Only one lifecycle operation can act on the guest at a time. After restart or an ambiguous
  response the controller reads its state again. Guest files are kept and shells start fresh.
- A controller with `full` access can list and inspect files, find paths, search text, and read
  Git status, diffs and history in a checkout the peer owns. The owning runtime authorizes
  the worktree binding before reading. A Sandbox pane uses the owning session's guest bridge
  for those reads. The host refuses results above 256 KiB and lets the controller narrow the
  query or request a smaller page. `dev.files.read` on a paired checkout returns a window of at
  most 96 KiB from the requested offset. The peer reply carries base64 bytes and the desktop
  router restores the normal byte array. `eof` tells callers whether to request another window.
  `dev.files.write` on a paired checkout sends up to 32 KiB of text as canonical base64.
  The owning runtime saves it using the same expected file identity, root and generation
  checks as a local save. Byte streams use a separate contract.
- The desktop Files section follows the selected paired session's exact checkout. A full grant
  can browse, search and edit bounded text files in Local and Worktree sessions. Files above
  the paired save limit are read-only previews. Leaving an edited file or changing the
  selected session asks before discarding unsaved changes. In a paired Sandbox session, Files,
  search and Source Control inspect the session's guest through the existing sandbox bridge.
  The panes wait for a matching guest report and never read the base checkout. The paired
  request pins the sandbox generation from that report. The host verifies that the named
  checkout belongs to that session and rejects reads from an older guest generation. The
  pane requests a fresh guest report when the host reports a stale generation.
  File listing and metadata stay within the guest checkout even when a directory is a
  symlink. Paired Files can open a read-only preview from the guest. Each byte window carries at
  most 96 KiB and binds to the same checkout and guest generation as metadata reads. Complete
  file reads carry a content digest. A peer with full access can edit and save existing text
  files up to 32 KiB in that guest. The editor binds its saves to the guest it opened and keeps
  unsaved edits when the file changed. Paired Source Control can stage, unstage and commit
  through that guest. It checks the index and branch before acting, and commits run the
  checkout's Git hooks inside the guest.
- A full grant can stage and unstage on a paired checkout using its current worktree
  generation. The paired stage and unstage
  replies include up to six status entries and the updated index fingerprint. Controllers can
  request a fresh status page to refresh their view. The paired Source Control pane shows
  status, diffs, history and whole-file staging controls. Full access can commit staged
  changes on that checkout. The host resolves Git's index path from the checkout,
  pins the observed index and branch state, holds Git's index lock during the
  commit, and runs the checkout's normal Git hooks. If the index or
  branch changed, refresh Source Control before committing again.
- A full grant can inspect a named Local or Worktree session's processes and metrics. On macOS
  and Linux, the provider includes the session's live Herdr terminal processes. It checks the
  session and checkout labels, local terminal address, generation and PID against Core and
  verifies from one OS row that the PID still belongs to an active Core PTY holder. Terminal
  rows expose a fingerprint of the observed executable, CPU and resident memory without
  arguments or paths. A metrics request samples on demand, and CPU deltas start over when
  the launch changes. Close terminal is the lifecycle action for these processes. The
  supervision stop and restart plans still require a supervision journal record. Host-wide
  inventory is private. SSH and Sandbox sessions require a provider on their execution host.
  Windows reports terminal process inventory unavailable.
- On a paired Local or Worktree checkout, the Files and Source Control panes query
  `dev.git.watch` for the current worktree generation. The host reads its existing watcher and
  returns only its identity, mode and revision. When either the identity or revision changes, the
  pane reloads from that checkout. The probe runs no Git status command, and the host applies
  the same full grant and checkout checks as a paired status read.
- Close terminal ends the selected terminal and its programs on the paired machine after
  confirmation. The owning runtime checks the full grant, terminal identity and generation.
  A terminal on an SSH machine behind the peer also requires that machine's full grant.
  The host uses Herdr Core to turn off recovery, end the process and remove the terminal.
  If the close reply is lost, the controller checks the session's terminal list before offering
  another action. New terminal opens a fresh shell on the selected host.
- Refusals keep their meaning: a revoked grant, no grant or a view grant asked to start work is
  `permission_denied` (not retryable); a machine that cannot be reached, is busy or whose app is
  closed ("Open Adea on …") is `remote_unavailable` (retryable). When the request went out and no
  usable answer came back, over a direct pairing or the account relay, a change is
  `remote_unavailable` and not retryable ("Check the session on … before retrying"), because the
  machine may have run it. A read (`isPeerDevRead`) stays retryable. This app keeps up to six
  requests open to one machine, over a direct pairing or the account relay alike, and leaves one of them for
  input and other requests while terminal reads wait (`packages/types/src/peer-dev-slots.ts`); the
  machine's listener holds eight per address. A request the machine refused as one too many ran
  nothing and is sealed again; its envelope is never posted twice.
- When a reachable Direct host has no Dev endpoint, the controller reports
  `capability_unavailable` with guidance to enable Dev Runtime or update Adea.
  The pairing remains reachable and the Dev list clears the cached capabilities
  when its refresh confirms the endpoint is unavailable. A sealed resource
  `not_found` reply still refers to the requested resource.
- On the machine, each admitted request is built into a fresh `DevCommand` in that machine's own
  scope (new request id and nonce, 30-second expiry, the registry's capabilities, a resource only
  for an operation that binds one) and dispatched through the authority's in-process lane, so scope
  admission, capability derivation and resource generation checks run as for its own window. The
  asking machine names nothing but the body and resource. Operations that change something are
  logged with the grant's label.
- Only a Dev session's terminals are reachable (`peerMaySee`, `isDevSession` in
  `dev-runtime/terminal/register.ts`): a terminal of this machine's person with no Dev session
  behind it (an SSH folder's shell, a standalone shell) is `not_found` to `peer.terminal.read` and
  `peer.terminal.write` (404) and to `dev.terminal.resize` and `dev.terminal.signal` (by body and
  resource), is left out of `dev.terminal.list`, and `dev.terminal.list` and `dev.terminal.create`
  refuse any `runtimeSessionId` that is not a Dev session. A `view` grant reads only: writes,
  creates, resizes and signals are refused before they reach the Dev Runtime.
- Terminals: `peer.terminal.read` returns output from a byte sequence (`PeerTerminalChunk`, up to
  96 KiB, waiting up to 1.5 s for output) and `peer.terminal.write` sends up to 16 KiB of input.
  The machine keeps one viewer and a 1 MiB window of output per asking machine and terminal
  (`dev-runtime/peer/terminal-pump.ts`); a sequence outside the window, or a new generation, starts
  a new viewer, which repaints the current screen first. A waiting read whose cursor is evicted
  also gets a fresh repaint, or an empty lost marker if that cursor is evicted again. A device that
  shows one terminal in two windows keeps the viewer each of them reads. Reads copy at
  most the requested response window. Each machine holds at most eight viewers (32 in all); a
  viewer nobody read for a minute is detached, and the terminal keeps running. At the limit, the
  longest unread viewer makes room once nobody has read it for four seconds. Input goes through
  the terminal's input authority and the session's checkpoint check, as local input does. Input
  waiting for a viewer to open is refused if that viewer is detached before it opens. When a read
  replaces the viewer instead, the input goes through the new one.
  While a machine holds viewers, the app checks every second that its grant in serve's store is
  still live; once it is not, its viewers are detached and their buffered output dropped at once,
  and a read waiting on them ends `lost` with no data.
- The window (`apps/web/src/lib/desktop-peer-router.ts`) routes each command by its scope: this
  app's scope goes to the shell as before; a scope a `live` machine answered with is wrapped as
  `dev.peer.exec` and answered under the caller's operation and request id; a scope a machine once
  answered with but whose grant is no longer live is `permission_denied`; any other scope is
  `identity_mismatch`, and nothing is sent for either. `dev.terminal.attach` and
  `dev.terminal.input` for a machine's terminal mint local stream grants in that machine's scope,
  whose sockets poll `peer.terminal.read` and send `peer.terminal.write`. A successful write
  must acknowledge the full input byte count. A missing or mismatched count closes the
  input stream and discards queued input without replaying the unconfirmed write.
  Output from a machine passes through `apps/web/src/lib/peer-terminal-filter.ts` before the
  pane sees it: OSC 0, 1, 2
  (titles), 4, 10, 11, 12 and their resets 104, 110, 111, 112 (colors) and 133 (prompt marks) are
  kept; every other OSC (52 clipboard, 8 hyperlinks, 7 cwd, notifications, private ones) and every
  DCS, APC, PM and SOS string, in ESC or UTF-8 C1 form, is replaced byte for byte with NUL, so
  frame sequences still count the machine's bytes. A sequence cut across reads is held until it
  can be decided, and frames stay contiguous. A lost desktop viewer is polled again from its last
  cursor with bounded backoff so the host can repaint. Its unfinished escape sequence is blanked
  before the repaint. Exited terminals close normally. The desktop verifies each reply's byte span
  before it advances its cursor and reports unconfirmed input without resending it.
- **Account machines.** The person's other machines on their Adea account are reached through the
  relay instead of a direct pairing. The window publishes its relay route per workspace while it
  drives the workspace's machines over the relay (`workspace-ui/src/account-peer-link.ts`), and its
  peer router adds those machines to `dev.peer.list` after the shell's, as `via: 'account'` with id
  `account:{runtime node id}`, `state` `reachable` (online) or `unreachable` (offline), and the
  `install` its runtime node registered (trust metadata `install` with its `softwareVersion`), when
  it registered one. Settings › Machines › Your machines shows a chip for each way a machine is
  reached (`SSH`, `Direct pair`, `Adea Connect`) and one for its install (`Adea Server v0.158.0`).
  Each online
  one is asked `peer.hello` (reused 30 seconds); one that answers with this app's own scope, or with
  the scope of a machine already listed through its direct pairing, is left out, and two that claim
  one scope are listed `unknown`. `dev.peer.projects`, `sessions`, `worktrees` and `exec` for an
  `account:` id, and every command in such a machine's scope, are answered by the router over the
  relay and never reach the shell. Each request is sealed by the window's approved relay session as
  a `device_request` whose signed header names `payloadSchemaVersion`
  `PEER_DEV_RELAY_SCHEMA_VERSION` (2) and lives at most two minutes; nothing is queued for an
  offline machine. On the machine, the relay client (`pi-device/relay-client.ts`) runs the account
  control gate first, then hands such an envelope to the app's Dev Runtime instead of the Pi host
  (it does not wait for the host to be ready); a view-only grant still reaches it, and a Pi
  command from a view grant is still refused. The app opens it with the same handler as the direct
  listener (`direct-dev.ts`), with the account grant store, grants kept by key
  (`key:{senderKeyId}`) and the schema version checked again once opened, and runs it in its own
  scope (`DevRuntimeHost.accountPeerDev`). A key with no grant there makes the gate ask that
  machine's person; until they answer, `peer.hello` is refused `CONTROL_GRANT_PENDING` and the
  machine is listed with `grant: 'pending'`. A machine whose Adea predates this answers 404, which
  reads as "Update Adea on {machine}". Refusals map as for direct machines
  (`packages/types/src/peer-dev-answer.ts`, shared by both routes).
- A machine renews its relay socket every three minutes. It says so when it connects
  (`x-adea-relay-handover: 1`, only while its last socket still works), and the relay then lets the
  last socket finish the requests it already carried: it gets nothing new and ends once they are
  answered or time out. Without the header the last socket ends at once and its open requests fail,
  since a machine that lost its connection answers none of them. Revoking the machine ends both. A
  machine that slept takes a new socket as soon as it wakes: the one from before may look open and
  carry nothing.
- The Dev sidebar lists each such machine's projects as rows named "{project} on {machine}" with the
  machine's host mark, and their live sessions as leaves; a machine with no project keeps a bare
  row. While a machine does not answer, its rows stay as it last listed them, and nothing else in the
  sidebar waits for it. An account machine still waiting for its person keeps a bare row named
  "{machine} · Approve on {machine}". Opening a session shows its terminals in a pane titled "{session} on {machine}". New session
  on such a row starts the session on the machine in the project's main checkout and opens its
  first terminal there. A `view` grant shows the terminals read-only.
- **Remote control of a session (adea#407).** The same route carries the control half of a
  session, for another machine's window and for the web and phone companion (`/dev`,
  `apps/web/src/lib/remote-dev.ts`). `dev.harness.runs` (read tier, filtered by machine like the
  other lists) returns each run's `pendingApprovals` from the host's live approval authority.
  `dev.session.answerHarnessApproval` and `dev.session.followUps` (operate tier) run through that
  authority and the session's follow-up queue unchanged. The answer must name the session, its
  generation, the run, the request and the effect digest it read. A follow-up must name the
  session generation and the queue version it read, and delivery is the queue's own one-at-a-time
  `deliver`. A moved session is `stale_generation` and a moved queue is `stale_version`, and
  neither is replayed. A new session is `dev.session.create` in a ready checkout, then
  `dev.session.launchDefault` with the machine's default harness in a terminal, fenced on the
  generation the create returned. The machine refuses three things even under a `full` grant.
  Octy's grant (`octy:{workspace}`) may not answer a permission prompt,
  because a person answers those. A follow-up may not carry `attachmentIds`, because attachments are uploads on the
  machine itself. A grant that was revoked or narrowed to `view` refuses the next request before
  the Dev Runtime sees it.
- A request may carry an `idempotencyKey` of 1–96 printable ASCII characters, which a follow-up
  change needs. The machine prefixes it with a digest of the grant's peer id
  (`peerIdempotencyKey`) before the Dev Runtime sees it, so one sender can never replay or collide
  with another sender's change. The window's peer router passes the key of its own command through
  when it fits, and leaves it out when it does not.
- **Review**: a session's conversation history, its push plan and push, and its pull or merge
  requests with their checks use the operations in `PEER_SESSION_REVIEW_OPERATIONS`. They need a
  `full` grant. Octy's grant is refused all of them, because a person reviews and publishes work.
  A checkout that overlaps the machine's private server data is refused with `path_denied`, and a
  reply over the peer envelope limit with `limit_exceeded`.
- In a browser, Dev lives inside **Machines**. `/machines` lists the account's machines and their
  active sessions, `/machines/{workspace}/{runtime node}` is one machine, `/machines/new` starts a
  session with an explicit machine, project or worktree and agent, and
  `/machines/{workspace}/{runtime node}/{session}` opens one session at full size. An old
  `/dev?workspace=…&machine=account:…&session=…` link goes to that page. Another query on `/dev`
  goes to `/machines`.
- A session page has **Terminal**, **Chat** and **Changes**. The terminal follows the session's own
  output by byte sequence (`peer.terminal.read`), so a lost connection reads on from the same place
  and never restarts the program. A gap or a changed terminal generation is shown, not guessed. It
  reads only while its tab is open and the page is visible, keeps 2,000 lines, and resizes the
  program only for a browser with a `full` grant. A paste of more than one line asks first.
- An offline machine, an ended session and a revoked grant are each said on the page. Nothing moves
  to another machine, and no terminal output or conversation is stored in the browser.
- **Alert me when a session needs me** asks for the browser's notification permission and keeps
  the choice in this browser only. While it is on, a hidden page reads every minute. When a session
  newly needs the person, it shows a notification with that session's link: "{session} on
  {machine} needs you", never the agent's words. The first read only remembers what already
  waits.

#### Approved roots

A remote directory is reachable only through a **root** a person approved on
a machine (`dev.machine.rootAdd`, stored canonically in the data directory).
The same containment and git-safety rules as local worktrees apply, with no
weaker mode:

- Every remote path is a root id plus a path relative to it. The path is
  resolved on the machine itself: `..` and absolute paths are `path_escape`;
  every component that exists must not be a symlink (`symlink_rejected`); the
  root is re-resolved on each use and must still be the directory that was
  approved (`identity_mismatch` when it was swapped). The whole filesystem
  cannot be a root.
- `dev.machine.fileList|fileRead|fileWrite` act only on paths proven that way.
  Core never receives a remote path that was not.
- `dev.machine.gitStatus|gitDiff` run git on the machine against the proven
  directory with hooks, fsmonitor, pagers, external diff and textconv off, and
  only when both the top level and the git directory lie inside the root
  (`gitdir_unproven` otherwise, e.g. a `.git` file pointing out of the root, a
  repository above the root; `not_git_repo` when there is none).
- A root reply carries `hostId` (`ssh:<machine>`), derived like its
  `runtimeSessionId` and never stored; older hosts leave it out.
- `dev.machine.terminalCreate` starts a terminal on the machine in a directory
  proven under a root; it is labelled with the root as its worktree and is
  adopted after an app restart for its own scope only.
- `dev.machine.harnesses` reports which of the known harnesses
  (`HARNESS_FAMILIES` in `herdr-core/machines.ts`) Adea finds on a machine, on its PATH and in the
  places such tools install to. `dev.machine.harnessLaunch` starts one of those
  families in a remote terminal under a root. The program is the path Adea
  found on that machine; a caller names a family, never a program or an
  argument (`invalid_state` for an unknown family, `capability_unavailable`
  when it is not installed there). No provider key is sent to a machine: the
  harness uses that machine's own login. The terminal carries no HarnessRun
  record yet; its state is what the program reports over OSC 7501. When the
  harness ends the terminal ends (a plain remote shell is replaced, a harness
  is not).
- Stated limit: the check and the use are separate remote calls, so a process
  on that machine that swaps a directory for a link between them can still win
  that race. Locally the worktree service holds file descriptors; over ssh
  there is nothing to hold.

### Local stack supervision

The desktop shell is the one supervisor for the bundled local stack (M10
#185). Every component in the manifest runs under the lifecycle below; M12
adapters never supervise their own processes and M12 adds no second supervisor. The
bundled **component manifest** records, per component, the exact product
version, platform/architecture, artifact digest and signature, app-version
compatibility window, install and data locations, install kind, startup
phase, declared dependencies, health probe, registration protocol, explicit
rollback target, and required/optional flag. The install kind fixes how the
install label resolves: `bundled` labels are bundle-relative and the
packaging lane proves containment + existence + digest against the running
`.app` before the manifest is composed (a failed resolution fails the boot —
the manifest never describes an artifact the bundle does not contain), while
a `managed-data-dir` label is data-dir-relative under the owner-only data
root and resolves with truthful-absence semantics: the artifact is installed
at runtime by its owning lifecycle and may legitimately be absent before the
first ensure — absence is a typed resolution state, never a boot failure and
never fabricated as present. Its
strict decoder returns
`unsupported_version`/`corrupt_state` instead of guessing; optional
components never gate baseline readiness; incompatible platform, arch, or
version-window combinations fail before execution with an actionable reason;
startup order is sequential by declared phase with dependency refinement, and
a dependency cycle is `invalid_state`.

The process adapter observes Windows identity from one `Win32_Process` CIM
row using the system Windows PowerShell executable without profiles. The
validated PID, UTC creation-time ticks and full executable path form the
identity; Windows process-group membership is not invented. The query has a
two-second timeout and bounded output. Only a successful query with no row
counts as absence. Query failure, missing identity fields or malformed output
raises an error, preserving the launch record instead of declaring an exit
and spawning a duplicate. POSIX observation remains `ps`-based. Scripted
Windows OS seams exercise the actual adapter and supervisor in
`apps/desktop/tests/supervision-windows-identity.test.ts`; these cloud checks
do not substitute for native Windows install, launch and teardown qualification.

Supervision rules:

- every start creates a launch record (`processRecordId`, PID start identity,
  executable identity, process group, generation) and is idempotent by key;
- a destructive action rechecks the launch identity immediately before every
  signal. A reused PID or replaced executable is never signalled — the
  supervisor reports `ownership_unproven` and leaves the unrelated process
  running (TM-004);
- a signal is never treated as an exit. Stop and restart wait for OBSERVED
  termination — the PID holds nothing, or holds an identity that no longer
  matches the launch record on start identity, executable identity, and (when
  observable) process group — inside a bounded window with SIGTERM→SIGKILL
  escalation. A stop that stays unconfirmed returns `stop_unconfirmed`, keeps
  the launch record, holds the component in `stopping`, and refuses to start a
  replacement; a later real exit event or operator retry reconciles truth. A
  supervisor restart that finds a persisted launch unadoptable journals the
  exit (`expected`, not a crash) so no launch record dangles adoptable
  forever, and never clobbers a launch it already owns;
- readiness derives health from the probe window at decision time — baseline
  readiness and snapshots compute current health, never a stored heartbeat
  flag;
- an unexpected exit counts against the crash-loop window: 5 failures in
  10 minutes stop automatic restarts and surface `crash_loop`; only an
  explicit operator restart clears it, and the verdict survives app restarts
  through the durable launch/exit records;
- health is orthogonal to state: probe heartbeat default 15 seconds, degraded
  at two missed intervals, unhealthy at `unhealthyAfterMs` (default
  45 seconds); an unresponsive owned process is signalled and recycled as a
  counted failure;
- a component starts only when its required dependencies are running and
  healthy; readiness of required components is the baseline — optional
  components (Cortana) may fail or be removed without breaking it;
- the registration protocol handshake chooses exactly `adopt`,
  `drain_upgrade` (same major version drift; current sessions are retained
  until detached), or `incompatible`; there is no PID/port adoption
  fallback;
- launch/exit records persist owner-only under the supervisor's data
  location; corrupt or torn lines are quarantined with raw bytes retained,
  retention is bounded, and rollback/upgrade never deletes component data
  locations;
- every spawn, signal, exit, adoption, drain, and crash-loop decision appends
  to a bounded secret-free audit ring; the snapshot exposes exact packaged
  versions and digests for diagnostics;
- the engine's exit/unhealthy observations also surface as a LIVE typed
  shell-event surface (`supervision.componentEvent` on the shell event bus,
  the same path `git.statusInvalidated` rides): a supervised component's
  crash (`exit`, `expected: false`), restart (`start` with its cause),
  operator/upgrade stop, unresponsive recycle (`unhealthy`), and crash-loop
  verdict (`crash_loop`) are observable by consumers without polling. Every
  payload is engine-authored and secret-free (component id, generation, PID,
  ISO time, bounded detail, coalescing counter). The live surface is bounded
  against crash storms — the durable journal and audit ring are not: per
  component AND kind, at most 5 emissions per sliding 60 seconds
  (`SUPERVISION_EVENT_WINDOW_MS`/`SUPERVISION_EVENT_MAX_PER_KIND`); beyond
  that, events are coalesced (dropped from the bus, counted, and surfaced as
  `suppressed` on that component and kind's next emitted event, so a
  consumer reconciles from the snapshot and journal). The numbers align with
  the restart policy (5 failures / 10 minutes bounds an episode to 5 exits +
  5 replacement starts), so an engine-native crash storm is never coalesced
  while anything faster than the policy cannot flood the stream. The
  composition attaches the sink to the held engine right after every
  recomposition, strictly before the boot steps run any engine action;
- a component child's environment starts from a positive allowlist of host
  keys plus the packaging lane's declared additions — the shell process's
  whole environment is never inherited, so an injected or secret-shaped
  variable cannot smuggle itself into a supervised process — and the
  resolved argv array is handed to the OS verbatim, never as interpolated
  shell text;
- an update rollback is executed, not only planned: the failed artifact is
  quarantined with its raw bytes retained, the explicit staged previous
  install is restored to the bundle location only after it proves complete,
  a missing previous install refuses the rollback (never an implicit one),
  and a refused or failed rollback leaves the install layout unchanged;
  component data locations are never read, moved, or deleted.

This paragraph is pinned by `apps/desktop/tests/supervision-manifest.test.ts`,
`apps/desktop/tests/supervision-supervisor.test.ts` (including the live-event
emission and crash-storm bound tests),
`apps/desktop/tests/supervision-records.test.ts`,
`apps/desktop/tests/supervision-env-contract.test.ts`,
`apps/desktop/tests/supervision-failure-injection.test.ts`,
`apps/desktop/tests/dev-runtime-vault-key-roles.test.ts`,
`apps/desktop/tests/shell-injection-adversarial.test.ts`, and
`apps/desktop/tests/desktop-updates.test.ts`; the packaged supervision
smoke's proofs 5 and 6 prove the same bound on real processes.

The one-supervisor wiring is the packaged shell entry's: it loads the bundled
component manifest at boot (strict packaging-lane resolution over the running
`.app`, never a hand-written copy) and composes the engine in through the
composition root's `componentManifest` input, so the shipped shell — not only
the packaged evidence lane — constructs and holds the one supervision engine
(the "Host provider policy (M12 #424)" composition bullet pins the degraded
contract when the manifest is absent). The wiring is pinned by
`apps/desktop/tests/dev-runtime-composition.test.ts` (fixture-bundle boot,
absent-manifest truthfulness, fail-closed install-resolution failures).

The boot reconciles. After the composition holds the engine, the shell entry
reconciles the durable launch journal (`reconcileSupervisionAtBoot` in
`apps/desktop/shell/src/bun/boot-supervision.ts`, serialized across
recompositions): a component launch persisted by a previous app run is ADOPTED
through the full ownership re-proof — PID start identity, executable
identity, and the observable process group, never clobbering a launch the
engine already owns — or journaled as an unadoptable expected exit so no
launch record dangles adoptable forever. The boot step reports its outcome
from durable facts only (the engine's adoption audit joined against the
journal), never throws, and a composition without an engine (no component
manifest, or no verified scope yet) reconciles nothing. Pinned by
`apps/desktop/tests/supervision-boot-reconcile.test.ts` (adopt, unadoptable,
already-owned skip, no-manifest no-op, failure containment) and by the
packaged supervision smoke's proof 4 on real processes.

### Shell integration and input

Wrapper files are content addressed and owner-only. Commands are argv arrays,
never interpolated shell text. Environment starts from a positive allowlist,
then explicit reviewed project additions. Credential values never enter logs or
client DTOs.

OSC 133/7 are accepted as shell protocol observations only through an
Adea-installed authenticated wrapper. Wrapper authentication binds session,
terminal, generation, nonce, event kind, and payload digest. An OSC 52 write
reaches the clipboard and a read is never answered. Titles, links,
notifications, and cwd URLs are sanitized and bounded.

The terminal pane presents shell-integration truthfully across two separated
evidence channels ("Terminal pane experience"): host-declared wrapper features
and MAC-verified observations prove the authenticated channel — command
blocks, exit codes, and cwd labels render only on it — while standard
unauthenticated OSC 133/7 markers parsed from the display stream are tracked
as their own evidence and never upgrade the presentation. A shell without the
hook degrades to a typed `unavailable` status with its reason, never a silent
blank. The pane's interaction features are permissioned or locally scoped:
selection and copy run through the host's permissioned clipboard seam (#471
substrate) where denial is a typed outcome that degrades the affordance in
place; the search bar is a real in-pane surface with next/previous stepping
and a live match count (no window prompts); links open only through the
consented open path; multiline paste uses bracketed paste, with confirmation
reserved for massive or control-character pastes; off macOS, plain `Ctrl+V`
yields to the browser's paste event so plain text pastes through bracketed
paste (covering Linux/Windows `Ctrl+V` and Omarchy's `Super+V`), while a
media-only or empty clipboard still delivers raw `0x16` to the PTY. If no
paste arrives, releasing V or starting the next input delivers that byte
before the next key. Blur cancels it. Explicit raw mode and non-agent TUIs
keep Ctrl+V as a program key regardless of the clipboard. IME
composition and TUI raw-mode key routing keep
full-screen applications in control of every key, with the pane intercepting
only its own explicit shortcuts. Fallback shell selection is typed and
confirmed: a missing or unusable `$SHELL` offers the host's advertised
profiles as an explicit choice — a fallback is never spawned silently, and a
profile without an installed wrapper is honestly marked as running without
shell integration. Pinned by `packages/dev-view/tests/terminal-pane-experience.test.ts`
and `packages/dev-view/tests/terminal-shell-events.test.ts`.

`TerminalInputAuthority` admits one source (`terminal_user`, `chat_user`,
`prompt_delivery`, `browser_takeover`) for one generation. Admission is repeated
after asynchronous yield and before each chunk, so a partial paste cannot cross
an ownership change.

Per-worktree shell history uses relative identifiers under the owner-only
runtime root. Persisted absolute history directories are never deletion
authority. Resolve and revalidate containment/file identity immediately before
history deletion.

Device inventory and harness preference rows use the published `ListRowControl`
composition; harness and activity state labels and dots use `StatusChip`. Device actions,
canonical run facts, preference resolution, and state-to-tone mapping stay in
Dev Runtime adapters.

The right utility pane uses one `SharedDevUtilityHost` in Dev, Chat, and
Virtual. Its rail, heading actions, resize surface, and lazy pane renderers
share the same component and shell-owned context; Dev does not retain a
separate copy of the right utility frame. Closing the panel returns focus to
the corresponding global toolbar opener in every view.

### Terminal UX

The terminal ships a styled default profile using theme tokens for font,
cursor, padding, opacity, and colors; a "system terminal" opt-out leaves the
host terminal untouched.

The mounted terminal surface uses the full width of its split-layout pane;
the surface wrapper adds no horizontal inset around xterm. In the Adea view xterm
itself takes an 8px start inset so a block's status stripe sits beside the
text rather than on its first column.

The mounted xterm renderer reads the canonical `--terminal-*` roles, including
all sixteen ANSI slots, from its surface. Palette changes update the existing
renderer and search decorations without reattaching its stream or replacing
its output, selection, focus, or editor draft. A bounded ancestor-attribute
observer batches updates into one animation frame and disconnects on disposal.
The same surface projects the shared Code font family and computed size into
xterm. A selected optional web font finishes loading before xterm measures its
characters and refits the existing pane; if that changes its measured columns
or rows, the pane sends the new dimensions through the same generation-bound
`dev.terminal.resize` path used for surface resizes (and only when resize/manage
is enabled). A surface resize (a split drag, a window resize) refits at most
once per animation frame and sends the PTY its new size once the size has held
for 100 ms, so full-screen programs do not redraw at every intermediate size.
xterm can measure its cell again after a fit with no surface resize (its own
re-measure after a resize, a device pixel ratio change, the WebGL renderer
taking over, a face the canvas only reached later): after each draw the pane
compares the cell with the one the last fit counted with and refits when it
moved, so the grid never keeps a column count for an older cell. A pane that
opened before resize/manage was enabled reports its size once it is.
Failed font loads retain the declared system fallback. Replacing
a font choice or disposing the pane invalidates pending font completions.
Typography updates preserve the stream, output, selection, focus, and editor
draft.

Links in a terminal (detected URLs and OSC 8 hyperlinks) open only through the
host's consented external-open seam: on the desktop the Dev workspace passes
the shell's external-link handoff down to every runtime terminal, and only
`http` and `https` links are offered. A host without the seam (the web lane)
reports the link as not opened; the pane never opens a URL on its own
authority.

A runtime terminal pane keeps the terminal it shows across a capability
re-read: revalidating the same scope keeps the last snapshot on screen, and a
ready, loading, ready flip for the same scope, session, worktree and terminal
neither returns the pane to "Connecting…" nor resolves and attaches again. The
host's shell profiles are read once per runtime and scope and shared by every
pane for five minutes; an empty answer (a failed or refused read) is not kept.

The terminal pane downloads only its base terminal (xterm, fit, web links)
when it opens; the WebGL renderer and the search addon are separate on-demand
chunks. The pane starts its stream, takes output and input, and draws with the
DOM renderer before any addon request settles, then fetches WebGL once the
terminal is open and attached. The reported renderer is the one drawing: it
reads DOM until the WebGL addon is active. A failed import, an addon that
cannot activate, or WebGL context loss beyond the recovery budget leaves the
DOM renderer in place (each recovery attaches a fresh addon that is itself
watched for context loss), and an unmount during the download attaches
nothing to the disposed terminal. The search addon is fetched the first time
search opens. The pane reports only its latest search inputs and the addon
applies them when it lands, so typing and closing while the chunk downloads
never replays stale queries or leaves decorations behind. A failed search
import reads "Search unavailable" in the bar, leaves the terminal untouched,
and the next query change or reopen retries. The client bundle gate pins both
chunks as the terminal pane's only dynamic edges and fails if either is
reachable from startup or from the terminal route's static closure.

In the Adea view a command input under the terminal drafts the next command
(multiline, history, suggestions; Enter sends it, and a multiline paste stays in
the input for review). Shell (PS1) has no input under the terminal: typing goes
straight to the shell. Raw keys, a choice in the toolbar's Customize menu, hides
the input in the Adea view too, and a full-screen program always gets every key.

When trusted wrapper hooks prove command boundaries (authenticated OSC 133/7),
prompt blocks show the command, cwd, duration, and exit code; a block can be
copied or exported locally. Command boundaries are never inferred from
unauthenticated screen text. Cloud/share links for terminal output are out of
M12 scope until a redaction/expiry policy exists.

Terminal splits use the shared layout tree. Closing a split never deletes its
worktree; closing a pane whose terminal has an active process requires
confirmation.

#### Login shell and the authenticated wrapper

A terminal created without a `shellProfileId` starts the account's login shell:
the shell the user record names (getpwuid), then `$SHELL`. `dev.terminal.shellProfiles`
lists it first with `login: true`, followed by every other usable shell from
`/etc/shells` and the usual Homebrew and system paths; `sh` stand-ins are left
out and two paths to the same file appear once. Each profile says whether Adea's
wrapper runs in it (`integration`).

zsh, bash and fish start with Adea's wrapper, installed content addressed and
owner-only under the runtime root. The wrapper never edits a startup file: zsh
gets `ZDOTDIR` pointed at the wrapper, bash `--init-file`, fish `--init-command`,
and the wrapper sources the user's own files in the order the shell itself would
(including a `ZDOTDIR` the user's `.zshenv` moves), then hands `ZDOTDIR` back.
No `ADEA_` variable reaches the programs the shell runs.

Each wrapper event (`ESC ] 6973 ; key ; counter ; kind ; payload BEL`) carries the
terminal's key, an HMAC of a host secret and the terminal id, which the shell
reads from an owner-only file into an unexported variable, and a counter that
must move forward. The host filters every read stream: it removes every OSC 6973
and 6974 sequence, and re-emits each event whose key and counter verify as
`ESC ] 6974 ; kind ; payload BEL` at the same place in the stream. The key binds
terminal and session; the counter is the nonce; kind and payload travel only
inside the PTY toward the host, which no program the shell runs can read. The
renderer treats 6974 as the authenticated channel because nothing else can reach
it. Kinds: `S` (shell and prompt mode), `A` (prompt), `C` (command line), `D`
(exit code), `P` (cwd), `G` (git branch), `N` (the Node.js version on PATH,
sent only when PATH changes). A bare repository reports its branch name only:
the status, diff and pull request lookups never run with its settings.
`C` carries at most the first 2000 characters of a command. The hooks run without the person's
shell options and aliases. bash 4.4 and later tells a command's start from `PS0`, older ones from a
`DEBUG` trap. Before `D` the wrapper leaves the alternate screen and turns off the mouse, focus,
theme and synchronized-output modes: a killed program leaves them on, and Core keeps them.

Core repaints only the screen when a viewer attaches, so the host keeps each
terminal's last `S`, `P`, `G`, `N` (and prompt context) and sends them first on
every read stream, held until Core's repaint and sent right ahead of it, so a pane
never draws the command input over a full-screen program. A wrapped shell reports them at its first prompt, usually
before any viewer has attached, so `dev.terminal.create` seeds them: `S` from the
shell kind and prompt mode it launched, `P` from the worktree root, and `G` from
the branch the root's `HEAD` names (read from the file; no git process runs). The
shell's own reports replace the seed.

The host also replays a command still running (`C`). Its end can pass while no pane reads the
terminal, so on attach the command counts as over when Core reports the shell itself in the
foreground (more than a second after the start; never for a sandbox pane, whose foreground
is always `sbx`). A fresh process in a kept terminal starts from the seed again.

In a Jujutsu repository the prompt runs `jj` for the bookmark and change id only
where the repository stores no settings of its own: jj loads
`.jj/repo/config.toml` and `.jj/workspace-config.toml` (or moves them into the
person's settings) and has no option to ignore them. A second workspace's
`.jj/repo` file is followed to the repository it names. One `config.toml` does
not count: the one jj before 0.38 writes itself, holding exactly its optional
`#:schema` line, `[revset-aliases]` and `"trunk()" = "<branch>@<remote>"` (both
names of letters, digits and `._/-`). A link there counts as that file only when
it names `jj/repos/<id>/config.toml` in the person's settings folder, where jj
0.38 and later moves it, and the content is the same. With any other settings
file, or a layout that is not recognised, the chip says `jj`.

#### Adea and Shell (PS1)

A device preference picks the view new terminals start in, Adea by default. A
terminal keeps the view its shell started in, also after an app restart, because
the wrapper clears the prompt (or leaves it) at that start. The Adea view is laid out
like a coding agent's CLI: no top bar, output flowing from the top of the grid
until it fills and then scrolling, a fixed input at the bottom, and the bottom
toolbar under it. When a CLI agent runs, its own input replaces Adea's and the
toolbar stays in place. The wrapper clears the shell's prompt
(`promptMode: 'adea'` on `dev.terminal.create`) and the pane draws:

- **Blocks in the grid.** xterm markers pin each prompt, command and exit to its
  buffer line; a decoration under the text marks each block with a status stripe
  (running, success, failure). Hovering a block shows its status and actions:
  copy command, copy output, share (copies the block as Markdown; no link leaves
  the device), and put the command back in the input. A click selects a block,
  Cmd+Up/Down (Ctrl+Shift+Up/Down elsewhere) moves between blocks, and Cmd+C
  with no text selection copies the selected block. The block keys work from the
  command input too: the block's command and outcome are announced, its actions
  show, and Escape clears the selection. A block whose first line
  scrolled away keeps a sticky header.
- **Keyboard and screen reader.** Tab belongs to the shell and to completion, so
  Ctrl+Shift+M leaves the terminal for the toolbar (listed in the session tips and
  in Settings › Shortcuts). Find takes the focus when it opens, and Escape closes it.
  Settings › Appearance › Terminal › Screen reader (off by default, per device)
  turns on xterm's text copy of the output, which it reads out as it arrives.
- **Command input.** Fixed above the toolbar: an input with a
  ghost suggestion from history (Tab or Right accepts it), Tab completion for
  commands, subcommands, words from history and paths, and history on Up and
  Down. Paths come from `dev.terminal.pathComplete`, which lists names (and
  whether each is a folder) from the shell's last verified cwd; a terminal on an
  added machine completes no paths.
  The ghost suggestion's history is the project's: every terminal of the project
  adds the commands it runs to one newest-first list kept on the device (200
  commands, 50 projects), so a new terminal suggests what an earlier one ran.
  Ctrl+C clears the input, or interrupts on an empty one. With the wrapper live
  and nothing running, the input is the only input: the pane opens on it, a
  click on the output focuses it (a drag that selects text keeps the grid), and
  typing or editing keys in the grid move to it, so nothing reaches the shell's
  own (blank) prompt line. A pane that attached to a shell already at its prompt
  has no prompt mark yet and counts as idle. While a command runs the input keeps its place
  (so the grid never resizes between commands) but takes no typing: focus moves
  to the terminal and every key goes to the program. A CLI agent or a
  full-screen program removes the input, since it draws its own. The grid shows
  no cursor while the input has focus.
- **Bottom toolbar.** Every Adea-view terminal has one row under it. By
  default the left side has a logo (the running CLI agent's harness mark, with a
  dot for the state it reports, or a terminal icon when no agent runs), Attach
  files and Voice input, and the right side has the working directory, the git
  branch and a settings button that opens the toolbar settings. The agent is
  detected from the command line the wrapper reported, or named by the host for
  a harness terminal. Settings › Terminal adds the other chips (elapsed time of
  the running command, Compose prompt, Interrupt, Node.js version), removes,
  orders and moves any chip between sides, and restores the default. Voice input
  uses the desktop's dictation; Attach files opens the native file picker
  (`desktop_file_pick`: files only, several at once, names never read) and
  writes the picked paths as shell words. At the ADEA prompt their text goes into
  the command input; otherwise it goes to the terminal as one paste without
  Enter. Each shows only where the host has it.
- **Launch menu.** The terminal icon opens a menu that lists this machine's CLI
  agents (`dev.harness.inventory`, one row per eligible family with a known
  command) and starts the chosen one through the host (`dev.session.launchHarness`
  with `attachTerminal`), so the launch is a recorded run whose conversation can
  be resumed. It takes this pane when its shell is idle at the prompt, otherwise a
  new pane, and starts at the worktree's root. Where the host cannot launch it (a
  sandbox guest, or an agent it does not have installed) its command is typed at
  the prompt instead and records no run. When the pane's agent has ended, "Start
  <agent> again" is on top: it reopens that run's conversation, or starts a fresh
  one when the host cannot. Below them, "New terminal with" lists each advertised
  shell (see the shell choice below).

Shell (PS1) is a plain terminal with the user's own prompt and line editor:
no command input, no toolbar, no top bar. In the Adea view, the command input
belongs to a shell the wrapper reports, because that is the only state in which
typing is routed to it. A shell without the wrapper, and a terminal that runs a
program instead of a shell (an agent the host started as its program), show the
plain terminal and keep the grid as their input, so a program's own question —
a trust confirmation, a password, a full-screen TUI — always has the keys. A
separate agent mode with a combined agent and terminal view is not part of
this terminal.

Settings › Terminal holds the default shell (the login shell unless another is
chosen), the view, and appearance: font family and size (the app's Code font
when unset), line height, cursor style and blink, and block style. Nothing there
writes to a shell startup file.

#### Empty center view

Every circumstance in which a center pane cannot show a live terminal renders
through one composed view (`DevEmptyView`, built on the shared `EmptyState`):
a glyph, a title, a description and up to two actions, all chosen by the
circumstance. The circumstances are `no-runtime`, `no-project` ("Select a
project", with Add project), `no-worktree`, `no-terminal` and `machine-offline`
(the terminal home, with New terminal), and the two outcomes of closing the
last pane, `terminal-freed` and `terminal-kept`. A new circumstance adds a row
to the copy table; the center never grows a second empty-state shape.

The three terminal circumstances (`no-terminal`, `terminal-freed`,
`terminal-kept`) are the terminal home: the ADEA name at display size over a
large terminal glyph, a one-line description ("No terminal open. Start a new
session.", with what the close did when one just happened), the actions, and
the shortcuts worth knowing from an empty pane (search, new worktree, sidebar,
moving panes, settings), drawn from the shortcut registry so a moved chord shows
its new keys.

A session keeps at least one terminal. Its last terminal pane has no close:
Close Pane is disabled there with "Close the session to end its last
terminal", ⌘W does nothing, and Close all panes keeps the focused terminal
(or the first). Ending that terminal means closing the session. The
`terminal-freed` and `terminal-kept` outcomes remain for a layout that ends
with no terminal pane (only editor panes closed onto the placeholder): when the
runtime instance was ended (`dev.terminal.terminate`) the view says the
terminal was closed and no longer uses memory (`terminal-freed`); when the
renderer-only close left the instance running (no `dev.terminal.manage`) it
says so (`terminal-kept`). New terminal starts a fresh instance for the
selected session.

A terminal whose process exits on its own (`exit`, Ctrl+D, a harness run as the
terminal's program quitting) shows no ended screen. With
`dev.terminal.manage`, the session's last terminal pane gets a fresh default
shell in its place; a terminal beside other terminal panes closes its pane. The
replacement is declined while the session is not the one on show or has ended
(completed, failed, cancelled, archived), and after three shells in ten seconds
(a shell that exits at once), when the pane says "This terminal has ended."
Without `dev.terminal.manage` the pane says so too. A create the runtime refuses
is shown as an error toast carrying the runtime's reason, never only announced.
`dev.session.create`, `dev.terminal.create`, and a harness launch refuse a
worktree whose root no longer exists on disk with `not_found` ("Project folder
is missing: <path>") before a session is recorded or Core is asked to spawn
there; the git operations refuse with the same words. A harness launch, resume, or ACP connect
also re-validates the root bookmark of the worktree's repository and refuses
with `unauthorized_root` when the access was revoked ("Folder access was
removed: <path>") or the root was swapped for a symlink or another folder
("Project folder was replaced: <path>"); a managed bare clone has no bookmark.

A terminal pane is renamed by double-clicking its title, with Rename pane in
the title's context menu, or from the keyboard with the "Rename the focused
pane" shortcut (`dev.rename-pane`). The name is the leaf's optional `title` in the
device-local layout (at most 80 characters; an empty name gives back
"Terminal"). Session tabs and session rows rename their session (or worktree
title) the same way: double-click, or Rename in their context menu.

New session (the project's "+", the tab strip's "+", the empty center's
action) opens the created session as a terminal running the default harness,
whatever the Session UI default is. Opening a project that has a repository
and no live session (picking it, or adding it through any Add project entry)
starts that first session the same way.

#### Shell choice

The pane has no header. The connection state stays available to assistive
technology and shows over the grid only when it needs attention; copy is the
platform shortcut (Cmd+C, Ctrl+Shift+C elsewhere) and each block's hover
actions. Every shell offered is a host-advertised `ShellProfile`, and a block or
exit code still appears only from authenticated shell observations.

- **Shell menu.** The launch menu's lower group marks the shell the terminal in
  this pane was started with (`TerminalRecord.shellProfileId`) and lists "New terminal with" each
  advertised profile, which creates a runtime terminal with that
  `shellProfileId` (needs `dev.terminal.manage`) and opens it in a split beside
  the focused pane. Each shell is one line; its star makes it the default for new
  terminals on this device without opening one. A terminal that is already running keeps its shell.
- **Create races.** One "New terminal with" create runs at a time; a second pick
  while it is in flight is ignored. After the create resolves, the pane is bound
  only if the same session is still selected and the center still has room under
  the pane limit (the terminal home's action also needs its placeholder to
  still exist). Otherwise the new terminal is ended with `dev.terminal.terminate`
  instead of being left running without a pane, and the announcement says so; if
  it cannot be ended, the announcement says it is still running.
- **Host.** `dev.terminal.create` honours `shellProfileId`: an advertised id
  starts that profile, omitting it starts the host default (the first
  advertised profile), and an id the host does not advertise is refused with
  `not_found`; the host never falls back to another shell for an explicit
  request. The record carries the profile id the terminal started with.
- **Default shell.** The new-terminal action in the terminal home uses the saved
  device default only while the host still advertises it; otherwise the host
  default starts. It is a device default, not a workspace setting; per-workspace
  overrides are a later extension of the same preference.
- **Preferences.** The view, appearance, default shell and toolbar layout are
  device-local (`localStorage`, tolerant of damaged or blocked storage) and
  shared by every terminal pane on the device.
- **Unusable shell.** When the preferred `$SHELL` is missing the typed fallback
  chooser still appears and nothing starts until the user confirms a shell.

Warp's command-block implementation is AGPL and remains a prohibited source:
the block UI is implemented independently against the external OSC 133/7
protocol, with no copied hook names, DCS identifiers, payload schemas, parser
structure, fixtures, or UI strings.

## Project registry and scanner

A project binding expresses local intent/defaults for one cloud project; a repo
is an authorized source; a worktree is one checkout; a session binds execution.
None is an alias for another. The register has no project groups and no
project order: the cloud project record owns name, order, and grouping, and
the desktop binds local repositories to it by cloud project id. Project
collapse is `packages/state` UI state (`collapsedProjectIds`), not a host
command; Dev, Chat and Virtual render the same cloud project ids, so they
share that one collapse set.

The add surface is one palette, **Add project** (`ProjectPicker`,
`packages/dev-view/src/sidebar/project-picker.tsx`), opened from the Dev
sidebar. It also adds code to a project that has no folder on this device
("Add code to {project}"). Its sources are:

- **New project**: `dev.project.createNew` starts a Git repository named after
  the project on the host.
- **Local folder**: `dev.project.browse` lists folder names for a typed path.
  Folders this device already authorized are offered first, then folders found
  under home and the usual code folders. A folder is added with
  `dev.project.authorizeRoot`, then `dev.project.import` with
  `{ projectId, rootBookmarkId }`.
- **GitHub repository** and **GitLab repository**: `dev.github.repositories` or
  `dev.gitlab.repositories` lists the signed-in account's repositories in a
  bounded, client-filtered list. A pick is a **managed** `dev.project.clone`
  whose body carries only redacted remote parts, never a raw URL and never
  credential material. The host re-proves every admission at clone time as the
  clone contract below requires.
- **Git URL**: a managed clone from any Git host.
- **On {machine}**: a folder on another of the person's machines. There the
  palette offers only that machine's folders; cloning and New project stay on
  this computer.

The client mints the project id, so the cloud project's create and the local
bind run side by side (the register never mints one), and the cloud project is
created with `sourceKind` `repository`. When the workspace service cannot create
the project, the source is still added on this device. The palette closes as
soon as a source is picked and the sidebar shows the project while it is added;
a failure is reported there. For a folder on another machine that runs Adea the
project is created first, and the palette stays open until the folder is added
and shows a failure itself. Opening and closing the palette imports nothing.

A folder that a project the workspace no longer lists still holds is released
and authorized again for the new project. A folder that a listed project holds
is refused.

On desktop hosts the palette can fill its path from the shell's native folder
picker (`desktop_folder_pick`; directory-only, single selection, `[]`/refusal
when the user cancels). The chosen path is still proven by
`dev.project.authorizeRoot`, so the picker never widens authorization, and the
typed path remains on hosts without a picker.

Scanner defaults:

- parse declared workspaces/config rather than every `package.json`;
- honor `.gitignore` and prune `.git`, dependency, build, cache, coverage, and
  binary/vendor directories before descent;
- do not follow symlinks;
- maximum depth 16, examined entries 100,000, discovered packages 10,000,
  manifest bytes 2 MiB/file, elapsed 10 seconds per root;
- cancellation check at least every 100 entries;
- return partial results with `budget_exhausted`, never silent truncation;
- cache by bookmark identity plus manifest/ignore fingerprints;
- recommendations are previews; scanning never executes install/bootstrap.

Watchers coalesce bursts for 500 ms, prioritize
visible rows, and degrade to explicit refresh plus a 60-second minimum
fingerprint interval. There is no steady per-row subprocess polling.

The scan is providerized as `dev.project.scan` (#398): the canonical root
comes only from the bookmark's fail-closed recheck — the command names a
`rootBookmarkId`, never a path. Results are cached by bookmark identity plus
the manifest/ignore fingerprint; `force: true` rescans, and a changed
fingerprint invalidates the cache. Pagination rides an opaque cursor that
binds the cached fingerprint, so a scan that changed under a paginated client
refuses with `stale_version` instead of mixing pages from two scans. Budget
exhaustion and cancellation return a **successful partial page** whose
`partial: true` and `diagnostics` (`budget_exhausted`, `cancelled`,
`malformed_manifest:<path>`, `missing_workspace_member:<path>`,
`gitignore_negation_unsupported:<dir>`) carry the reason — never a silent
truncation and never a failed command for a successful partial scan. The
scanner parses declared workspaces (`workspaces` in `package.json`,
`pnpm-workspace.yaml`, `[workspace]` in `Cargo.toml`, `[tool.uv.workspace]` in
`pyproject.toml`) rather than assuming every `package.json` is a project,
never follows symlinks, treats a `[workspace]`-only root as a non-package, and
reports malformed manifests as per-entry diagnostics with fallback names.
Import/create/scan replies decode through strict provider-owned decoders
(`Project`, `ProjectScanPage`); a success DTO without its decoder
still fails closed. No client surface calls the scan: the Add project palette
imports the folder itself. The register's bookmark-binding check is
authoritative for duplicates. The sidebar's session rows render the canonical `RuntimeSession` lifecycle from the register
(states outside the historical `active`/`ready`/`archived` set render a
neutral dot with their own accessible name, never a coerced state).

### Clone sources (`dev.project.clone`)

`dev.project.clone { projectId, mode?: 'checkout' | 'managed', remote:
RedactedRemoteInput, credentialRefId?, destinationBookmarkId?, defaultBaseRef? }`
is one operation with two modes. The remote always arrives as redacted parts
(never a raw URL body) and the host rebuilds the URL from them (`github` and
`gitlab` are always https; an `other` host may carry its own `ssh://` scheme,
or `file://` behind the test flag below). The envelope carries no resource (a
binding refuses with `identity_mismatch`), it requires `dev.project.manage`
and `dev.repo.manage`, and the cloud `projectId` must be an unbound lowercase
UUID (`identity_mismatch`, checked again under the binding write). The reply
is the strict `Project`.

- **`checkout` (the default; #1061, #666).** A shallow working copy
  (`--depth 1`, 60 s git-child window) lands at
  `<destination>/clones/<repository>` inside the **authorized destination
  bookmark** `destinationBookmarkId` (required; `invalid_state` without it).
  An existing target refuses `invalid_state`; then the roots authority mints
  the clone's bookmark (labelled with the repository name) and the shared
  import path binds it, so the project gets a primary checkout record and the
  `local_repo` source. `credentialRefId` refuses `unavailable` until vault
  wiring ships for this mode, and `defaultBaseRef` refuses `invalid_state`
  (the checkout's own HEAD is the base). A runner that reports stderr gets
  the shared typed classification below; a bare non-zero exit is
  `spawn_failed`. A stopped clone that left a partial checkout in the user's
  root is reported as `cleanup_partial` and never deleted by Adea.
- **`managed` (remote-only projects).** A hidden bare clone in Adea's
  owner-only app data with worktrees only and no primary record (the
  `remote_only` source); see the next section. It takes no
  `destinationBookmarkId` (`invalid_state`), and a runtime without the
  managed clone authority answers `unavailable`.

**Shared transport policy.** Both modes admit, build, and run the remote
through one module (`projects/clone-policy.ts`):

- **Admission.** The rebuilt URL must be `https://`, `ssh://`, or scp-like
  `user@host:path` (ssh). `file://` remotes and local paths are refused in
  production: a local remote would let a caller copy any repository the user
  can read. Only a composition that passes the test-only
  `allowLocalCloneRemotes` flag admits `file://` (fixture origins); the
  shipped shell (`bun/index.ts`) never sets it, and a test pins that.
  `http://`, `ext::`/`fd::` and every other transport, bare paths, a leading
  `-`, whitespace/control characters, an embedded password, and https
  user-info tokens refuse too — all with `invalid_state` (the contract has no
  separate input-validation code) before anything touches disk. Credentials
  come from a vault reference, never the URL.
- **Argv.** `git -c protocol.allow=never -c protocol.<scheme>.allow=always
  clone … -- <url> <target>` through the bounded argv-only runner, so git
  itself refuses any other transport and the URL can never be read as an
  option. HTTPS and SSH are allowed together, since the person's own Git
  config may send one over the other (`url.<base>.insteadOf`).
- **Nothing prompts.** Every network git child of either mode (and, for a
  managed clone, its later fetches and the `dev.repo.refresh` probe) runs
  with `GIT_TERMINAL_PROMPT=0`, askpass disabled (`GIT_ASKPASS`/`SSH_ASKPASS`
  empty, `SSH_ASKPASS_REQUIRE=never`), `GIT_SSH_VARIANT=ssh`, and
  `GIT_SSH_COMMAND='ssh -o BatchMode=yes -o StrictHostKeyChecking=yes -o ConnectTimeout=30'`.
  `SSH_AUTH_SOCK` (a socket path) passes through for agent-held keys; secret
  material never enters git arguments, the environment, the registry, a
  reply, an event, or a log. A password or passphrase prompt fails at once
  as `auth_required`; an unknown or changed host key fails at once as
  `remote_unavailable`; a missing repository is `not_found`.
- **Reap before cleanup.** A timeout, cancellation, size, or output kill
  sends `SIGTERM` (so git stops its own helpers), escalates to `SIGKILL`
  after 1 s, and the runner then waits (bounded, 5 s) for the git child to be
  reaped before it rejects with the kill's typed error (never the child's
  exit status). (The reap covers the git process itself; after a `SIGKILL`
  its transport helpers — `ssh`, `git-remote-https` — lose their pipes and
  exit on their own.) Nothing a killed child was writing is cleaned up before
  that.

### Remote-only projects (managed bare clone)

`dev.project.clone` with `mode: 'managed'` creates a remote-only project
(ADR 0011): the code lives only in a hidden, Adea-managed bare clone, worked
on through worktrees, with no primary checkout.

- **Admission.** The shared policy above, plus: `credentialRefId` resolves
  fail-closed exactly like `dev.repo.authorize` (unknown `not_found`, not
  `ready` `invalid_state`, host mismatch `identity_mismatch`) and is recorded
  on the repository, so transport authentication uses the user's own git
  credential configuration. `defaultBaseRef` must be a plain ref name and
  must resolve in the clone (`base_not_found`).
- **Clone.** The clone runs `clone --bare` under the shared argv into a fresh
  owner-only staging directory inside the managed root, then configures the
  remote-tracking refspec `+refs/heads/*:refs/remotes/origin/*`, runs one
  bounded `fetch --prune origin`, and points `refs/remotes/origin/HEAD` at
  the remote default branch. Budgets (limits registry): 10 minutes per
  network child, 4 GiB on disk (a 500 ms size watchdog aborts the child;
  `limit_exceeded`), at most two clones in flight per node and one per
  project id. Failures are typed `auth_required`, `not_found`,
  `remote_unavailable`, `timeout`, or `limit_exceeded`.
- **Cleanup after exit.** Only a confirmed exit lets the failed clone remove
  its staging (or published) directory, through the quarantine/trash path.
  When the exit is unconfirmed, or the quarantine or deletion fails, the
  partial clone stays owner-only in the managed root or its trash
  (`managed-repos/.adea-worktree-trash`, with its provenance record for the
  sweep), the audit log records `repo.managed_clone_discard` `failed` with
  the cause and reason (`child_exit_unconfirmed` or `discard_failed`), and
  the command answers `cleanup_partial` — never a silently swallowed
  leftover. No registry record or binding survives any failed clone.
- **Managed roots.** The clone is published as
  `<dataDir>/dev-runtime/managed-repos/<repoId>.git`; its managed worktrees
  live under `<dataDir>/dev-runtime/managed-worktrees/<repoId>/<name>`. Both
  roots are owner-only (`0700`, current uid) real directories reached from
  the data dir without a symlinked component; neither is a user path, and
  neither is ever covered by a root bookmark.
- **Registration.** The repository registry records `kind: 'git'`,
  `layout: 'bare_managed'`, the raw configured remote (redacted in every
  DTO), `fetchRemote: 'origin'`, `defaultRef` from the clone's `HEAD`, and
  `gitCommonDirIdentity` equal to the root identity (a bare repository is its
  own common dir); it carries no `rootBookmarkId`. The project binding is
  `{ repoId, canonicalRoot, layout: 'bare_managed' }` with
  `defaultBaseRef` defaulting to `origin/<default branch>`, published as
  `dev.project.updated` kind `project.cloned`. **No primary worktree record
  is created** — `ensurePrimaryWorktree` and every repository proof's primary
  reconciliation skip a managed clone.
- **The managed proof.** Bare repositories are refused everywhere else. A
  record is admitted as a managed clone only when its layout is
  `bare_managed` AND the proof holds immediately before every use (worktree
  create/adopt, merge plan, cleanup plan/commit, `dev.repo.authorize`/
  `inspect { refresh: true }`/`refresh`, unbind): the managed root is
  owner-only; the repository is a direct child named `<repoId>.git` for this
  record's id, a canonical real directory (never a symlink, `symlink_rejected`)
  owned by the current user with mode `0700`; it carries a regular `HEAD`
  and `config`, real `objects/` and `refs/` directories, no `.git` entry, and
  `core.bare=true`; and it is the directory of the record's root identity: its
  inode on the same device or, on a disk that came back under another device
  number, with the same creation time (`identity_mismatch`). A path outside the managed root, a non-managed name,
  or a `..` spelling refuses with `unauthorized_root`/`path_escape`; a
  widened or symlinked root with `dangerous_path`. Every other git record
  must still be a checkout with a `.git` directory (`not_git_repo`).
- **Worktrees.** `dev.worktree.create` derives the base dir for a managed
  clone as its owner-only `managed-worktrees/<repoId>` root (there is no
  user bookmark above it); the service refuses any other base with
  `unauthorized_root`. Fetch, `worktree add`, gitdir backlink proof,
  discovery (the bare entry lists first), merge (ref-level operations in the
  bare repository), and cleanup (`worktree prune`, admin-entry checks, branch
  CAS) all run against the bare directory as both repository and common dir.
  `.worktreeinclude` copying has no primary working tree to read from: the
  step copies nothing and reports `skipped: 'no_primary_working_tree'`.
- **Unbind.** `dev.project.unbind` of a remote-only project runs the usual
  refusals (version, live sessions), then refuses with `cleanup_blocked`
  while any of the clone's worktree records is not `cleaned` or git still
  lists a registered worktree, re-runs the managed proof, saves the clone as
  `<data>/dev-runtime/worktrees/handoff/<repoId>.bundle` when it has commits no
  remote has (a deleted session keeps its branch here; a commit only a tag names
  counts, and every stash is saved as `refs/adea/stash/<n>`; a failed save refuses
  with `cleanup_blocked`), and quarantines the
  bare clone into the managed root's owner-only trash
  (`managed-repos/.adea-worktree-trash`, identity-proven on both sides of the
  rename). Only after the binding removal is durable is the proven trash
  entry deleted and the registry record dropped (an empty
  `managed-worktrees/<repoId>` goes too); a failed binding write restores the
  clone. A deletion failure after the commit is `cleanup_partial`: the
  record stays as `unavailable` retained data and the entry keeps its
  provenance record for the trash sweep. Nothing outside the managed roots
  is ever touched; ordinary bindings still never touch files.
- **Classification.** The remote URL, the managed paths, and branch names are
  `workspace_private`: they stay in the device-local registry and never leave
  the device; DTOs carry only the redacted remote. The client projection's
  `source` is `remote_only` for a managed binding, `local_repo` for any other
  bound repository, and `none` for a binding without repositories.

### Root authorization

`dev.project.authorizeRoot` is the production mint path for the authorized
roots the add-project surface consumes. The body names an absolute host path
(and an optional label); the reply is the re-read `RootBookmark`. The roots
authority observes the kind (`repository` when the canonical root contains
`.git`, `directory` otherwise), defaults the label to the canonical
basename, canonicalizes symlinked spellings, and stays idempotent for an
already-active root. Owner consent is proven host-side: the authority records
its own fresh, single-use, action-bound issuance (60-second window) through
the owner-approval ledger immediately before `mint` consumes it, so a caller
can never supply or replay an approval reference and every authorization
leaves durable evidence. The presented path is validated before the issuance
so a refused authorization never strands a ledger entry; a folder this
computer's permissions keep Adea out of refuses with `path_denied`; the command
capability is `dev.project.manage`.

## Project archive/update and the repository registry

`dev.project.update`, `dev.project.archive`, and `dev.project.unbind` are
served by the durable project/session register. All carry the `project`
envelope resource whose generation must equal the record's optimistic
`version` (projects carry no `generation` field). `update` patches only
`ProjectMutableFields` (preferred runtime node, default base ref, bootstrap
workflow, default harness, execution mode) under the expected version (names and grouping
are not binding fields), and an archived project is frozen: `update` refuses
with `invalid_state` until the project is unarchived. `unbind` removes the
binding under the expected version and refuses with `invalid_state` while any
non-archived session on the project is live, exactly like archive; it revokes
the root bookmarks no remaining project uses; it never
touches files — except that a remote-only project's managed bare clone is
removed through the quarantine path once all of its worktrees are cleaned
(see "Remote-only projects (managed bare clone)").
`archive` is a navigation-lifecycle flip only: `archived: true` refuses with
`invalid_state` while any non-archived session on the project is still live
(`preparing`, `ready`, `active`, `disconnected` — archive never stops or
deletes anything), refuses a flip to the current state, bumps the version,
and `archived: false` restores `ready`. All three publish a
`dev.project.updated` shell event (`unbind` with kind `project.unbound`); their
replies decode through the strict `Project` decoder.

`dev.repo.adopt`, `dev.repo.authorize`, `dev.repo.inspect`,
`dev.repo.initialize`, `dev.repo.refresh`, `dev.repo.remove`, and `dev.repo.list` form the
repository registry (a
companion register owning `dev-runtime/repos/registry.json` with the same atomic fsync+rename store,
single-scope validation, and corrupt-state fail-closed behavior as the
project/session authority). A repoId becomes known through the
`Project.repos` binding an import mints; the binding names
`(repoId, rootBookmarkId, canonicalRoot)` and proves nothing on disk. The
canonical root never comes from a command body — it is the binding's or the
durable record's root, and containment is re-proven through the roots
authority's fail-closed bookmark recheck immediately before every proof and
every git read (unknown, revoked, drifted, or replaced bookmarks refuse;
`unauthorized_root` when the root does not cover the repo path). Adopt-time
proof re-derives kind exactly like the #397 registrar (`.git` directory is a
repository, a `.git` file is a linked worktree and refuses, bare `HEAD`
refuses, anything else is a folder), re-stats the replacement-proof directory
identity, and reads canonical git facts locally only: the remote from
`remote.origin.url` config (the configured URL, never `remote get-url`, so
insteadOf rewrites cannot mask the true origin) and the default ref from the
origin HEAD symbolic ref with local `init.defaultBranch` as fallback.

- `adopt { repoId, rootBookmarkId, expectedVersion }` re-proves the binding
  under the named authorized bookmark (a managed bare clone refuses with
  `invalid_state` — `dev.project.clone` registers it and no bookmark covers
  it; its later proofs use the managed proof, see "Remote-only projects")
  and persists the durable record
  (`kind`, identities, redacted remote, `defaultRef`, project ids) with
  lifecycle `ready`. A not-yet-materialized binding adopts at version 1 (the
  initial version every registry record carries); an existing record requires
  the exact current version and persists at version + 1.
- `authorize { repoId, credentialRefId, expectedVersion }` runs the same
  proof, then resolves the vault reference fail-closed (unknown refs are
  `not_found`), requires it `ready`, requires a git repository with a
  configured origin remote, and refuses with `identity_mismatch` unless the
  credential's host equals the remote's proven host. The binding is recorded
  durably on the repo record; secret material never enters the registry, a
  reply, an event, or a log.
- `inspect { repoId, refresh? }` is read-only and network-free: fresh facts
  (`rootIdentity`, `headRef`/`headSha`, `dirty`) are computed from the
  canonical root with bounded local git reads; a vanished checkout reports
  lifecycle `unavailable` in the reply without mutating the record.
  `refresh: true` additionally runs the full proof and persists the canonical
  facts — but only when they actually moved (a proof that changes nothing is
  not a mutation and does not bump the version).
- `refresh { repoId, expectedVersion }` re-proves containment and canonical
  identity and probes the remote offline-safe with a bounded
  `git ls-remote origin HEAD` (10 s/1 MiB; git transport applies any
  insteadOf rewrite itself, exactly like the #397 fetch and #423 remote
  probes). A probe failure is typed truth — the durable record degrades to
  lifecycle `stale` — never a crash and never a fabricated success; a
  vanished checkout persists `unavailable`. A refresh that proves nothing new
  keeps the version. The envelope resource for every repo operation binds
  `repository:<repoId>` at the record's current `version` (a `Repo` carries
  no `generation` field), so a stale client loses before the record is read.
- `remove { repoId, expectedVersion }` is the owner's undo for an unwanted
  adoption (auto or manual): it drops exactly the durable registry record —
  never the project, its bindings, a worktree record, or a byte on disk —
  under the same scope/version/resource discipline as `refresh` (`not_found`
  when absent, `stale_version` on a moved record) and replies with the record
  as it was when dropped. A managed clone refuses `invalid_state`: its
  record is owned by its project binding, and `dev.project.unbind`
  quarantines the clone and drops the record itself. Because adoption runs
  on import/creation only — never as a reconciler — the project falls back
  to the honest binding-only state and stays there until a manual Adopt (or
  a fresh import of a new binding); existing worktree records keep existing
  but their operations refuse `not_found` until the repository is adopted
  again.

The registry is the ONE repository authority (ADR 0011): the worktree
service reads its records (and its test/script `registerRepo` seam writes
them), so a repository adopted here is immediately a source for
`dev.worktree.create` and for the GitHub/GitLab providers. The former
worktree-private `dev-runtime/worktrees/repos.json` is left unread — no
migration. Records also carry `fetchRemote`, the remote name new worktrees
fetch their base from (`origin` for adopted repositories, else the first
configured remote); a proof that no longer finds the recorded remote (it was
renamed) records the one it read instead. It never appears in a DTO. After every proof that persists or re-proves a record (`adopt`,
`authorize`, `refresh`, `inspect` with `refresh: true`) the composition
reconciles the repository's primary checkout worktree record (see "The
primary checkout record").

Replies decode through the strict provider-owned `Repo`/`RepoInspection`
decoders (and the `Repo` page for `dev.repo.list`); a success DTO without its
decoder still fails closed. Git children run through the bounded, argv-only
#397 runner (`LC_ALL=C`, `GIT_TERMINAL_PROMPT=0`, `GIT_OPTIONAL_LOCKS=0`,
fixed time and output budgets) — never a shell, never credential material in
arguments or environment.

**Auto-adoption on import and creation.** Binding a project —
`dev.project.import`, `dev.project.create`, or the checkout clone's shared
import path — fires a best-effort, non-blocking adoption of each minted
binding through the exact `dev.repo.adopt` proof (the binding's own
bookmark, initial version 1, the primary checkout reconciliation included).
The command reply never waits on the adoption and never fails with it: a
refused proof (vanished checkout, drifted root, stale race) leaves the
honest binding-only state for the panel's manual Adopt. An archived project
is skipped entirely — this path never mints a registry record for one.
Auto-adoption runs once per binding event; it is not a reconciler and never
re-runs on load or sync, so a removed registry record is never silently
re-adopted — only an explicit import/creation or a manual Adopt proves the
repository again. A repository that already has a durable record is left
untouched (no re-proof, no version bump, no loop).

The Dev View sidebar is the registry's client surface and adds no authority
of its own. The repository panel rides a lazy chunk inside the Dev boundary
and reads the authoritative state through the authenticated command path only
(`dev.project.list`, `dev.repo.list`, `dev.project.bookmarks`,
`dev.repo.credentialRefs`); every reply item passes the strict
`Project`/`Repo`/`RootBookmark`/`CredentialRef` decoders before rendering, and
a success value that fails strict decode fails closed as a registry error
instead of rendering a guessed row. Mutations are explicit user actions:
`dev.repo.adopt` names an owner-picked authorized bookmark (the binding's own
bookmark is the default — a client never supplies a path),
`dev.repo.authorize` binds a vault `CredentialRef` chosen from the refs the
runtime already serves, so secret material never enters the client, and
`dev.repo.inspect`/`dev.repo.refresh` surface the typed lifecycle verbatim
(`stale` and `unavailable` render as states, not errors). Source Control says
that a folder without Git has no repository and offers to start one there:
`dev.repo.initialize` runs `git init` in the registered folder and makes one
empty first commit, adding none of the person's files. It refuses a folder
that already is a repository or lies in one. `dev.repo.remove`
rides the panel's explicit confirm gate on adopted, non-managed rows — the
confirm copy says the project stays bound and returns to the unregistered
state — so the owner can undo an adoption the auto-adopt flow chose for
them; refusals surface as typed non-blocking notices.

Projects are added through the project picker (T3 Code's add-project palette,
ported). Its folder typeahead uses `dev.project.browse`
(`{ partialPath }` → `{ parentPath, entries: [{ name, fullPath }] }`): the
directories directly under one absolute or `~/` path, sorted, at most 1,000
names, hidden folders only when the typed segment starts with `.` or the path
ends in a separator. It reads names only and grants nothing; a permission
error lists nothing and a missing folder answers `not_found`. Enter defaults
to the shown Add folder action for the typed path. After deliberate keyboard
selection of a directory row, Enter opens that row, while Ctrl/⌘+Enter adds
the typed path. The folder a person picks still goes through `dev.project.authorizeRoot` before
`dev.project.import`, and a repository through `dev.project.clone`. New
project uses `dev.project.createNew` (`{ projectId, name }` →
`{ project, workspaceRoot, commitError? }`, ported from T3 Code's named
projects): the host claims a free folder named after the project under
`~/Adea/Projects` (`my-app`, then `my-app-2`…), runs `git init` with the
owner's default branch, commits a README and `assets/icon.svg`, authorizes the
projects folder (so session worktrees have a parent) and the new repository,
and binds it. A failed bind removes the folder; a failed first commit (no git
identity) keeps the repository and says why in `commitError`.
`dev.project.archive` passes the same explicit confirmation gate as the
archive shelf; refusals (live sessions, `stale_version`) surface as typed
non-blocking notices and the view reloads the authoritative state rather
than keeping a fabricated outcome.
A runtime without the registry providers answers `capability_unavailable`, and
the panel renders that typed-unavailable state instead of dead controls.

## Workspace connections

ADR 0012 ("Connections") binds a workspace to credential material the user
already holds on this device. Two kinds exist: **git hosting** (a vault
`CredentialRef` per host — `github.com` or a GitLab host — used for clone,
fetch, push, and pull-request operations) and **harness accounts** (a reusable
`HarnessAccountProfile` per harness family selecting the provider API key a
harness launches with). Bindings and profiles hold ids only; secret material
stays in the credential vault and is unsealed only at a spawn seam.

```ts
type WorkspaceConnections = {
  scope: Scope
  gitHosting: { host: string; credentialRefId: string }[] // ≤ 64, one per host
  harnessAccounts: { harnessId: HarnessAccountFamily; profileId: string }[] // one per family
  version: number // 0 = never written
  availableHarnesses: { harnessId; displayName; accountHosts: string[] }[] // host projection
}
type HarnessAccountProfile = {
  id: string
  harnessId: 'claude-code' | 'codex' | 'opencode' | 'pi'
  label: string // 1..80 printable
  credentialRefId: string
  version: number
}
```

**Storage.** The binding document lives in the workspace's Dev scope
partition: `dev-runtime/connections/workspace-<sha256(scope)>.json`, one
owner-only (0600 in a 0700 directory), schema-versioned file per
`(accountId, workspaceId, runtimeNodeId)` on the shared atomic store (temp +
fsync + rename; an unreadable envelope is retained as `.corrupt-<time>`). A
record that fails strict decode — unknown keys, a duplicate host or family, a
non-UUID id, or a scope other than the partition's own — fails closed with
`corrupt_state` and is never repaired. Profiles are reusable, so they live
device-wide in `dev-runtime/connections/harness-account-profiles.json`, owned
by the local `(accountId, runtimeNodeId)` pair (at most 256), each carrying the
vault scope that holds its credential and a **reverse index** of the scope
digests that bind it. Binding writes the index first, the document second, and
removes the stale index entry last, so an interruption can only leave the
index a superset (a delete is then refused, which is safe).

**Operations.** All six carry no resource binding and re-check the scope
triple (`unauthorized` otherwise):

- `dev.connections.get {}` — the active partition's document (version 0 and
  no bindings when never written) plus the harness families this node can
  launch (discovered inventory families, Pi first), detected again (`probe:
  'none'`) before the reply unless a scan ended within the last second.
- `dev.connections.setGitHosting { host, credentialRefId | null, expectedVersion }`
  — `host` must be a bare lowercase hostname (`invalid_state`); the version
  must equal the document's (`stale_version` with `currentVersion`). A non-null
  reference must be served by the ACTIVE scope's vault (`not_found` otherwise,
  so another workspace's reference reads as absent), be `ready`
  (`invalid_state`), name the same host (`identity_mismatch`), and not be an
  SSH key (`incompatible`). `null` clears the host. A change bumps the version
  by one; re-applying the current state is a no-op that keeps it.
- `dev.connections.setHarnessAccount { harnessId, profileId | null, expectedVersion }`
  — the profile must belong to this device owner (`not_found`), name the same
  family (`identity_mismatch`), and its credential must be `ready`.
- `dev.harness.accountProfiles.list { harnessId?, cursor?, limit? }` — this
  device owner's profiles, every workspace alike.
- `dev.harness.accountProfiles.create { harnessId, label, credentialRefId }` —
  the reference must be `ready` in the active vault scope and name a provider
  host the family accepts (`claude-code`: `api.anthropic.com`; `codex`:
  `api.openai.com`; `opencode` and `pi`: either), else `identity_mismatch`; a
  duplicate label for the family is idempotent for the same reference and
  `name_collision` otherwise.
- `dev.harness.accountProfiles.delete { profileId, expectedVersion }` — refused
  with `invalid_state` while the reverse index names any binding scope on this
  device. The check reads only the profile store; no other workspace's
  partition is opened.

**Resolution rules.** One seam (`connections/register.ts`) resolves every
credentialed operation against the ACTIVE scope's document only:

1. No binding for the host (or family) is the **device default**: the child
   keeps today's behaviour (keychain, `gh auth`, `glab auth`, SSH agent, the
   harness's own sign-in) and the resolution is recorded as
   `connection: 'device_default'`.
2. A binding resolves its reference through the vault (`audience:
   'runtime_driver'`). A binding that cannot be used — revoked, expired,
   missing, unreadable, or a profile whose provider host the family no longer
   accepts — fails closed with `auth_required`; it never falls back to the
   device default.
3. A workspace never reads another workspace's partition, so it can never
   observe, resolve, or borrow another workspace's binding. A profile may be
   bound in several workspaces of the same local account on this device; its
   credential resolves from the vault scope the profile recorded at creation.
4. An SSH remote under a git hosting binding keeps the device SSH agent and is
   recorded as `device_default` with `transport: 'ssh'` (a token cannot
   authenticate SSH).

**Delivery.** The secret reaches exactly one child process through that
child's environment, built at spawn time and never persisted, logged, or
returned: git children (worktree-create base fetch, `dev.git.fetch`, GitHub
push and its `ls-remote` verification) receive an inline, secret-free
credential helper through `GIT_CONFIG_COUNT` whose first entry empties the
accumulated helper list (so a device helper cannot answer instead) and whose
second answers `get` for the bound host only, over https (plain http only on
`localhost` or `127.0.0.1`), from child-only
`ADEA_GIT_CONNECTION_*` variables; a fetch or push
that finds no login because its remote is plain http answers `auth_required` and says so;
`gh` children receive `GH_TOKEN`
(`GH_ENTERPRISE_TOKEN` + `GH_HOST` for an enterprise host) and `glab` children
`GITLAB_TOKEN` + `GITLAB_HOST`, keyed by each argv's `--hostname`. Harness
launches do not deliver the profile's key yet: a launch that resolves to a
workspace-bound account is refused before the secret is read or a process starts
(see the launch transaction below). The repo
registry's offline-safe `ls-remote` probe and ACP lane spawns stay on the
device default in this slice.

**Audit.** Every mutation and every resolution appends a secret-free entry to
the owner-only `dev-runtime/connections/audit-<sha256(scope)>.jsonl` (or the
host-composed authority audit): action, host or family, `connection`
(`workspace` | `device_default`), the resolved reference or profile id, and
the operation. Identical resolutions coalesce inside 60 seconds so read-model
polling cannot grow the trail without bound; failures always record. Past
8 MiB a trail drops its oldest entries and keeps the newest 4 MiB.

**Client.** `ConnectionsPane` (`packages/workspace-ui`, lazy-loaded like the
permissions pane) draws the git hosting part on the workspace's Overrides page and
the harness account part under Settings › Machines › Harnesses. It renders one git hosting row per host
(`github.com`, every bound host, and every non-provider host in
`dev.repo.credentialRefs`) with a credential select whose first option is "Use
device default", and one harness account row per connectable family with a
profile select and "Add account…" (a label plus a vaulted provider key, which
creates the profile and binds it). The desktop bridge
(`apps/web/src/lib/desktop-workspace-connections.ts`, the
`WorkspacePlatformServices.connections` entry) builds commands against the
runtime's authoritative scope and passes every reply through the strict
`WorkspaceConnections`/`HarnessAccountProfile`/`CredentialRef` decoders; a
failed decode is `corrupt_state`. Every change re-reads the authoritative
state. A web-only host has no service and the pane renders a typed
unavailable state instead of controls.

**Notices.** A refused or failed change is a non-blocking notice that names the
action and the runtime's own sentence for it; the code decides only the sentence
the runtime did not supply. "The desktop runtime is not connected" is reserved
for the codes that mean the channel is down (`capability_unavailable`,
`workspace_unavailable`, `runtime_node_unavailable`, `channel_unauthenticated`),
never for a provider that ran and refused or failed (`unavailable`,
`spawn_failed`, `timeout`): telling someone their runtime is gone when a
package manager just failed is a wrong diagnosis, so those keep what the
runtime said. An untyped failure is not evidence of a disconnect either.

## Provider accounts (adea#403)

A harness whose own CLI keeps its subscription sign-in in a folder it can be
pointed at can run under a separate account on this machine. Each account is
a **provider profile**: a config home ADEA owns at
`<data>/provider-profiles/<uuid>/` (0700), listed in
`<data>/provider-profiles/profiles.json` (0600, atomic, `schemaVersion: 1`;
an unreadable store fails closed `corrupt_state`), at most 16. Families are
capability-gated: `claude-code` (`CLAUDE_CONFIG_DIR`; sign-in in
`.credentials.json`, or on macOS the Keychain item
`Claude Code-credentials-<first 8 hex of sha256(home)>`; account in
`.claude.json` `oauthAccount`), `codex` (`CODEX_HOME`, created with
`cli_auth_credentials_store = "file"` so the sign-in stays in `auth.json`) and
`gemini` (`GEMINI_CLI_HOME`, adea#450: created with `.gemini/settings.json`
`privacy.usageStatisticsEnabled: false`; sign-in in `.gemini/oauth_creds.json`;
every run under it also gets `GEMINI_FORCE_ENCRYPTED_FILE_STORAGE=false`, so
the sign-in never moves to the one `gemini-cli-oauth` Keychain item all homes
share). Any other family refuses `capability_unavailable`.

- **Sign in / remove.** Sign in runs the tool's own flow with only that home
  in its environment (`claude auth login`, `codex login`; API-key variables
  removed). Gemini CLI has no login command: `gemini --acp` is started in the
  home and asked to ACP `authenticate` with `oauth-personal` (its own "Log in
  with Google" browser flow, which in ACP mode opens the browser without a
  terminal prompt); Gemini, Google and Vertex AI key variables are left out;
  the process stops once `authenticate` answers, with no session or prompt.
  Remove refuses `invalid_state` while an active run launched under
  the profile, then runs the tool's own sign-out in that home (`claude auth
  logout`, `codex logout`; Gemini has none, its sign-in is a file in the home)
  and deletes the home. The machine's own sign-in
  (system default) is never read for a profile, copied, refreshed or rewritten;
  a profile never leaves the machine.
- **Identity.** Two sign-ins are the same account only when the provider's ids
  match: Claude `oauthAccount.accountUuid` + `organizationUuid`, Codex id-token
  `chatgpt_user_id` (else `sub`) + `chatgpt_account_id`, Gemini the Google
  `sub` of the id token in `oauth_creds.json`. The account key is
  `sha256("adea.provider-account.v1\n<family>\n<org>\n<user>")[0..32]`, equal
  on every machine; a display name or email is never used. Unreadable ids are
  `unverified` and match nothing.
- **Launch.** `dev.session.launchHarness` takes `providerProfileId`
  (UUID). The host resolves it through `providerProfileEnv` before anything
  starts: `not_found` (unknown), `identity_mismatch` (another family),
  `auth_required` (signed out). Only a terminal launch can carry it
  (`capability_unavailable` otherwise: the structured lane would run on the
  system sign-in). A Sandbox session refuses it the same way: its harness runs
  on the sign-in made in the guest. The home reaches that terminal child, the native-config
  probe and folder trust only; the run and `run.created` record the profile
  id, never the path. The tool's variables that name another credential
  (API keys, tokens, a cloud provider; `provider-credential-env.ts`) are left
  out of that child and probe, also when a shell start-up file sets them; a
  launch on the system sign-in keeps the person's environment. `dev.session.resumeHarness` keeps the prior run's
  profile. A workspace-bound API key and a profile together refuse
  `invalid_state` (one payer per launch).
- **Usage limits.** Gemini CLI reports no usage windows ADEA reads, so a
  Gemini profile has no usage row. Each other signed-in profile is read like the system sign-in
  (its own token, its own session logs; never refreshed by ADEA; a log line from before another
  account replaced the one signed in is not read) and listed as
  its own row with `profileId`, `profileLabel`, `identity`, `accountKey`,
  `basis` (`provider` | `session_log`) and `fetchedAt`. A row whose verified
  key another row already shows carries `sameAccountAs`; Home counts it
  once. The first row with figures shows the account, else the first turned
  on; a row that is off or signed out takes no part. A macOS Keychain profile waits for Connect, as the system one does.
- **Client.** Settings › Machines › Providers › Accounts lists, adds, signs in
  and removes profiles (`provider_profiles_*` desktop commands; strict
  decoders in `apps/web/src/lib/desktop-provider-profiles.ts`). The New Thread
  page offers "Account" (System sign-in, or a signed-in profile of the chosen
  harness) for a terminal launch.
- **Quota rows.** Settings › Providers › Usage limits shows each row's windows
  with what is left, the tightest window's reset, the reading's age and its
  source (`Reported by <provider>` or `From the last session log`). A window
  at 100% before its reset makes the row `Limit reached`, `Limited until
  <last such reset>` (or `Limited, no reset time reported`); a window that
  meters one model family alone (`modelFamily`) does not. A row read with
  no window and no balance says `No limits reported` (unknown, never
  unlimited). A profile row whose ids could not be read says `Account not
  verified` and is never merged.
- **Other machines' quota rows.** A machine whose host has usage limits
  offers `usageLimits` in its signed `peer.hello` (not to Octy) and answers
  `peer.usage.limits` (`read` tier, so a `view` grant may ask; empty body, no
  resource) with `PeerUsageSnapshot` (`packages/types/src/peer-usage-limits.ts`):
  only rows turned on and not already counted there, each with provider,
  kind, family, label, profile label, state (`ok`, `expired`, `error`), plan,
  windows, balance, read time, `stale`, basis, identity and, only when
  verified, `accountKey`. No source, sign-in path, provider message, profile
  id, key flag or credential is sent, and the asking side parses it strictly
  again (at most 32 accounts, 12 windows each). The host builds it from
  `read()` without a refresh at most once a minute, however many machines
  ask. The window asks only while Settings › Providers › Usage limits is open
  (`UsageLimitsService.machines`, workspace-ui `machine-usage.ts`): it lists
  machines through `dev.peer.list` (direct pairings and account machines),
  asks those with a live grant that offer it through `dev.peer.exec`, at most
  4 at once and 16 in all, with a 15 s timeout; it reuses an answer for a
  minute, waits 30 s before asking a failed machine again, and never polls.
  A machine that cannot be read keeps its last answer as stale (also once
  that answer is 15 min old); one never read says it cannot be reached; one
  whose Adea does not offer it says to update Adea there; a revoked machine
  and its answer are dropped. Rows merge only on the same provider and
  verified `accountKey` (`markSameAccounts`' rule): this machine's row keeps
  the account and names the other machines (`Also on <machine>`); a row with
  no figures of its own (and not turned off) shows the freshest figures
  another machine read (`Read … on <machine>`). Every other row is listed
  under `On <machine>`, read only.
- **Resume after a limit.** Off by default; the desktop preference
  `resumeAfterLimitReset` (Settings › Machines › Providers › After a usage
  limit › "Continue when the limit resets"), read from
  `desktop-state/preferences.json` on every check. When a structured turn's
  `turn.result` failure is `usage_limit` or `rate_limited` with a `resetAt`,
  the host records it in `<data>/dev-runtime/harness/limit-recovery.json`
  (0600, at most 256 runs; run, session, launch profile, the failure, and the
  arm and resume keys; no text, no credential) and checks every 30 s. It asks
  the guard with the run's state (`awaiting_input` is stopped on the limit;
  anything else moved on), the launch account's sign-in (a profile through
  `providerProfileEnv`: `auth_required` is signed out, any other refusal is
  removed; the system sign-in through discovery's `auth`: only `ready` is
  signed in, `expired` is expired), an open approval, and whether the
  family's provider host resolves (offline waits). On `resume` it stores the
  resume key first, then sends "Continue where you left off." through the
  session's own follow-up queue (`enqueue` + `deliver` with idempotency keys
  derived from the resume key), only while the queue is empty and ready: a
  message the person queued goes first and is theirs to send. A run is
  resumed at most once in its life; a later turn that ends without a limit
  clears the failure but keeps that mark. A cancel, an ended run, or a session
  whose active run changed drops the record. The run keeps its launch account
  and payer; no other account is chosen, and a terminal (PTY) run, which
  reports no structured failure, is never resumed by the host.
- **Mobile quota summary (evaluated, not built).** A phone may show the same
  rows only as a projection of a desktop host's last reading, sent to it by
  that host: the phone never reads a provider, never holds a sign-in, and
  never polls (the host already caches 2 min and backs off to 30 min on
  failure). A widget shows the tightest window, its reset and the reading's
  age, and says stale once the host marks it so. No transport carries usage
  to a phone today; building one is a separate milestone.

## Worktree lifecycle

The shipped shell composes exactly one worktree service per verified scope
in the Dev Runtime composition root. Session validation
(`dev.session.create` refuses an unknown, archived, or removed worktree with
`not_found`/`invalid_state`), the worktree register, the terminal/files/git/
GitHub resolvers, cleanup-policy facts, and the repository registry's primary
reconciliation all read that one instance.

### The primary checkout record

Registering a git repository (a `dev.repo.*` proof, or the service's
`registerRepo` seam) creates exactly one `kind: 'primary'` worktree record for
the repository's own checkout (ADR 0011). Its `branchRef`/`headRef` come from
`git symbolic-ref HEAD` and its `headSha` from `git rev-parse HEAD` — bounded
local reads only; a detached or unborn HEAD leaves them absent. Later proofs
and the fingerprint-gated `refreshRepo` pass (whose fingerprint stamps the
main HEAD) re-inspect the checkout and persist moved facts at `version + 1`;
the `generation` (the lease/plan fence) does not move. A managed bare clone (a
remote-only project has worktrees only) has no primary record.

A plain folder has one too, so Files, terminals and sessions work in it. It has
no worktrees: `dev.worktree.create` refuses with `invalid_state`, and New session
then starts in the folder itself, also in Worktree mode. New session first looks at
the folder again (`dev.repo.inspect` with `refresh`), so one that became a Git
repository since it was added is treated as one.

- A folder inside a Git repository (a package of a monorepo) has the branch of
  the repository around it, and its row shows that branch. Git reads and writes
  are limited to the folder, with paths relative to it: status, diffs, history,
  staging, discarding and checkpoints. A commit is refused while something
  outside the folder is staged, because it would be committed too. A push is the
  whole branch. GitButler does not manage such a folder.
- A folder without Git has no `branchRef`, `headRef` or `headSha`, and its row
  shows the folder's name. Git operations refuse with `not_git_repo`.

The primary record's `projectId` is the repository's first
bound project; `provenance` is `external` (Adea did not create it), so every
ownership-gated path already fails closed for it.

The primary is represented exactly once: re-registration reuses it,
`adoptWorktree` refuses the primary path and any path that already has a
live record (`invalid_state`). It cannot be archived, merged back, cleaned up
(`cleanupPlan`/`cleanupCommit`/`cleanupResume`), renamed, or deleted — each
refuses with `invalid_state` before any fact is observed. Leases and sessions
bind to the primary like any other worktree.

### Rename and diff summary

`dev.worktree.rename { worktreeId, expectedVersion, title }` sets the local
display title of a `managed` or `external` worktree (the primary refuses with
`invalid_state`). The envelope binds `worktree:<id>` at the live generation;
`expectedVersion` must equal the record's version (`stale_version`). The title
is trimmed, at most 120 characters, and control characters refuse; a blank
title clears it. Rename is metadata only: the version moves, the generation
and everything on disk do not. Titles are `workspace_private` and never leave
the device.

`dev.worktree.diffSummary { worktreeIds: string[]<=50 }` returns
`[{ worktreeId, added, removed, filesChanged }]`, computed with
`git diff --numstat --no-renames --no-ext-diff --no-textconv <base> --` in each
worktree (working tree and index against the recorded `baseSha`, or `HEAD`
when none is recorded — the primary and adopted worktrees). Each child is
bounded (10 s, 1 MiB); untracked files are not counted; binary files count as
a changed file with zero lines. Only counts leave the host — never paths or
content. The batch names its targets in the body, so it takes no envelope
resource (a binding refuses with `identity_mismatch`) and requires both
`dev.worktree.read` and `dev.git.read`. An unknown or out-of-scope id refuses
the whole call with `not_found`; a worktree whose checkout cannot be observed
right now is omitted rather than reported clean.

### Prepared worktrees

`dev.worktree.prepare { repoId }` asks the host to keep one checkout of the
repository ready ahead of the next `dev.worktree.create`, and replies
`{ repoId, scheduled }` at once: the work runs in the background and is only a
latency hedge. The prepared checkout is made in the Adea-owned
`.adea-prepared` folder of the repository's worktree base directory, authorized
exactly as a create authorizes it, with
`git worktree add --detach --no-checkout --lock --reason adea-prepared` and
`git reset --hard <default base>`, hooks and fsmonitor off. A create claims a
ready one with `git worktree move -f -f`, `git worktree unlock` and
`git checkout --no-track -b <branch> <base>` (a checkout prepared at an older
base is reset to the resolved base first), then proves and records it like a
fresh `git worktree add`; any miss or failure runs the plain create unchanged,
and every create schedules a refill. The host also prepares when a repository
is proven (adopt, authorize, refresh). Prepared checkouts have no worktree
record, so `dev.worktree.list` never returns them; they stay locked, so git
never prunes them; they are removed when the repository's project is unbound
or its registry record is removed. A locked `.adea-prepared` registration
whose folder is gone (a prepare that failed or was aborted) is removed before
every refill and, for every registered repository, when the host starts. A
`.adea-prepared` that is not a real folder (a link in a checkout) is never
filled, read or cleared. The operation requires
`dev.worktree.manage`, takes no envelope resource, and refuses an unknown
repository with `not_found`.

### Creation

1. authorize canonical repository/common-dir on an eligible runtime node;
2. acquire authoritative per-repo mutation ownership/cross-process lock;
3. fetch configured remote with 60-second default timeout and typed auth/network
   failure; never reset the primary checkout;
4. resolve/display base ref and SHA; allocate collision-safe, never-reused name;
5. run argv-only `git worktree add`; verify top-level, gitdir backlink, common
   dir, canonical path, and directory identity;
6. persist lifecycle fact before subsequent side effects;
7. apply approved `.worktreeinclude` regular files without overwrite;
8. run approved bootstrap argv steps after fresh identity proof;
9. mark ready, acquire terminal lease, then permit harness launch.

A post-checkout hook that fails does not fail the create: git runs it after the
checkout is finished. A checkout that fails takes its new branch with it.
About a second after a create the host runs one `git status` that may write the
index: files written in the same second as the index are read again by every
status until it is refreshed, and the host's own reads take no lock to do so.

`.worktreeinclude` defaults: maximum 1,000 files, 100 MiB total, 16 MiB/file.
Reject symlinks, devices, sockets, FIFOs, destination collisions, tracked-file
overwrite, path escape, or source/destination identity change. Every candidate
and result is reported; list/copy failure fails the step rather than continuing
silently. Secret-like entries (`.env*`, key/certificate/token files) require an
explicit item-level approval and are never inferred.

Bootstrap/teardown approval binds canonical project/repo path, workflow digest,
argv, cwd, environment-key allowlist, and version. Revalidate directory identity
and gitdir backlink immediately before every command. No `shell -c` or command
string. Default step timeout is 15 minutes, output cap 10 MiB, and cancellation
terminates only the step's owned process group.

### Repository project actions (adea#396)

A repository shares its setup, dev, build, test and cleanup actions in its
versioned `.adea/actions.json`, beside the other `.adea/*.json` repository
configuration; there is no second configuration owner. Version 1:

```json
{
  "version": 1,
  "actions": [
    {
      "id": "install",
      "label": "Install dependencies",
      "kind": "setup",
      "argv": ["bun", "install"]
    },
    {
      "id": "dev",
      "label": "Dev server",
      "kind": "dev",
      "argv": ["bun", "run", "dev"],
      "cwd": "apps/web",
      "env": ["PORT"]
    }
  ],
  "defaults": { "dev": "dev" },
  "worktree": { "setup": ["install"] }
}
```

- `id` is 1–64 of `[a-z0-9-]`, unique; `label` 1–80 characters; `kind` one of
  `setup`, `dev`, `build`, `test`, `cleanup`; `argv` 1–64 strings; `cwd` an
  optional checkout-relative folder; `env` optional variable **names** (at most 32) whose values come from the running machine; `timeoutSeconds` optional
  (non-dev 1–3,600, dev 1–86,400). `defaults` names at most one action per kind
  of that kind; `worktree.setup` names up to 8 setup actions run, in order, when
  ADEA creates a worktree. Unknown keys refuse the whole manifest.
- Refused, with every problem reported (at most 50): a shell or interpreter
  given inline command text (`sh -c`, any POSIX shell flag cluster containing
  `c` or `s`, `cmd /c`, `pwsh -Command`/`-EncodedCommand`, `node`/`bun -e`/`-p`/`--eval`,
  `python -c`, `ruby`/`perl -e`, `php -r`, `osascript -e`, `env -S`); a program
  path that is absolute, uses `\`, or contains `..` (a program is a bare name on
  PATH or a path inside the checkout); a `cwd` that is absolute, `~`-rooted or
  leaves the checkout; an environment entry with a value (`NAME=value` or an
  object); an argument that looks like a credential (private-key blocks, GitHub,
  GitLab, Slack, OpenAI/Anthropic-style, AWS access keys, JWTs, URL passwords, or
  a secret-named `--option=value`/`NAME=value`); a manifest over 64 KiB, a
  `.adea` that is a link, or a manifest that is a link or not a regular file
  (it is opened `O_NOFOLLOW` and proven to be the file that was checked).
- The digest of an action is sha256 over canonical JSON of its id, label, kind,
  argv, cwd, environment names and timeout; the worktree setup's digest is the
  bootstrap `workflowDigest` of the workflow it stands for. Formatting and key
  order never move a digest.
- Approval is per action (and for the worktree setup) and binds scope,
  repository id, canonical repository root, the root's directory identity and
  the digest. `dev.action.list { worktreeId }` returns each action's state:
  `approved`, `required` (never approved) or `changed` (approved, but not this
  digest or not this repository identity). A changed action, a replaced
  checkout or another repository never runs on an old approval. Up to 8
  approved digests are kept per action, so branches with different versions
  can each stay approved. `dev.action.approve { worktreeId, manifestDigest,
  actionIds, worktreeSetup? }` refuses `stale_version` when the manifest moved
  since it was shown.
- Precedence is one-way: the manifest declares actions and defaults; this
  machine's per-project overrides (`dev.action.configure { worktreeId,
  defaultActionIds, disabledActionIds, worktreeSetup: 'repository'|'off' }`)
  may pick another default per kind, turn actions off or turn the worktree
  setup off. An override never adds or edits a command; an override naming an
  action the manifest no longer has is ignored.
- `dev.action.run { worktreeId, actionId, actionDigest }` re-reads the manifest
  from the worktree, refuses `stale_version` on a digest the caller did not see,
  `bootstrap_denied` when not approved, `invalid_state` when the action is off,
  already running in that worktree, or the worktree is archived or not ready,
  and `limit_exceeded` past 8 runs at once. It re-proves the checkout's
  canonical path and directory identity (and, for a linked worktree, its gitdir
  backlink), resolves `cwd` and a path program through links and refuses
  `path_escape` outside the checkout, then spawns the argv (never a shell) in
  its own process group with the bootstrap environment (`PATH`, `HOME`,
  `TMPDIR`, `LANG`, `SHELL`, `USER` plus the approved names). Stop
  (`dev.action.cancel { worktreeId, runId }`) sends the group `SIGTERM`, then
  `SIGKILL` after 5 seconds; when the program exits, anything it left in its
  group is killed. Quitting Adea sends them all `SIGTERM`, on Electrobun's
  `before-quit`: the process then ends natively, without `exit` listeners or
  anything asynchronous (`apps/desktop/shell/src/shell-exit.ts`). A quit that a
  `before-quit` handler refuses stops nothing. A quit by signal takes the same
  path: Electrobun hears `SIGINT` and `SIGTERM`, and on Linux the shell passes
  `SIGHUP` on (`apps/desktop/shell/src/hangup-signal.ts`). Non-dev runs stop
  after their timeout (default 15 minutes)
  or past 10 MiB of output; dev runs have no default timeout and keep only the
  newest output. `dev.action.runs { worktreeId }` returns the newest 20 runs
  with their state, exit code, failure and the last 64 KiB of output. Runs are
  host memory: a restart forgets them, and host shutdown stops every run.
- Actions run on the host that owns the worktree: the operations are bound to
  the worktree's resource at its live generation, so a machine's worktree runs
  its actions on that machine and never falls back to this computer. Opening or
  cloning a repository runs nothing.
- Worktree setup: `dev.worktree.create` without an explicit workflow reads
  `.adea/actions.json` from the **new** checkout after its identity proof and,
  when its setup is approved for this exact digest and repository and not
  turned off, runs it as the approved bootstrap workflow
  (`adea-actions.worktree-setup`, approval method `owner_setting`) after
  `.worktreeinclude`. A missing, invalid, unapproved or turned-off setup runs
  nothing and the worktree is still created; `retryBootstrap` reruns the bound
  workflow.
- Worktree location › In the project excludes `/.adea/worktrees/` (older
  projects keep their `/.adea/` line, which is never rewritten), so the
  repository's own `.adea/` files stay visible to git; the status watcher asks
  git about `.adea/worktrees` rather than the whole `.adea` folder. Where an
  older `/.adea/` line is present, a new `.adea/actions.json` is added with
  `git add -f`. When `.adea` or `.adea/worktrees` is not a real folder (a link
  in a checkout), nothing is made through it: the worktree goes to ADEA's own
  folder, `dev.worktree.create` answers `projectFolderLinked` (a toast in the
  sidebar), and a sandbox that needs a host worktree fails with the reason.
- UI: the sidebar's worktree and project menus and the `dev.project-actions`
  shortcut (⌘⇧J, Alt+Shift+O) open the Project actions palette: actions grouped
  by kind with their status, the exact command, folder and environment names,
  approval, Run, Stop, Run again and the newest run's output. Design reference:
  T3 Code project scripts and Orca `orca.yaml` setup hooks; no donor code is used.

### Multi-repository task folders (adea#401)

A task folder groups one isolated worktree per member repository under one
directory, so a change that spans repositories (for example the app, the UI
package and a framework library) is worked, built and reviewed together. Every
member is on the same host; remote hosts and scoping agent sessions (Octy) to
the set are not part of this feature.

- Layout › Each member keeps its path relative to the deepest common parent
  folder of the members' primary checkouts (`sharedHierarchyPaths`), so sibling
  references such as `../ui` keep working inside the task folder. Paths use `/`,
  have at most 4 segments of at most 64 characters and 200 characters in all,
  and refuse empty, `.`, `..`, absolute, drive, `~`, backslash, Windows device
  names, `"*:<>?|`, a trailing dot or space and the reserved `.git` and `.adea`
  segments. Members are sorted by path.
- Planner (`planTaskFolderLayout`, `@adea-ai/types`) is pure and portable. It
  refuses: an invalid task name, no members, more than 16 members, the same
  repository twice, members on different hosts, an invalid path, two paths
  equal after Unicode NFC and case folding, one member nested inside another,
  an invalid base ref and a branch name git refuses. The task slug is
  lower-case ASCII; every member gets the same branch, `adea/<slug>` unless the
  user names one.
- Root › `~/.adea/worktrees/.task-folders/<projectId>/<slug>`: ADEA's own home
  worktree folder, which each member repository's grant covers (Worktree
  location › In your home folder). The project id must be a valid folder name.
- `dev.taskFolder.plan` (`dev.repo.read` + `dev.worktree.read`, no resource
  binding) takes `projectId`, `taskName`, an optional `branchName` and up to 16
  `{ repoId, baseRef }` members of that project. The host refuses a repository
  outside the project (`not_found`), a non-git repository (`not_git_repo`),
  planner problems (`invalid_state`), a root that exists or belongs to another
  task folder (`path_collision`), a base ref that does not resolve to a commit
  (`base_not_found`; refs are passed after `--end-of-options`) and an existing
  task branch in any member (`name_collision`). The reply is the root, each
  member's path, branch and resolved base commit, and a sha256 digest over the
  plan. Nothing is written.
- `dev.taskFolder.create` (`dev.repo.read` + `dev.worktree.manage`) takes the
  plan's input and its `planDigest`, plans again and refuses any difference
  (`plan_stale`). One create per root runs at a time. The task folder record
  (`<data>/dev-runtime/task-folders/task-folders.json`, owner-only) is written
  as `creating` before anything is made and after every member. Each member is
  made by the worktree service at `<root>/<relativePath>` from the planned base
  commit (no fetch), on the task branch, with its locks, authorization,
  `.worktreeinclude` copy and bootstrap; a folder name the service could not
  use is a failure. The startup terminal lease each new worktree gets is
  released, since a task folder opens no terminal. The reply is the `ready`
  task folder.
- Rollback › When any member fails, every member already made is undone in
  reverse: its startup lease released, then quarantined, unregistered and
  deleted through the cleanup executor (its own preflight; the worktree is
  seconds old, so uncommitted state is waived and the branch is kept by that
  plan), then its task branch is deleted with `update-ref -d <branch>
  <baseSha>`, which only deletes a branch that still points at the planned base.
  Empty folders the create made are removed; anything else stays. When all of
  that succeeds the record is dropped and the error ends "Nothing was left
  behind."; otherwise the record stays `failed` with what is left, and the
  error is `rollback_failed`.
- Interrupted create › A `creating` record that this process is not making was
  left by a run of the app that ended. It reads as `failed`, with a member whose
  worktree was made but not yet written down found at its planned path, so it
  can be reviewed and removed under the same checks as any other.
- `dev.taskFolder.list` (`dev.worktree.read`, optional `projectId`) returns the
  task folders newest first, each member with its worktree id and generation
  and a live `lifecycle` (`creating`, `ready`, `archived`, `failed`, `removed`,
  `missing`, `other`) read from the worktree registry.
- `dev.taskFolder.review` (`dev.git.read` + `dev.worktree.read`) is the combined
  review: each member's lines added and removed and files changed against its
  base commit (`dev.worktree.diffSummary`), in layout order; a member whose
  worktree is gone is `available: false`.
- `dev.taskFolder.archive` (`dev.worktree.manage`, `expectedVersion`) archives
  every ready member worktree (lossless, reversible per worktree) and marks the
  task folder `archived`. A stale version is `stale_version`.
- `dev.taskFolder.removePreview` (`dev.cleanup.approve` +
  `dev.worktree.manage`, `expectedVersion`) plans each live member's cleanup
  (quarantine, unregister, delete; never the branch) and reports its blockers:
  the cleanup executor's own, plus `dirty` for uncommitted changes and for
  untracked files. Push state never blocks, because the branch stays with every
  commit on it. The preview is kept for 10 minutes under its digest.
- `dev.taskFolder.remove` (same capabilities, `planDigest`) refuses an unknown,
  expired or out-of-date preview (`plan_stale`) and any blocked preview
  (`cleanup_blocked`). Each member's cleanup re-observes its worktree and refuses
  any change since the preview, so work that appears after the preview is never
  removed; a member that is refused leaves the record in place with
  `cleanup_partial`. When every member is removed, the empty folders are removed
  and the record is dropped.
- UI › The project row's menu has Task folders (production runtime, a local
  folder). The dialog lists the project's task folders as one row each with its
  branch, root, state and every repository's state; Review changes adds each
  repository's diff and the task's totals; Open draft MR/PR (a second press
  confirms the push) runs Source control's own flow for that repository: forge
  detection, reuse of an open request for the branch, push plan and commit, and
  a draft against the member's base branch. New task folder chooses
  repositories, their base branches and an optional branch name, previews the
  plan, and creates exactly what was previewed. Archive and Remove (with its
  preview) act on the whole set.
- Not shipped: members on remote hosts and scoping agent sessions (Octy) to the
  set.

### Locks and leases

One host process is the preferred repository mutation owner. If a filesystem lock is
used, it stores owner process identity, runtime-node ID, nonce, operation,
heartbeat, and acquisition time; creation is exclusive and stale recovery
requires proving the owner process is gone. Default acquisition timeout is 30
seconds, heartbeat 5 seconds, stale consideration 30 seconds. A process-local
promise queue is not sufficient.

Leases heartbeat every 15 seconds and become suspect after 45 seconds, but
expiry never grants destructive deletion. Cleanup must reconcile the owner and
prove it gone or obtain explicit release.

### Worktree names and dependency templates

Worktree names come from one fixed pool shared by the suggester and the
retired-name registry. A name whose checkout was removed is retired forever —
harness session stores key state by cwd — and retirement never evicts: completed
tiers compact into a watermark so a repository stays bounded at roughly one
pool of entries. Suggested names dedupe against live sibling directories plus
every retired name and degrade to `-2`, `-3`, … suffix tiers rather than
recycling. User-typed names that merely end in a spent tier number are never
covered by the watermark. Registration cleanup failure restores the checkout;
only proven removal retires the name.

The per-project dependency-template cache holds one immutable dependency tree
per project under the project's approved data location — never inside a
worktree or the primary checkout. Validity binds package manager, lockfiles,
manifests, and relevant config digests. A matching new worktree materializes
the template through CoW file clones (same rules as `.worktreeinclude`) and
skips the install; a stale or absent template falls back to normal bootstrap.
Promotion is approved, locked (one build at a time per project), audited, and
content-digest-verified at materialization; a promoted template is never
mutated in place, carries no custom ACLs, and rebuilding never touches live
worktrees. Templates appear in the retained-data breakdown (#424) and as
explicit cleanup candidates; clearing one never touches worktrees or the
primary checkout.

### Merge and cleanup

Default merge-back is squash in a temporary detached worktree. The plan records
base/head/target expected SHAs and refuses moved refs. Conflict preserves the
temporary worktree/reference and exact continue/abort instructions. Branch
deletion uses expected-SHA compare-and-delete and only follows successful
integration policy; a branch another worktree is on is kept.

`Archive only` changes navigation metadata and nothing else.

`Complete and clean…` preflight blocks destructive steps for dirty/untracked,
unpushed, ahead/behind ambiguity, commits on no branch, submodules (or repositories
committed as a plain folder) with changes or commits no remote has, conflicts, changed files
marked skip-worktree or assume-unchanged, a worktree locked in git, active/suspect leases, unknown or
external active processes/ports, nested worktrees, dangerous/root/home/repo
paths, symlink/non-directory trash root, unproven gitdir/provenance, protected
or default branch, commits a detached HEAD holds and no branch, remote or tag
does (saving the worktree's files first never waives these), external ownership,
or changed plan facts. Without an upstream, commits count as unpushed when no
remote ref and no other branch has them, so a worktree nobody committed in can
go. The lease a new worktree starts with lasts one minute; what runs in it after
that is asked for by itself. Untracked files and submodule changes count whatever
the git settings hide from `git status`, and a status git cannot read blocks as
uncommitted work does. A plan may list
Adea-owned resources for explicit stop before deletion. Each selected resource
must pass launch/start/generation proof, stop, and post-exit reconciliation;
cleanup remains blocked if any selected resource cannot be proven stopped.
`dev.worktree.cleanupPlan` and `cleanupCommit`, and a task folder's removal, also
refuse while a terminal, an agent or a project action still runs in the worktree.
Closing a Worktree session stops the project actions left in the worktree archived
with it, and removing a project stops those left in its checkouts.

A worktree whose folder was already deleted by hand has nothing to quarantine:
its registration is dropped and the record is cleaned. While the folder that
held it is missing too (a drive that is not mounted), outside the home folder,
the plan is refused and the worktree is kept.

Managed deletion:

1. revalidate path, root identity, gitdir/backlink, provenance, leases, and
   generation immediately before rename;
2. rename atomically to a sibling owner-only Adea trash root;
3. revalidate moved identity/provenance immediately after rename;
4. unregister this worktree only (never `git worktree prune`, which forgets every
   worktree whose folder is away); on failure restore or quarantine, never delete;
5. revalidate before deferred deletion;
6. delete only the proven trash identity;
7. persist continuation if a sweep page is capped, until all proven entries are
   processed.

On `dev.worktree.cleanupResume`, the host replays the durable journal and
returns one result for every selected step. A restart in the narrow window
after quarantine's fsynced completion and before the worktree record update is
rolled back only when the journaled trash root, generated entry name, recorded
identity, and missing canonical path all match; the original checkout is
restored and that step is reported as `rolled_back` with the job `partial`.
Any later journaled step, missing provenance, or identity mismatch remains
`recovery_required` for explicit operator handling. Resume never guesses past
an ambiguous side effect.

Multi-file metadata/history changes stage all writes and restore prior disk and
memory state if any commit fails. No deletion error is logged-and-ignored.

## Local chat attachments (#1392)

The local desktop host serves `dev.session.attachmentUpload`,
`dev.session.attachmentOpen`, and `dev.session.attachmentRemove` through the
existing authenticated runtime command channel. Upload/remove require the
existing `dev.session.manage` capability; open requires `dev.session.read`.
No new permission, cloud credential, remote storage account, external upload,
filesystem grant, or OS application handoff is created. Every command binds the
account/workspace/runtime-node scope, canonical runtime session, and live
session generation in both body and resource envelope. Foreign records read as
`not_found`; a stale generation is refused before any mutation or byte release.
An archived session accepts no new upload. Open/remove retain the same live
identity/generation checks, including for archived-session cleanup.

The request/response DTOs live in `dev-runtime-attachments.ts` and are validated
by the generated operation decoders and strict success-reply decoders. Upload
success requires `available`, remove success requires `removed`, and an open
reply can contain only an available attachment:

```ts
type ChatAttachmentUpload = {
  name: string
  mediaType: string
  contentBase64: string
}
type ChatAttachmentReference = {
  attachmentId: string // host-minted lowercase UUID, never a path or URL
  mediaType: 'text/plain' | 'image/png' | 'image/jpeg' | 'image/webp'
  byteLength: number
  state: 'available' | 'removed'
}
type ChatAttachment = ChatAttachmentReference & {
  runtimeSessionId: string
  generation: number
  name: string
  digestSha256: string
  createdAt: string
  removedAt?: string
}
type ChatAttachmentOpenResult = {
  attachment: ChatAttachment
  contentBase64: string
  disposition: 'inert_text' | 'inert_image'
}
```

Two kinds of attachment are supported, each up to 128 KiB:

- nonempty valid UTF-8 `text/plain`, with `.txt`, `.log`, `.md`, or `.json`
  display extensions;
- raster images (2026-11-25): `image/png` (`.png`), `image/jpeg` (`.jpg`, `.jpeg`)
  and `image/webp` (`.webp`).

The display extension decides the media type (`chatAttachmentMediaTypeForName`);
the declared `mediaType` must equal it, and an image's bytes must carry that
type's signature (`sniffChatAttachmentImage`: the PNG signature, the JPEG SOI
marker, or a RIFF/WEBP header). A mismatch on any of the three is
`unsupported_capability`. An open result's disposition follows the stored type:
`inert_text` for text, `inert_image` for images, and the open decoder checks the
image signature again. Both are inert: a Markdown/JSON extension is not permission
to render HTML, execute code, launch an application, or dereference a URL, and an
image is only ever pixels. Unsupported media/extensions (including SVG), invalid
UTF-8, NUL, and control characters other than tab, CR and LF in text return
`unsupported_capability`. Other binary/HTML/SVG/archive and larger-transfer support
is unavailable. The limit is an explicit local control-
channel limit, not an invented bulk-stream capability. Canonical base64 is
bounded to 174,764 characters; noncanonical padding and decoded-size overflow
are rejected. The maximum supported request fits the channel's 256 KiB control
frame bound without a new transport.

Display names are ASCII, 1–128 characters, begin with a letter/digit, and
contain only letters/digits, dot, space, underscore and hyphen. Path separators,
colon, `..`, leading dot, trailing dot/space, control characters and reserved
Windows device names are refused. Display metadata never chooses a storage
path. Clients supply bytes they already possess; the host never reads an
arbitrary caller-named file. Open returns authorized bytes and an opaque UUID,
never an absolute path, `file:` URL, public URL, bearer download token, or OS
launch receipt.

### Local authority, bounds and removal

The scope-partitioned SQLite database lives below
`<dataDir>/dev-runtime/attachments/<sha256(account,workspace,node)>.sqlite3`.
Its directory is owner-only, files are owner-only regular files, and database
opens use SQLite's no-follow flag. Unsafe/symlinked directories, database files,
journals, or key files refuse rather than being followed. The host reads the
existing owner-only 32-byte device key without minting, rotating, deleting, or
changing it; an unavailable key is `capability_unavailable`. As in the current
[local-content implementation](./local-content.md), this key remains file-backed,
not an OS-keyring claim.

HKDF-SHA256 derives a scope-specific attachment key with a fixed versioned
context. Per-record AES-256-GCM uses a fresh nonce and associated data binding
schema version, full scope, session, generation and attachment UUID. Filename,
content digest and bytes are sealed together. Schema and owner-header initialization
commit atomically; unrelated or future SQLite schemas are retained unread rather
than adopted or reconfigured. The owner header is authenticated;
a re-labelled/copied database or ciphertext cannot open in another scope.
Request fingerprints and transcript-outbox metadata use a separate derived MAC
key. Errors and channel audit entries contain stable error codes and identity
facts, never filenames, content, encoded bytes or host paths.

Each scope retains at most 256 records, including removal tombstones, and at
most 16 MiB of live decoded bytes. Quotas are checked inside the write
transaction. Before counting, the host authenticates every retained record and
checks its sealed state and byte length against the SQLite row; it also
reconciles attachment identities with the authenticated durable outbox. Edited
row metadata, a missing row with retained outbox evidence, or mismatched counts
refuse with `corrupt_state` instead of reducing the quota count. Removal frees live-byte budget, seals a metadata-only tombstone,
and removes byte access. A tombstone keeps its record/idempotency slot, and
reusing its upload key never resurrects content, for at least ten minutes. An
upload that would pass a quota first drops, in its own transaction, the
tombstones older than that whose transcript facts are delivered, and every
record of a conversation that was deleted; a file of a conversation that still
exists is never dropped to make room. After that a repeated removal is
`not_found`, and a repeated upload key is a new upload. When the rest still fills
the scope the upload is `limit_exceeded`, and the canvas says to delete old
sessions that have files. Nothing is dropped while there is room. The existing owner-proven
workspace cleanup path validates the attachment store before any purge, then
removes its records/outbox with that workspace's other native data. It preserves
sibling scopes and reusable device credentials; additional account/node scopes
for the same workspace, unreadable ciphertext, or ambiguous ownership block
cleanup rather than claiming success.

### Idempotency, interruption, ordering and transcript records

Upload requires a nonempty printable idempotency key of at most 128 characters
(letters/digits, dot, underscore, colon or hyphen). Its scope/session/generation-
bound canonical content fingerprint makes a same-content retry return the same
attachment UUID, including after host reopen. Different content or metadata under
that key is `idempotency_conflict`. A successful remove is idempotent by the
bound attachment UUID and returns the same tombstone on retry. Open/remove are
synchronous transactions, so an open that linearizes before removal can return
its authorized snapshot; an open after committed removal returns `not_found`.
The live session generation is checked again immediately before commit.

Pending transcript facts are recovered before a fresh mutation. Upload/remove
atomically commit their encrypted record and a durable transcript outbox item before returning success. Publication uses stable source event IDs
and the canonical session log, then marks the outbox delivered. Interruption
before commit rolls back bytes and outbox together. A retry after commit but
before publication publishes the original event; after publication but before
the delivered marker, canonical dedupe suppresses a second event. The retry key
and content fingerprint are authenticated inside each sealed record, including
tombstones. The outbox MAC covers its prepared/attempted/delivered state; even
rows marked delivered must authenticate before being skipped. An authenticated
prepared row proves no publication was attempted and can publish above any
retained history floor on retry. Before crossing
the event-log commit boundary, the host durably authenticates the publication
attempt. If that attempt's source event is absent from retained history, including
an entirely evicted generation, recovery refuses `recovery_required` rather than
inventing a new event cursor. This also fails closed if interruption happened
between recording the attempt and actually appending the event. Local database
edits without the key cannot substitute retry content or forge a delivery marker.
The repaired draft uses attachment-store format 2; earlier draft stores are
preserved and refused with `unsupported_version`, without automatic migration
of metadata that the old format did not authenticate. SQLite
uses immediate transactions, WAL and full synchronization; each operation closes
its database handle and clears its derived key buffer.

`attachment.added` and `attachment.removed` carry exactly
`{ attachment: ChatAttachmentReference }`. Only authoritative `host` provenance
can assert them; their state must match the kind. They are workspace-private
metadata facts that reference a local upload/removal, not evidence that an
assistant/harness received, opened or understood content. Filenames, content
hashes, encoded bodies, paths and URLs are excluded from transcript payloads.
References preserve their UUID/session/generation and canonical event sequence
on replay; no consumer may treat a transcript reference as an access grant.
Open/remove always reauthorize the bound session at use time.

The production host composition and authenticated local operations are wired.
The dev-view chat canvas consumes upload and remove: a picker and chips for files the
host accepts, with the limits stated before a file is chosen, an upload retried under
one idempotency key after a lost answer, and the words "Stored on this device. Sent with
your next message." beside stored files. Images show as cards with a thumbnail made from
the bytes the canvas itself staged; pasting an image into the composer stages it the same
way. The tray refuses a file that would take the next message past 4 files or 256 KiB
before uploading it. It does not open stored content and keeps no list beyond what it
staged in the current session generation. Other binary/bulk transfer, remote/cloud storage
and packaged owner-journey qualification remain separate integration work. `attachment.added`/`attachment.removed` events are still
not evidence of delivery; a consumer makes no delivered-to-agent claim from them.

### Delivery with a message (2026-11-10)

A message sent from the canvas carries the host ids of the files its tray holds as
`stored`. `dev.session.followUps` `enqueue` accepts an optional `attachmentIds` list:
1 to 4 distinct lowercase UUIDs (`FOLLOW_UP_ATTACHMENTS_MAX`). Only `enqueue` may name
attachments, and the dedicated text-only input transport refuses a message with files
(`capability_unavailable`) instead of dropping them.

- At enqueue the host opens every named file for the exact session generation, through
  the same store `open` path and live-binding checks as `dev.session.attachmentOpen`. A
  missing, removed, foreign, stale-generation or archived-session file refuses the
  whole message; the decoded bytes of all files together are bounded by
  `FOLLOW_UP_ATTACHMENT_BYTES_MAX` (256 KiB) or the message is `limit_exceeded`. A host
  composed without the attachment store refuses with `capability_unavailable`, and so
  does a message with an image when the bound harness is known not to take images.
- The queue keeps only the ids, inside its sealed per-generation state. They are part of
  the enqueue idempotency digest, so a retry naming other files is
  `idempotency_conflict`. `queue.updated` events carry neither ids nor text.
- At `deliver`, before the delivery claim, the host opens the files again (use-time
  authorization). A file removed since queueing refuses delivery plainly with the
  store's code; the message stays `queued`, nothing is claimed and nothing becomes
  ambiguous. The opened content is the snapshot handed over. A message with an image
  bound to a harness without image input is refused the same way, before the claim.
- The harness receives one prompt: the typed text, then for each file a line
  `Attached file: <name> (text/plain, <bytes> bytes)` and a fenced `text` block whose
  backtick fence is longer than any backtick run in the file. Content is inert text; the
  host never interprets, renders or executes it. Display names are already restricted to
  the safe ASCII set above.
- An image is named in that prompt by a line
  `Attached image: <name> (<media type>, <bytes> bytes)` in its place among the files, and
  its bytes ride beside the text, in message order, as the transport's own image content:
  an ACP `image` content block (`mimeType`, base64 `data`) or a Claude stream-json
  base64 `image` block. Image input is the optional `prompt.image` lane capability: the
  ACP driver negotiates it from the agent's `promptCapabilities.image`, the Claude stream
  driver always has it, and a lane without it refuses images (`capability_unavailable`)
  rather than dropping them.
- After the host accepts the message the canvas drops those files from its tray. Their
  stored copies stay on the device until removed, and an unconfirmed upload never rides
  on a message.

## Files and search

The visible Files projection composes the shared UI `Tree`, `TreeRow`, and
`VirtualWindow` contract. The host supplies the complete ordered visible-item
descriptors and owns filesystem/worktree state, expanded paths, activation,
selection policy, and `DevRuntimeService` calls. The shared tree owns treeitem
ARIA metadata, the roving tab stop, arrow-key navigation, and focus handoff for
virtualized rows. Its row-size callback reports each mounted row's actual
border-box block size in CSS pixels; the host uses those measurements for
identity-keyed variable-height range, spacer, and reveal calculations. A focused
row is revealed and mounted before focus moves, while the DOM remains limited to
the viewport, bounded overscan, and the initial measurement slice. Do not assume
a fixed row height: text sizing and zoom may change shared row measurements, and
scroll anchoring must preserve the current item or end position while those
measurements update.

The left utility keeps Files and Source Control as independent panes; their
shared button-group selector is pinned below the pane content rather than
repeating those two destinations in a vertical rail. Browser, Devices, Agents,
and History use the published collapsed SideRail, including its selected
accent and hover/focus labels. Utility separators use the shared resizable
handle with a full-height pointer target and centered grip; their ruler maps
the persisted 240 to 384 CSS-pixel left-pane range and the right pane's 240
CSS-pixel minimum (it has no maximum; the layout keeps a sliver of the centre on
screen) and remains keyboard operable. An empty layout defaults left utility
panes to 240 CSS pixels and right utility panes, including Browser, to twice the
projects sidebar's default width (`SIDEBAR_DEFAULT_WIDTH * 2`, 486 CSS pixels).
This default fills missing preferences only; saved widths continue through the
existing migration and snap rules, with one tolerant exception: earlier builds
wrote their defaults into stored documents on first run, so a stored right-side
width of exactly 512, 480 or 336 and a stored left-side width of 336 or 288
resolve to the current default on decode (a deliberate choice of one of those
widths is indistinguishable on disk, so it resolves too; every other stored
width stays verbatim).

Every operation carries scope, live worktree ID/generation, authorized root,
canonical relative path, and expected file identity where relevant.

MUST reject absolute root substitution, traversal, NUL, symlink escape,
reparse/alias escape, devices, sockets, FIFOs, and cross-worktree access. Use
`lstat`/`symlink_metadata` for classification. Revalidate canonical nearest
existing parent, final target identity, and containment immediately before the
system call; when the platform supports stable directory handles, prefer them.

Defaults:

- directory page: 500 entries;
- editable text: 8 MiB;
- bounded read/preview: 64 MiB with streaming metadata fallback;
- operation timeout: 30 seconds;
- CodeMirror tokenization soft budget: 10,000 lines/5 MiB before reduced mode;
- no recursive copy unless an explicit plan enumerates and validates every
  source/destination under limits.

Inline control-path file content is capped at 256 KiB (`dev.files.read`,
`dev.files.write`, `dev.files.create`), matching the control-payload limit.
Transfers above that cap use the `file-bytes-v1` bulk stream:
`dev.files.readStream`/`dev.files.writeStream` return a `DevStreamGrant`
carrying the worktree root resource, expected file identity, byte range, and
(for writes) declared `byteLength`/`contentSha256`. Stream frames obey the
grant's `maxFrameBytes`; a write whose received bytes fail the declared
length/digest is discarded and reports `file_changed`.

Save compares the expected size and modification time with the current file,
plus device, inode and birth time when supplied. The stream digest checks the
incoming bytes. The host writes an owner-only temporary file in the same
directory, preserves reviewed permissions, fsyncs the file, revalidates the
target before replacement, renames atomically where supported and fsyncs the
directory. A mismatch returns `file_changed` without replacing the file.
The UI offers Reload or an explicit Overwrite.

An editor runs one save of a file at a time, across every pane that shows it. A pane that opens on
another pane's unsaved edits also takes the identity those edits were made on. Overwrite of a file
that was deleted creates it again, with its folder when that is gone too. Reload reads the file before it drops anything, so a file that
cannot be read keeps its edits, and undo brings discarded edits back. An open file with no unsaved
edits follows `git.statusInvalidated` for its folder and shows the new text in place; one with
unsaved edits is left alone, and its next save reports the conflict. The change marks follow a stage
or a commit too, in the app or in a terminal.

Preserve BOM, supported encoding, per-line mixed EOL, final newline, and
permissions. Invalid UTF-8, unsupported UTF-16/other encodings, binary, and
special files are read-only/refused with explanation; never silently normalize.

Search uses supervised `rg` with fixed argv flags and authorized cwd. Query is a
single argv value, not shell text. Defaults: 10,000 matches, 50 MiB scanned
result budget, 1 MiB emitted result bytes (paths and previews as the reply carries
them, not ripgrep's raw lines), 30 seconds, 1,000 files with matches;
return partial/budget reason. Dotfiles are searched, `.git` is not. A pattern ripgrep
cannot read, or a search that timed out with nothing found, is an error rather than an
empty page. Match columns and ranges count characters, not bytes. Cancellation terminates only the owned `rg`
process; it is not exposed to callers, and that is deliberate. A search read is
a bounded page — the caps above, plus the caller's own `limit` and cursor — so
the run a client would want to cancel is already bounded by the budget that
would motivate cancelling it, while a cancel handle would need the command frame
to carry an identity the provider can address and to survive the client
forgetting it. Clients abandon a page by ignoring its reply and issuing the next
query; the provider finishes at most one bounded run. A fallback obeys equal or
stricter limits.

### Shipped provider slice (M12 #399)

The desktop shell registers the control-path files/search operations
(`dev.files.list`, `stat`, `read`, `write`, `create`, `rename`, `delete`,
`copy`, `search`, `openExternal`) plus the bulk-stream grants
(`dev.files.readStream`, `dev.files.writeStream`) and the recursive/overwrite
plan-commit pairs (`dev.files.renameOverwritePlan`/`Commit`,
`dev.files.deleteTreePlan`/`Commit`, `dev.files.copyTreePlan`/`Commit`)
against the worktree service's canonical roots through a narrow
worktree-resolution seam. `dev.files.openExternal` is the one handoff that
leaves the runtime: the caller may name an `applicationId` from the
applications the node reports and a `line`/`column`, an application outside
that list is refused by name (with the available ones in the message), the
opener receives the target as data with no shell in the path, a target that
would run rather than show when opened with no application named (a
launchable type, a macOS bundle, or an executable file that is not a known
document or media type, or off macOS a source type) is revealed in the file manager instead, a
named terminal opens at the folder a file is in, and the reply
carries `position` only when the handoff confirmed it opened there — asking
for a position is not evidence that the editor landed at one. The provider re-proves the gate independently of it:
envelope resource kind `workspace_root`, id, and live generation must match a
registered ready worktree; each `WorkspacePath` must pin that worktree's root
identity (cross-worktree substitution is `unauthorized_root`); the canonical
grammar is re-validated; every symlink component is `symlink_rejected` (final
symlinks are never followed); FIFOs/devices are `special_file_rejected`;
containment is re-proven from the deepest existing ancestor immediately before
each system call. Writes are CAS (`file_changed` carries the current mtime/size
facts, no content) through an owner-only same-directory temp file, fsync,
atomic rename, reviewed-permission preservation, and directory fsync; explicit
`lf`/`crlf` policies never move a BOM. The worktree root itself is spelled `.`
in `WorkspacePath.relativePath` (the only permitted `.` segment); renames and
copies of files use hardlink-based fail-if-exists so a lost race is `path_collision`
that names the destination, never an overwrite. Search probes `rg` per call and
reports `capability_unavailable` with install guidance when absent; matches,
files with matches, emitted bytes, and the 30-second budget each terminate only
the owned `rg` process. Errors and logs carry identity facts and paths — never
file contents or credentials.

Bulk `file-bytes-v1` stream (gateway attach): the command halves mint
single-use grants bound to the authenticated channel identity, the
`workspace_root` resource at its live generation, and the CAS-pinned file
identity (`readStream` also carries the byte offset/length; `writeStream`
declares `byteLength`/`contentSha256` and is byte-exact — `lf`/`crlf` policies
are control-path-only and refused with `invalid_state`). Grants expire in 60 s
and are consumed by one attach; without a composed full-duplex gateway the two
stream operations stay unregistered and typed-unavailable. The attached read
direction re-proves worktree and file identity at attach and between credit
windows, then pumps `data` frames capped at the grant's `maxFrameBytes`
(64 KiB), with sequence numbers equal to byte offsets and at most 1 MiB of
unacknowledged credit in flight. The attached write direction appends
generation-stamped `input` chunks to an owner-only same-directory temp file,
fsyncs, verifies the declared length and SHA-256 digest, re-proves the pinned
identity, preserves reviewed permissions, and renames atomically into place;
any mismatch, overrun, or post-mint drift discards the temp and reports
`file_changed` — the target is never partially written.

The signed desktop stream relay preserves canonical server `heartbeat` and
`resync` frames. The renderer validates their exact keys, UTC observation time,
canonical decimal cursor within the uint64 range, and registered resync reason
through the same pure
`dev-runtime-control` decoder used by `decodeDevStreamFrame`; rollover calendar timestamps and malformed controls
fail the relay instead of refreshing terminal liveness. This decoder does not
load the operation registry. Outgoing relay commands remain direction-bound.

Client attach (desktop stream relay): the desktop renderer activates the bulk
stream through `DevRuntimeService.streams()` without binding a second
WebSocket — the launch bootstrap is consumed once per page, every handshake but
a credential renewal mints a NEW channel, and grants are caller-channel-bound, so a per-transfer
WS channel would be refused (`identity_mismatch`) and would evict the page
channel from `MAX_ACTIVE_CHANNELS`. Instead the injected bridge signs the
attach proof under its channel secret inside its closure (the secret never
crosses into `apps/web` or `packages/dev-view`), and a shell-side relay
(`apps/desktop/shell/src/dev-runtime/stream-relay.ts`, composed in the shell
entry) runs the exact gateway attach contract on the page's own channel:
authority `attachStream` consumes the grant (single-use, 60 s, channel-bound,
replay-protected, capability-gated via the registered-provider check), client
frames pass the gateway's `createStreamInbound` discipline, and the real
registered provider byte-halves pump an in-memory session. Frames cross to the
renderer on the signed event path and return on the signed legacy invoke path
(both bounded control transports; byte-bearing frames carry base64 within the
frame bound, and client frames are delivered strictly in send order). The
shared `createStreamInbound` validator enforces the write direction's
byte-offset contiguity itself (first chunk at the grant's `fromSequence`,
every later chunk at the running offset end) — the relay applies it verbatim
and no longer defers ordering to the provider; the provider keeps its
byte-exact atomic-write guarantees (non-contiguous or overrun input still
discards the temp and reports `file_changed`). The editor and files
flows open/save stream-backed only when the transport binds; absence of the
bridge seam falls back to the bounded control path, and refused binds surface
typed `capability_unavailable`/relay errors, never strings.

Overwrite renames are the one sanctioned clobber and ride an explicit
plan/commit pair: the plan requires an existing destination (a free target
belongs to `dev.files.rename`), pins BOTH identities — the moving source and
the colliding destination named in the plan — and refuses a destination inside
the source directory; the commit re-proves both pins immediately before the
atomic rename. Recursive deletes and copies are bounded plan/commit pairs: the
dry run enumerates every item (depth ≤ 64, ≤ 5,000 items, copy volume ≤ 256 MiB,
per-file 64 MiB) into per-item steps carrying mtime/size facts, refuses any
symlink or special file inside the tree outright (links are never followed
out), and requires an explicit confirmation id for deletes; the commit re-walks
and re-proves the whole tree against the plan (and the destination still free
for copies) before deleting children-first or copying via atomic create-new,
and refuses with `plan_stale`/`file_changed` on any drift. Plans expire after
10 minutes; commits verify the plan digest and are single-use.

Quick-open (#399 residue) is a keyboard-first files-pane affordance:
Ctrl/Cmd+P (or the toolbar action) opens a pane-local picker over the file
paths already loaded into the tree, ranked by a pure fuzzy model — in-order
subsequence matches score consecutive runs, path/word boundaries, and
filename-part hits highest, and text typed as it stands in the path counts as one
run, so a full file name comes first; ties break by shorter path; results are bounded
(20). Selecting a result opens the file through the same identity-pinned
`onOpenFile` path as tree selection; nothing in the picker grants authority.
V1 ranks only loaded paths by design — a prebuilt index over the whole
worktree (paged provider-side) is a future slice.
The picker composes the shared `CommandDialog`/`Command` input and list
primitives for listbox semantics, active-option announcements, keyboard
selection, and focus restoration. Its built-in filter stays disabled so the
files pane's fuzzy ranking and loaded-path boundary remain authoritative.

## Local git and diffs

Git commands run through the per-repo mutation/read scheduler with argv arrays,
`--` before paths, NUL-delimited machine formats where available, locale-fixed
output, bounded time/output, and typed parsers. Filenames beginning with `-`,
Unicode, and newlines remain representable.

Included local operations: status, branch/upstream/ahead-behind, history,
worktree/base/checkpoint diff, stage/unstage file/hunk, explicit discard plan and
commit, local commit, fetch, and namespaced checkpoint refs.

Destructive operations use plan digests and exact path/hunk previews. Checkpoint
restore is never automatic. Patch generation/parsing runs off the UI thread;
large/binary/generated diffs use bounded plain-text/metadata fallbacks.

Remote URLs are redacted before DTO, cache, log, or UI. Preserve full nested
namespace paths; never truncate GitLab subgroups. Embedded user-info is removed.

### Shipped provider slice (M12 #399)

The desktop shell registers the local-git operations (`dev.git.status`,
`history`, `diff`, `stage`, `unstage`, `commit`, `fetch`, `checkpoint`,
`discardPlan`/`discardCommit`, `restorePlan`/`restoreCommit`,
`hunkStagingPlan`/`hunkStagingCommit`) over the worktree
service's canonical roots, through the bounded argv-only runner with
`LC_ALL=C`, `GIT_TERMINAL_PROMPT=0`, `GIT_OPTIONAL_LOCKS=0`. Status parses
`--porcelain=v1 -z --branch --untracked-files=all` (unmodified sides are
reported as `.`; untracked entries carry `?`); the compare-and-swap commit
fingerprint is the sha256 of `git ls-files --stage -z`, and a mismatch is
`stale_version` with no side effect. History and diffs use NUL-delimited
machine formats with cursor paging; `diff-tree --root` serves commit diffs;
diff lines carry a renderer budget and truncate explicitly. A `worktree` diff of
one untracked file is all added lines (`diff --no-index /dev/null`); its only
hunk is the file, so the pane's Stage hunk stages the file. Checkpoints are
commits built through a temporary index (`read-tree`/`add -A`/`write-tree`
under `GIT_INDEX_FILE`), published as
`refs/adea/checkpoints/<worktreeId>/<checkpointId>` — the branch and the real
index are never touched. Those refs had no lifecycle, so an abandoned worktree
kept every snapshot it ever took; `dev.git.checkpointPrune` is the explicit
bound — it keeps the newest `keep` refs for one worktree, deletes the rest,
and reports both lists by checkpoint id, touching nothing but those refs. Restore and discard are plan/commit pairs whose
envelope resource is validated against the plan's bound worktree and
generation before digest evaluation; discard restores the worktree from the
index, so staged changes stay staged, and refuses untracked and intent-to-add
paths, and a path whose place an untracked file or folder took, as plan
blockers (explicit deletion stays out of the plan); restore sources only
the checkpoint ref, never moving HEAD. Fetch reports `for-each-ref` before and
after maps for the named remote and fails `remote_unavailable` with
credential-redacted errors.

Hunk-level staging (#399 residue) rides the `hunkStagingPlan`/`hunkStagingCommit`
pair. The plan body carries structured `DiffHunk` selections (≤ 200) plus a
`stage`/`unstage` direction — the client only NAMES hunks (path plus `@@`
header quadruple), never patch text. The provider re-runs the authoritative
diff over the exact pre-image `git apply --cached` will read (index↔worktree
for `stage`, HEAD↔index for `unstage`), builds the patch by slicing git's own
output verbatim — headers, context, and `\ No newline at end of file` markers
included; hunks the fresh diff cannot locate fail `stale_version` before any
plan exists. The plan stores the exact patch (bounded) with the generation,
index fingerprint, and digest; the commit re-proves generation and index
(`stale_generation`/`stale_version` on drift) and applies the patch offline
through fixed argv (`git apply --cached [--reverse] --whitespace=nowarn`)
with the patch on stdin — never an argv value, never shell text. Dropped
hunks rely on git's context matching; an application failure is typed
`invalid_state`. Commits are single-use and reply with the re-read status.

### Watcher-driven status invalidation (M12 #399 residue)

`dev.git.status` stays authoritative and stateless; the watcher lane makes a
consumer's status cache honest when the tree moves underneath the pane. It
is an invalidation source only: it holds no status and runs no git beyond the
ignore answers below, and each consumer re-reads `dev.git.status` when told.
Concurrent `dev.git.status` reads of one worktree share the git run already in
flight; nothing is kept once a run completes, and a movement the watcher reports,
or a tree-moving mutation, stops later reads from joining a run that began before
it. One bounded watcher per ready
worktree root watches the worktree recursively (and, for a linked worktree or a
submodule, the git folder its `.git` file names, since a stage or commit there
touches nothing under the root; its entries count as `.git/` ones) through a
deprecation-safe handle factory: a platform that cannot watch, or a handle that errors
mid-stream, degrades exactly once to a stat-fingerprint lane
(root/`.git/HEAD`/`.git/index` facts, no subprocess, no traversal) checked no
faster than the watcher/status floor (60 seconds) and only demand-driven from
`dev.git.status` reads — there is no steady per-row subprocess polling.
Events that cannot move status are dropped before coalescing: under `.git/`
only the index, `HEAD`, the merge-state heads, `packed-refs`, `config`,
`info/exclude` and `refs/**` count (object, log and lock writes do not). A path
under a top-level directory is dropped only once git has answered that the
directory is ignored and tracks no file beneath it (`git check-ignore` plus
`git ls-files`, at most four answers sought at once, cached per directory and
forgotten on any `.gitignore`, `config`, `info/exclude` or index change); until
then, or on any doubt, it invalidates, so an edit to a tracked file is never
lost. There is no name-based exemption: nested build folders such as
`apps/web/dist` or `node_modules` invalidate unless git's answer for their
top-level directory says ignored. An event without a filename always counts. Bursts coalesce for 500 ms into ONE
invalidation, and the named limits live in `STATUS_WATCHER_LIMITS`
(`coalesceMs`, `fingerprintMinIntervalMs`, `changedDirectoriesMax`). Each
invalidation names the directories its burst changed (`directories`): the
worktree-relative parent of every counted path (`''` is the root), sorted and
deduplicated, or `all` when the burst is not known path by path (an event without
a filename or naming the root itself, more than `changedDirectoriesMax` (64)
directories in one window, a manual invalidation, a degraded check or a
re-fence). The list only narrows what a consumer that holds directory listings
re-lists; status is still re-read whole. Every event carries the worktree
generation it was produced under; a re-fence announces the new generation
(`refenced`) so consumers re-resolve before trusting what they cached.

Constructed in production: the git registrar owns the lane. On every git
dispatch, the live-worktree resolution that already re-proves
scope/generation/lifecycle also reconciles the watcher map: the first ready
sighting constructs and starts the watcher (recursive `fs.watch` through the
production handle factory and the `setTimeout` coalesce scheduler), a moved
generation `refence`s the watcher, and a disappeared or non-ready record
stops the watcher and discards it. No git command names a removed worktree again,
so removing a project, and starting any new watcher, also stops the watchers
whose record is gone or no longer ready — a watcher's lifetime is the
worktree's live/generation state, with no polling and no second lifecycle
authority. Tree-moving
mutations (stage, unstage, commit, discard, restore, hunk staging)
additionally invalidate through the manual lane to skip watcher latency. A
platform that cannot watch degrades exactly once — typed `mode: 'degraded'`
on the registrar's `statusWatchers` snapshot view — and the command surface
is unaffected. Watcher lifecycle events fan out to the shell event bus as
`git.statusInvalidated` (secret-free), and the Dev View consumers mirror the
contract renderer-side: the source-control pane's status cache and the files
pane's marker cache are generation-fenced client caches that go UNDEFINED on
invalidation or a failed refresh — never stale-fresh — and repopulate only
through the capability-checked dispatch. Pinned by
`apps/desktop/tests/git-status-watcher.test.ts` (the unit contract plus the
constructed production lane) and
`packages/dev-view/tests/status-cache.test.ts` (the client contract).

The renderer consumes the invalidations as PUSH, not only as pull (M12): the
desktop `DevRuntimeService` exposes an optional `events()` subscription surface
(`DevEventSubscription`) that delivers `git.statusInvalidated` over the
gateway's existing signed event stream through the bridge's existing
`listen` seam — the bridge contract is not widened. The surface is typed
(`DevGitStatusInvalidated`: worktree, generation, revision, reason, and the
optional changed `directories`),
capability-checked (a scope is subscribed only when its capability snapshot,
read through the authenticated command path, grants `dev.git.read`; a refused
probe subscribes nothing — fail closed), and generation-fenced. SSE payloads
are transport bytes: the surface structurally validates each payload before
delivery and drops a malformed frame rather than trusting it, while tolerating
additive payload fields. A malformed or oversized `directories` (not an array of
strings, more than 256 entries, an entry over 4,096 characters) widens to `all`
rather than dropping the invalidation, and an absent one, from a shell that
predates it, is read as `all`. Consumers decide through one shared pure predicate
(`pushInvalidationDecision`): a same-generation `tree_changed`/`degraded`
event invalidates the cache and repopulates through the capability-checked
pull, a moved generation re-resolves the worktree context (a re-fence), and
another worktree's event plus the watcher's own `refreshed`/`stopped`
bookkeeping are ignored. A push never carries status bytes, so pull remains
the correctness path; when the event surface is absent — a web non-desktop
runtime, or a bridge predating the listen seam — panes keep generation-fenced
pull unchanged.

All subscribers share one bridge listener: the surface opens the
`git.statusInvalidated` transport with the first admitted subscriber, decodes
each frame once and fans it out, and closes it when the last subscriber leaves.
The capability gate and the service's `capabilitySnapshot` share one
`dev.capability.snapshot` read per scope: concurrent callers share the
in-flight read, and a granted reply is reused for a short TTL (2 s); a refused
or failed read is never cached.

The Files and Source Control panes bind to the selected session's worktree and
follow it: they stay mounted across a session switch, so the worktree id is part
of their context source, and a change clears everything the pane held (tree,
expanded folders, markers, status, history, diff, pending confirmations) before
re-resolving. When a session's worktree is named, the context resolves to that
worktree only: a worktree that is missing, archived or not `ready` yet leaves
the pane in its not-ready state and re-checks on a capped backoff — it never
falls back to another ready worktree, because every later stage, commit,
create or delete would land there. A selected project with no session and no
checkout known (a folder that is no Git repository) shows none for the same
reason. Only a pane with no session, project or worktree selected takes the
first ready one. The desktop's `dev.worktree.list` reports a record that is
still `ready` but whose root folder no longer exists on disk as
`recovery_required` (the stored record is unchanged), so no pane binds to a
deleted root. Resolution pages `dev.worktree.list` (bounded) and checks
each item's shape rather than casting the reply. Every renderer read is
latest-wins: a context load, status read, history read or diff read that a
newer one superseded publishes nothing. Push invalidations are coalesced for
150 ms into one status read, a refresh re-reads the root and every open folder
off-screen and publishes once (open folders stay open; the status read happens
once per refresh), and independent reads (tree and markers; status and
history) run in parallel. The open-folder re-list that a push asks for is
debounced separately: it waits 250 ms after the last push (a trailing debounce),
then re-lists depth by depth with four folders in flight. It re-lists only the
open folders that the burst's pushes named in `directories` (every open folder
when any of them said `all`); an open folder that a re-listed parent no longer
lists is dropped, so one renamed or deleted away needs no event of its own.
Refresh is not debounced and re-lists every open folder.

The shell bridge's legacy SSE subscription token is event-scoped. The
`POST /__adea/events-token` request MUST authenticate the channel and mint a
single-use token bound to the exact non-empty event name in its JSON body. The
`GET /__adea/events` request MUST present the same trusted origin, channel,
credential, token, and event query value; the authority MUST reject a missing,
expired, replayed, or differently named event before opening the stream and
MUST consume the token before subscribing. After validation, the gateway passes
that validated event value directly to the subscriber. A token minted for one
event therefore cannot be substituted into another event stream. Every delivery
re-checks that the subscriber's channel still stands: once it is revoked or
expired the stream closes instead of carrying the event.

A page holds ONE event stream. A browser allows about six connections to the
shell's origin and each stream holds one for as long as it is open, so a stream
per listener (the native menu, the sign-in callback, git status, and one for
every terminal) used all of them with two terminals open and every later
`/__adea/invoke` request then waited for a free connection for good. The bridge
therefore opens `GET /__adea/events` once with `mux=1`, and a multiplexed stream
names the event on every frame (`{"event", "payload"}`). Each further event is
added to, or removed from, that stream with a signed
`POST /__adea/events-subscribe` request (`{"event", "subscribed"}`), which MUST
authenticate the channel exactly as `events-token` does and MUST change only the
stream of the channel that signed it; it answers 409 when that channel holds no
stream. A channel holds at most one multiplexed stream, a newer one replaces it,
and one stream carries at most 64 events. Because the stream's token is single
use, the bridge opens a dropped stream again with a fresh token (backing off
from 1 to 30 seconds) for every event still listened for.

### Off-thread diff rendering (M12 #677 residue)

The Dev View bundle owns one module worker for the source-control diff pane:
the fetched `DiffHunk` page's grouping into per-file hunk lists and every
hunk's bounded line payload are computed in the worker
(`packages/dev-view/src/source-control/diff-render.worker.ts`) and the pane
renders from the worker's reply. The boundary's contract: the worker is
constructed lazily through an injectable factory; every message is pure data
that survives structured clone; and every failure path — a worker that cannot
be constructed, errors mid-flight, misses its 4-second deadline, refuses the
page, or answers with a malformed frame — degrades EXACTLY ONCE to the typed
main-thread path, which runs the SAME pure compute (`computeDiffRender`), so
the fallback result is identical to the worker's. `render` always resolves
with an outcome that names how it was produced (`worker` | `main-thread`);
there is no silent hang and no unhandled rejection, the surface states the
degraded mode, and dispose answers in-flight renders instead of stranding
them. Keyboard diff flows are anchored on the hunk bar buttons themselves:
j/k move hunk to hunk across file boundaries, n/p move file to file, both
clamp at the diff's edges, modifier chords stay reserved for the workspace
shortcuts, and Enter activates the focused hunk's own stage/unstage button —
no focus-managed layout element. The editor's save-conflict lane is the
UI-lane twin of the provider's compare-and-swap: the surface classifies the
`file_changed` refusal (a live terminal or other external writer changed the
file between read and save), keeps local edits, and offers exactly the two
resolution records — Reload (discard local edits, re-pin to the disk
identity) and Overwrite (re-pin to a freshly observed identity, then retry as
a new CAS) — with the pinned-identity chain continuous across saves.
Pinned by `packages/dev-view/tests/diff-render-model.test.ts` (the boundary
contract, injected duck-typed workers), `diff-navigation.test.ts`, and
`save-conflict.test.ts` (the concurrent-edit flow).

### Local review notes (#395)

The Source Control pane's diff dock (local, uncommitted changes; not the
hosted pull/merge request review of the source control app, whose comment and
stage behaviour is unchanged) lets a person anchor review notes and send them
to the agent that owns the worktree as ONE follow-up. The model is
`packages/dev-view/src/source-control/review-notes-model.ts`; delivery is
`review-send.ts`; no host operation is added.

- **Anchors.** A note covers one line, a run of up to 200 lines of ONE hunk
  (selected with the mouse, or the hunk's changed lines from the hunk's
  note button and narrowed with the composer's first/last line fields), or a
  whole file. It records the diff mode (`worktree`|`staged`), path, a rename's
  old path, the side (`new` whenever any selected line exists there, `old` for
  deletions only) and line range, the HEAD and index SHAs the last status read
  reported, the run's line count, first line and an FNV-1a digest of the
  prefixed run, and an excerpt of at most 8 lines of 200 characters with
  controls (tab aside) replaced.
- **Revalidation.** Whenever status is re-read the pane reads the whole
  working-tree and staged diffs (first page, `limit` 2000) and checks every
  note: its exact run at its own range in its own mode is `current`; exactly
  one occurrence elsewhere (moved lines, the hunk staged or unstaged, the file
  renamed) is `reanchored` and the note says where it moved; none, or more than
  one, is `stale` (`lines_changed`, `ambiguous`, `file_gone`). A file missing
  from a partial page is `unchecked`, not gone. A stale note is never drawn
  under, or sent against, another line: the person edits it, keeps it as a
  file note, or removes it.
- **Drafts.** Up to 50 notes per worktree, each at most 4,000 characters, are
  written through on every change to this device's `localStorage` under
  `adea.dev-review-notes.v1:<account>:<workspace>:<node>:<worktree>` (at most
  256 KiB); entries untouched for 14 days, damaged entries and unreadable
  stores are dropped on load. Nothing is uploaded. A worktree switch lets the
  pane's copy go; stage, unstage and diff navigation keep every note.
- **Target.** The candidates are the selected project's sessions bound to the
  pane's worktree that are not completed, failed, cancelled or archived and have
  a canonical generation. The only one owns the review by identity; with
  several the person must choose, and a choice resolves only while that exact
  session id and generation are still live. With none, Send is disabled.
- **Message and delivery.** Send review re-reads both diffs, composes the
  message (a header naming branch and HEAD, then each current or re-anchored
  note with path, rename, side, range, diff mode, excerpt and text; stale and
  unchecked notes stay behind) within `FOLLOW_UP_TEXT_MAX_BYTES`, dropping
  excerpts from the last note backwards and refusing (`too_long`) rather than
  cutting a note, and shows it for confirmation. Confirming re-checks that the
  resolved target is still the composed one, then performs one
  `dev.session.followUps` `read` and `enqueue` for that session generation
  and, only when the snapshot says `delivery: 'ready'` and the review is the
  queued head, one explicit `deliver`. An enqueue refused with a definite code
  sends nothing; an unknown outcome counts only when a fresh `read` lists the
  review's message id. There is no PTY fallback and no other session.
- **Acknowledgement.** The host's enqueue acknowledgement clears exactly the
  sent note ids at the revisions that were sent; notes added or edited while the
  send was in flight stay. A queued review that was not handed over stays in
  the session's follow-ups, where Chat shows it to send or remove.

Pinned by `packages/dev-view/tests/source-control-review-notes.test.ts`
(anchors, revalidation, renames, deletions, stage moves, storage, bounds,
targets, delivery outcomes) and `source-control-review-pane.test.tsx` (the
pane flow: compose, reload recovery, refused and accepted sends, explicit
choice among several sessions).

### Change attribution (#405)

The Source Control diff marks each ADDED line with its recorded origin, from
evidence only; it never classifies text by style and is not git blame (which
stays separate and unchanged).

- **Agent evidence.** When an ACP tool call's `diff` content records a
  `files.changed` set, each file may carry `addedLineDigests`: the concatenated
  first 16 hex digits of the SHA-256 of each attributable line the call's diffs
  introduced for that file (lines of `newText` not matched by an equal line of
  `oldText`, counted as a multiset; trailing whitespace dropped; a line is
  attributable when it has at least four non-space characters and a letter or
  digit). At most 512 digests per file and 2,048 per set; the decoder refuses
  anything else (`packages/types/src/dev-runtime-activity/attribution.ts`). No
  line text, count or range is recorded, and nothing leaves the device beyond
  the existing event's `workspace_private` classification. A harness that sends
  no diff content, PTY or terminal-fallback runs, and plain shell writes
  produce no evidence.
- **Your edits.** A save from Adea's editor records the digests of the lines it
  added against the text the editor last loaded or saved, in this device's
  `localStorage` under `adea.dev-attribution-saves.v1:<account>:<workspace>:<node>:<worktree>`
  (at most 200 files, 20 saves per file, 512 KiB; 30-day expiry). A save in
  another pane of the same document is recorded once, by the pane that saved.
- **Reading.** Opening a file's diff reads `dev.session.history` (the
  existing `dev.session.read` path, newest first, up to 4 pages of 500 events)
  for at most 8 sessions of the selected project bound to the pane's worktree
  and not archived, at their current generation, and keeps only
  `files.changed` events with `source: 'acp'` and `confidence:
  'authoritative'`. A session that cannot be read contributes nothing and the
  dock says some history was not read. The read is cached for 15 seconds per
  worktree and session set.
- **Matching.** An added line is `agent` when its digest is in agent evidence
  for the same file (or a rename's old path), `human` when it is in editor-save
  evidence, and `unknown` otherwise or when the line is not attributable. When
  several records match, the most recently observed wins (event `occurredAt`
  against the save time); agent records tied at that moment name every
  session. Deleted and context lines are not attributed. Consequences: a moved
  line keeps its origin; an edited line, a rebase or an external rewrite that
  changes the text loses it; identical text written outside Adea after a
  recorded edit still matches that edit (the evidence is the text, not the
  write), which is why trivial lines are excluded. Older session generations
  and history beyond the pages read are not consulted.
- **Surface.** An agent line has an info-coloured leading edge, your edit a
  success-coloured one, and the words (`Agent (<session>): `, `Your edit: `,
  `Origin unknown: `) are a visually hidden prefix. A filter (All lines, Agent
  lines, Your edits, Unknown origin) hides hunks with no added line of that
  origin, and each attributed session is listed with its line count as a link
  that opens it.

Pinned by `packages/types/tests/dev-runtime-activity.test.ts` (the digest
contract), `apps/desktop/tests/dev-runtime-acp-event-producer.test.ts` (the
producer) and `packages/dev-view/tests/source-control-attribution.test.tsx`
(the rules, the bounded read, the pane).

### Canonical byte encoding in proofs

The command-proof canonical JSON encodes a `Uint8Array` body field (the
registry DSL `Uint8Array<=N`) deterministically as the tagged lowercase-hex
string `u8:<hex>`, so byte-carrying commands (`dev.files.write`,
`dev.files.create`) proof byte-identically on both sides of the channel. On the
JSON wire the page's bridge sends that field as
`{ "type": "Uint8Array", "base64url": "…" }`; the channel authority turns it back
into bytes before it decodes the frame. The encoded bytes count against the
256 KiB control body, so the editor saves files over 180 KiB through
`dev.files.writeStream`.

## Harness registry and launch

M10 discovery produces installations with stable ID, runtime node, executable
identity/path label, protocol, version, auth state, health, capabilities,
available models, freshness, and update state. Parser inputs are bounded to
1 MiB, 1,000 models/commands, 64 KiB per label/record, and 10 seconds unless the
upstream M10 contract is stricter.

Preferences are versioned by account/workspace/runtime node: enabled, order,
global default, per-project default, preferred AgentProfile/model/options.
Credential values are never stored. A disabled, missing, unauthenticated,
incompatible, stale-unverified, or unhealthy installation is never
auto-launched.

Discovery executes a harness CLI (its version, model listing and ACP probe)
only for the family a person launches, signs in to, installs or updates, or for
every family on an explicit rescan (`dev.harness.inventoryRefresh` with no body
or `probe: 'all'`). Automatic scans (desktop start, opening a chat, a stale
refresh) send `probe: 'none'`: they detect installs on disk, read auth and ACP
availability, and keep the last observed version, models and health for the same
executable. An inventory read starts one behind its reply when the observation is
stale, the last scan is over 30 seconds old, or no harness is known (at most once
a second), so a harness installed in a terminal shows without Rescan. An install
found on disk and never probed has no version and is not
launch-eligible until a launch or rescan probes it, so an unused harness is never
run by Adea, and its OS approval is never requested, unless the person asks.
`dev.session.launchHarness` naming such an install probes its family first, so
the client's default (the person's first installed harness in Settings ›
Machines › Harnesses) starts even when it was never run, instead of the next
harness down that happened to be probed earlier.

Before a terminal harness starts, the app trusts the session's own folder (the
project's checkout or an ADEA worktree) in that harness's config, with the record
the harness writes when the person accepts its trust prompt: Claude Code's
`projects[<folder>].hasTrustDialogAccepted` in `.claude.json`, Codex's
`[projects."<folder>"] trust_level = "trusted"`, Gemini CLI's
`trustedFolders.json`. Other keys are kept, an existing answer stands, and a file
that cannot be read or written is skipped. A Sandbox's guest trusts its working
folder for Claude Code and Codex as the sandbox is made.

Launch transaction:

1. verify scope, eligible node, ready worktree, generation, and leases;
2. resolve default installation, executable identity/version/auth/capability,
   AgentProfile version, model/options, and resume support, and the active
   workspace's harness account binding for the installation's family
   (Workspace connections: `device_default` when unbound; a bound account that
   cannot be used refuses `auth_required`); a bound account delivered into the
   launch satisfies a `required`/`unknown` native auth state, never an
   `expired` one;
3. idempotently create/attach the canonical `RuntimeSession` and acquire leases;
4. wait for authenticated shell readiness;
5. launch argv/cwd/sanitized environment. Workspace-bound credential delivery
   is temporarily unavailable: a new workspace-bound terminal launch refuses
   before reading the secret or starting a process. Restoring it requires a
   verified credential-release fence and safe failed-admission cleanup;
6. attach native/ACP, else authenticated hook, else mark terminal fallback;
7. compile the session workspace's memory preamble (ADR 0012) and deliver it
   with the initial prompt through native/ACP, harness API, the harness's
   command line, or guarded PTY in that order, recording
   acknowledgement/provenance;
8. publish status/history.

A timeout/ambiguous acknowledgement does not retry prompt delivery blindly.
The user chooses reconcile/retry after querying session truth. Partial failure
retains ready worktree and terminal.

Account resolution and auth/health eligibility precede every structured process
spawn, including explicit `dev.harness.acpConnect`. A refusal starts no child
and creates no connection or run when admission fails before dispatch.
After an awaited handshake or terminal spawn, the host rechecks the session's
generation, archive/worktree state, installation identity, and account binding
before creating a run or sending a prompt. A stale structured launch closes
only its own returned connection; a terminal remains owned by the terminal
runtime, with no prompt delivered and no run fabricated by this register.
Initial prompt delivery is pinned to the admitted connection or explicit
terminal intent, never a different connection that became ready meanwhile.
Unbound device-local/guest launches retain
the harness's own sign-in and do not require an Adea account. Structured
drivers have no workspace-credential delivery seam, and terminal delivery is
temporarily deferred. A new launch resolved to a workspace-bound account
refuses `capability_unavailable` on either path rather than substituting ambient
device credentials. Existing matching active runs are returned idempotently;
that return does not deliver a new initial prompt.
Pre-dispatch refusals do not unseal a secret; all refusals leave the workspace
binding unchanged.

Changing AgentProfile does not silently select credentials. Changing harness
does not rename the profile. A linked donor persona's inherited provider/model
behavior is not the Adea identity model.

### Gemini CLI (adea#450)

Gemini CLI is driven over its own ACP server, `gemini --acp`
(`--experimental-acp` is its deprecated spelling). Checked against
@google/gemini-cli 0.74.1; hermetic qualification in
`apps/desktop/tests/gemini-dev-view-qualification.test.ts` against a stand-in
that sends the same messages (`tests/fixtures/gemini-cli.ts`).

- **Eligibility.** 0.36.0 is the first release with `--acp`; an older one is
  `incompatible_version` and is never started for models. Signed in means any
  one of: `<GEMINI_CLI_HOME or HOME>/.gemini/oauth_creds.json` or `.gemini/.env`
  exists, `GEMINI_API_KEY`, `GOOGLE_API_KEY` or `GOOGLE_GENAI_USE_VERTEXAI` is
  set, or (macOS) the `gemini-cli-oauth` or `gemini-cli-api-key` Keychain item
  exists. Existence only; nothing is opened. None of them is `auth: 'required'`,
  so the picker does not offer it. Models come from its `session/new` answer.
- **Stream.** `agent_message_chunk` is the reply (first text as the first
  delta), `agent_thought_chunk` produces nothing, `tool_call` /
  `tool_call_update` are tool events, `usage_update` is usage (`usage`), the
  prompt's answer is the result. A `session/request_permission` is held for the
  person and answered only with Gemini's one-time option (`proceed_once` or
  `cancel`), never a lasting "Allow for this session" or "all future sessions"
  one. `-32000` on a prompt is `auth_required`; on `session/new` the start is
  refused `auth_required` ("the harness is signed out; sign in to it again").
- **Stop and reopen.** Stopping closes the connection and waits for the process
  to exit (`cancel_confirmed`). `initialize` answers `loadSession: true`, so an
  earlier conversation reopens with `session/load` in the session's worktree
  (`resume`); its replay is not delivered again.
- **Accounts.** A Gemini provider profile (Provider accounts above) runs in a
  terminal only, like every family; its home never reaches the structured lane.
- **Headless mode.** `gemini -p … --output-format stream-json` (JSONL `init`,
  `message`, `tool_use`, `tool_result`, `error`, `result`) was evaluated and is
  not used: it has no permission request, so a tool would run only if approved
  up front.

Capabilities by route (only what is listed as supported is declared):

| Capability                              | Structured (ACP)                                    | Terminal                                   |
| --------------------------------------- | --------------------------------------------------- | ------------------------------------------ |
| Stream first text, tools, result, error | supported                                           | screen only                                |
| Tool permission per call                | supported                                           | Gemini's own prompt                        |
| Stop confirmed by process exit          | supported                                           | terminal close                             |
| Reopen a conversation                   | `session/load`                                      | `--resume <id>` (`--session-id` from 0.73) |
| Usage figures                           | supported                                           | no                                         |
| Steer a running turn                    | unsupported: a second prompt aborts the running one | unsupported                                |
| Timed wake                              | unsupported                                         | unsupported                                |
| Locked read-only                        | unsupported: `plan` mode is a rule, not enforcement | unsupported                                |

### Antigravity CLI (adea#450)

`agy` runs in a terminal or over its own ACP server, `agy acp`. Checked against
Google's documentation of 1.6; `apps/desktop/tests/antigravity-conversation.test.ts`
feeds the documented status report to the real status command.

- **Which conversation.** `agy` takes no id for a new conversation. Its documented
  `statusLine` setting runs a command on every state change and pipes it JSON with
  `conversation_id` and `cwd`. Each terminal launch passes its own settings file
  through `--settings` (that process only, never saved), whose status command writes
  those two fields, nothing else, to that launch's 0600 report file. The host records
  the id on the run only when the report holds one UUID and the folder is the
  session's worktree. The person's own status line keeps running and drawing.
- **No record.** Windows, a sandbox, a `--settings` the person passes, settings that
  cannot be read, or a run ended before its first prompt record no conversation.
  Resume is then refused (`capability_unavailable`) and shown as "This run recorded
  no conversation to resume". `--continue` (the folder's latest) is never used.
- **Reopen.** `--conversation <id>` in a terminal, `session/resume` over ACP, under the
  account the run had. A harness the host saw exit back to its shell has let go of its
  conversation, so its live shell does not refuse the reopen.

| Capability            | Structured (ACP)                                                     | Terminal                          |
| --------------------- | -------------------------------------------------------------------- | --------------------------------- |
| Reopen a conversation | `session/resume`                                                     | `--conversation <id>`             |
| Steer a running turn  | unsupported: `agy acp` takes a second prompt as one, ADEA sends none | unsupported: agy's own queue only |
| Timed wake            | unsupported                                                          | unsupported                       |
| Locked read-only      | unsupported: `plan` mode is a rule, not enforcement                  | unsupported                       |

A harness names these three as limitations (`steer_unsupported`,
`timed_wake_unsupported`, `locked_read_only_unsupported`); the harness list shows them
on its line.

Live support is claimed only after one consented, capped smoke on an eligible
host (the device run script in the #450 notes).

### Harness-in-PTY spawn (attachTerminal)

`dev.session.launchHarness` and `dev.session.launchDefault` accept an optional
`attachTerminal` intent: the harness process launches INSIDE the runtime
session's terminal instead of over a protocol lane. The terminal runtime owns
the spawn and the process; the harness register only binds and observes:

- **Spawn** happens at launch step 5, BEFORE the run record and its
  `run.starting` fact exist: the terminal runtime's harness spawn seam creates
  a NEW terminal bound to the session — the same Core terminal-create
  path, worktree-resolved cwd, registry and input-authority registration as
  `dev.terminal.create` — whose process is the host-resolved installation
  executable identity with host-built flags and scoped environment (never
  renderer-supplied argv, never mutating native config files): native-config
  isolation where applicable, per-family fullscreen TUI defaults (`CLAUDE_CODE_NO_FLICKER=1`
  for Claude Code, `-c tui.alternate_screen="always"` for Codex,
  `--settings '{"altScreenMode":"always"}'` for Antigravity (in a file with its
  conversation report, "Antigravity CLI" above), `HERMES_TUI=1` for
  Hermes, `KIRO_CHAT_UI=tui` for Kiro; families that already default to
  fullscreen or lack a per-launch override take none), validated model/effort
  options, and conversation handoff flags. The spawned harness is
  therefore a first-class terminal process: listed by `dev.terminal.list`,
  writable through the guarded input authority, and prompt-deliverable
  through the same fenced path as any PTY-backed launch.
- **Binding**: on success the run record carries `terminalId` and
  `terminalGeneration` from birth (the `HarnessRun` DTO fields are the
  wire-visible binding), and the `run.starting` payload records transport
  `pty_process` with the terminal identity. A spawn failure refuses the
  launch with typed `spawn_failed` and fabricates NO run record — nothing
  that never existed is never reported. An `attachTerminal` launch on a host
  with no terminal runtime refuses `capability_unavailable` before any
  record exists. The launch remains idempotent: a repeat launch of the same
  installation/profile returns the live run and spawns nothing.
- **Exit observation** derives later run status ONLY from Core-OBSERVED
  terminations (the finished event). The first notice naming the bound
  terminal is the consumed observation — a terminal exits exactly once;
  notices for other terminals never move the run or consume the
  subscription, and a notice carrying a foreign generation is consumed
  without applying. The observed exit code maps through the canonical run
  machine: 0 → `completed`, non-zero → `failed`, null (the process ended by
  signal) → `disconnected` — a signal is never treated as an exit status. A
  mapping that would be an illegal edge (e.g. `completed` from `starting`)
  demotes to the always-legal `disconnected` with the observed code preserved
  in the transition detail and event payload — never silently rewritten. A
  terminal-state run (cancelled, …) is never overwritten; cancelling the run
  signals nothing — the terminal runtime owns the process, and terminating it
  stays the terminal runtime's confirmed `dev.terminal.terminate` decision.
  Each applied observation appends the canonical `run.*`/`session.*` events
  and mirrors the gate's observed-status publication.

### Conversation handoff (resumeFromHarnessRunId)

A run records the harness's own conversation id as `nativeConversationId`
when the host knows it: Claude Code and Pi terminal launches take a
host-assigned UUID (`--session-id`), the Claude stream driver does the same,
and an ACP connection reports the id its `session/new` returned (OpenCode,
Pi through pi-acp, Antigravity). An Antigravity terminal names its own ("Antigravity
CLI" above). A fresh OpenCode terminal and Codex record none.

`dev.session.launchHarness` accepts an optional `resumeFromHarnessRunId`: an
ended run of the same runtime session, on the same harness family, whose
conversation the new run reopens, in a terminal (`attachTerminal`: Claude
`--resume <id>`, Pi `--session-id <id>`, OpenCode `--session <id>`, Antigravity
`--conversation <id>`) or on the
structured lane (Claude stream `--resume <id>`; ACP `session/resume` where
the harness offers it, else `session/load`). The new run records
`resumedFrom`, and its `run.created` payload carries it. The launch refuses
before anything starts: `not_found`/`identity_mismatch` for a run that is not
this session's, `invalid_state` while that run or any run is active, while its
terminal still runs, or while a structured connection is open, and
`capability_unavailable` when the family cannot reopen a conversation over
that transport or the earlier run recorded no conversation id. A conversation
reopens only under the provider account it ran under: the launch must name the
earlier run's `providerProfileId` (or none, for the system sign-in), else
`invalid_state` (see Provider accounts).

Dev view chat uses it in two places. Start again, or a message sent after the
harness ended, relaunches with the ended run's id (`relaunch`). An agent that
runs in a terminal is never stopped to move it into chat: Chat UI is a view of
that live session, so there is no Continue in chat (it ended the terminal, and
with it a sandbox pane). Continue in CLI moves a session whose agent runs in
chat (its structured run live or ended): it cancels that
run, closes a structured connection still `ready` with
`dev.harness.acpClose`, polls `dev.harness.runs` and
`dev.harness.acpConnections` (5 s at most) until neither is live, then
launches the same installation, profile, model and level with
`attachTerminal` and the run's id (`handoffToTerminal`). Dev view shows the
new run's terminal in the agent's pane, which it fills only when nothing runs
there (else the terminal opens beside it), and flips the pane to the CLI.
Either way, when the host refuses the resume with `capability_unavailable` or
`not_found`, the handoff launches once more without it and the harness starts
a fresh conversation. Any other refusal stands.

Resume in the Agents panel and "Start <agent> again" in the terminal menu reopen
an ended run the same way, in a terminal, for every harness (`reopenRun`). Resume
never starts a fresh conversation in place of the one it names; a run that
recorded none shows "This run recorded no conversation to resume" instead, in the
Agents panel, the Runs list and All sessions.

### Switch agent, Fork from turn and Compare agents (adea#399, adea#402)

These are Dev view chat flows composed from existing operations; the host
gains no operation and no state for them. Everything stays on the machine the
session runs on: the picker offers only this machine's installed harnesses,
and nothing copies files or conversations to another machine.

**Switch agent/model** plans one of two transitions. When the target is the
same harness installation, the worktree is unchanged and the session's newest
own run recorded `nativeConversationId`, it is a **native resume**: the same
session relaunches with the new model or level through
`resumeFromHarnessRunId` (above). Any other target is a **portable context
handoff**: a NEW session (`dev.session.create` + `dev.session.launchHarness`)
whose `initialPrompt` is a bounded, provider-neutral handoff the person
reviewed in full before launch. **Fork from turn** (on a finished turn's
actions) is always a portable handoff of the turns up to and including that
turn; this host offers no native fork. The original session, its history and
its worktree are never changed. The target works in the same worktree, or in
a new worktree (`dev.worktree.create` with `baseRef` set to the source
checkout's exact `headSha` from `dev.git.status`) only when the person chose
one; a new worktree does not carry uncommitted changes, and the review says
so. An agent still running in a checkout the target will write is stopped
first, so two agents never write one checkout: one mid-turn only after an
explicit confirmation, one idle at its prompt (`awaiting_input`) without one.
An agent that runs in a terminal is stopped by ending that terminal
(`dev.terminal.terminate` at the run's terminal generation): the host settles
its run from the observed exit in the session's own generation, so the source
chat keeps its history. Any other run, or one whose terminal cannot be ended,
is cancelled (`dev.session.cancelHarness`). Then `dev.harness.runs` is polled
up to 5 s.

The handoff is composed only from the chat's projected transcript, which is
already display-redacted and drops `credential`-classified events, and is
redacted again on the way out. In priority order it carries the initial
objective, the latest user instructions, the latest plan and test-run results
and changed-file paths the producer reported, then the newest turns as the
budget allows (20% of the target model's context window at 3 UTF-8 bytes per
token, clamped to 4,000–48,000 bytes; 24,000 when the window is unknown),
followed by the person's new prompt exactly as typed (or, when empty, a
request for a status report that changes no files). A one-line harness command
(`/compact`, `/model`, `/effort`, `/thinking`, `/review`, `/clear` and the
like, or any bare `/word`) is never the objective or a user instruction; it
stays in the recent turns. The objective and instructions are not repeated
there: their turns read `User: (see above)` with the reply kept. Every slash
command in carried text (never in the new prompt) gets a word joiner (U+2060)
after its `/`, so a target that runs commands found anywhere in its prompt
does not run one that is only quoted. Clipping never splits a surrogate pair.
A turn that is itself an earlier handoff prompt (it starts with the
`[ADEA context handoff]` marker: a session launched by a handoff records it as
its first prompt) is unwrapped, so chained handoffs never nest: its
`## New request` is that turn's user text, its `## Initial objective` is the
objective unless an earlier prompt precedes it, a status request it sent is no
instruction, and the rest of its summary is listed as left out. Reasoning
summaries, method steps, tool-call input/output, earlier unloaded history and
later turns of a fork are never carried; the prompt and the review both list
what was left out and how much. The header, the new prompt and the list of
what was left out (reserved at its widest) are measured first and the history
fills what remains of the 64 KiB `initialPrompt` bound, so a long new prompt
shortens the history; only a new prompt that cannot fit the bound with the
header is refused, before anything runs.

Before dispatch the session is re-read: a different generation, or a newer
own run than the one reviewed, is `stale_generation` and nothing is
dispatched. Each transition is journaled on this device (ids, labels and
counts only, never prompt or transcript text; 200 entries per kind, scoped to
account, workspace and runtime node) before and after dispatch, and every
mutation carries an idempotency key derived from the reviewed transition
(`<key>:worktree`, `<key>:session`, `<key>:launch`): a retry after a failure
reuses the worktree it made and the host replays the session create, so a
transition never dispatches twice. A session a handoff made shows a
continuity notice naming the source, the agents, whether it was a native
resume or a context handoff, and what was left out, with Open original.

**Compare agents** runs one brief with 2–3 candidates (harness, model) on
this machine. The review names the candidate count, the exact commit, that
cost is unknown until providers report usage (a subscription estimate is
never shown as measured cost), the profile each runs as, and any uncommitted
changes the candidates will not get. Each candidate gets its own new
worktree at that commit (`adea/compare-<id>-<n>`) and its own normal session
launched with the same brief; launches run one after another, a refusal
(`limit_exceeded`, `rate_limited`, `capability_denied`, `permission_denied`,
`auth_required` read as refused; `capability_unavailable` as not supported) or
failure marks only that candidate, and nothing reruns on its own. Starting the
same comparison again retries only candidates that did not launch, under the
same keys. A candidate asks for approval as any session does: Claude Code's
structured lane runs with `--permission-prompt-tool stdio`, so a tool use that
needs approval is held as a host approval in that candidate's session (or
runs at once with Skip permission prompts), never refused unasked
(adea#402). After a switch or fork the Dev view selects and draws the new
session before the projection lists it, and the source chat follows its own
session into the generation the stop moved it to instead of reporting a
stale generation. The comparison is journaled on this device and reopens after a
restart; its table is read from the host each time: run state and elapsed
time (`dev.harness.runs`), provider-reported usage and test runs from the
session's newest history page (`dev.session.history`), and changes
(`dev.worktree.diffSummary`, `dev.git.status`; the files changed count the
untracked files `git status` lists, which the diff of tracked files does not).
A candidate idle at its prompt after its turn reads Finished; one held on an
approval reads Waiting for approval. The model column names the chosen model,
else the one the run reports. A figure not reported reads "Not reported", a
cost not reported "Unknown". The table's first read starts once the view is
mounted. Per candidate: Open (the normal session), Stop (ends only that
run's agent, as the switch stops one), Prefer (a mark; nothing is merged or
promoted) and Clean up. Clean up lists the uncommitted paths and requires
confirming them (or, when they cannot be read, whatever is uncommitted); it
reads them again before anything changes and refuses paths that were not
shown, then archives the session and deletes it (`dev.session.delete`), which
saves the worktree's uncommitted and untracked files to the handoff folder and
removes the worktree. The branch `adea/compare-<id>-<n>` stays with its
commits: no operation deletes an unpushed branch. The candidate is journaled
as cleaned and reads Cleaned up. A forked or switched session started in a
terminal shows its first prompt once: the harness's own record of it beside
the host's `launch_argv` record is the same message.

### Initial prompt delivery

`dev.session.launchHarness` and `dev.session.launchDefault` accept an optional
bounded `initialPrompt` (1–64 KiB) delivered as launch step 7. The transport
split is explicit and scoped to the harness kind:

- **PTY-backed launches** into the session's existing terminal deliver through
  the terminal runtime's guarded input authority, and only while a program runs
  in front of that terminal's shell (`invalid_state` otherwise). The host acquires the session's live terminal as the
  `prompt_delivery` input source at the terminal's current generation — the
  TerminalInputAuthority single-writer contract: an equal-generation takeover
  atomically displaces the current writer (a user's write stream's chunks are
  dropped before the PTY, its stream left open, while the delivery holds the
  terminal),
  every chunk is re-admitted against the fence so a partial prompt cannot cross
  an ownership change, and the fence is released after the submit. A displaced
  write stream whose next chunk finds no owner (the delivery, or a pop-out
  window's writer, let go) owns the terminal again instead of being ended. Delivery is ONE bounded submit — the verbatim
  prompt plus a single Enter terminator, written in ≤1 KiB revalidated chunks;
  no shell interpolation, no bracketed-paste rewriting, no retry. It happens
  exactly once per run: the idempotent-launch early return precedes delivery
  and the provenance event dedupes on `host:prompt:<runId>`, so a retried
  launch never re-delivers; reconcile/retry after ambiguity is a caller
  decision.
- **Terminal launches whose CLI takes a first prompt** (Claude Code, Codex
  and Pi positionally, Gemini CLI `--prompt-interactive=`, OpenCode
  `--prompt=`) get the prompt as the last argument of the harness's own
  command line instead: typed, the prompt reached the login shell the harness
  is typed into before the harness had started (adea#399). A line with a line
  break, or over 768 bytes, is sourced from a self-removing owner-only script
  rather than typed; in a Sandbox session that script is written in the guest
  over stdin, checked for its length, and a guest that does not take it refuses
  the launch. A space leads a positional prompt a CLI could read as a flag, a
  file or a command of its own, and a NUL is left out. The host records ONE
  `turn.user_input` provenance event with transport `launch_argv`, the terminal id and
  generation and the byte count, deduped on `host:prompt:<runId>`.
- **Terminal launches whose CLI takes none** hold the prompt until the harness
  first reports that it waits (OSC 7501 `idle` or `done`, from the run's own
  terminal and generation, while a command runs in that terminal's shell), then
  type it once through the same input authority (`pty_input`). When the
  terminal ends first, no report comes within two minutes, or the write is
  refused, one `capability.degraded` event says the message was not sent and
  carries its filtered text. A held prompt does not outlive the app.
- **ACP-launched harnesses** never use this path: while a live ACP lane is
  bound to the session, the host hands the prompt to the lane adapter through
  the typed handoff (`lane.deliverPrompt` — run id, session id, connection id
  and expected generation, prompt). The handoff is generation-fenced and
  session-bound like every lane mutation; the lane's protocol delivers over
  the structured transport (native/ACP outranks guarded PTY), and the host
  writes nothing to the PTY input stream. An accepted handoff records ONE
  host `turn.user_input` provenance event (`workspace_private`) whose payload
  carries transport `acp`, the lane's connection id/generation, the delivered
  byte count, the lane's process identity, and the filtered original user text described below —
  never a harness turn event over the lane's own tier (the harness fabricates
  nothing here; the host fabricates nothing there). A typed lane refusal —
  foreign session (`identity_mismatch`), non-ready lane (`invalid_state`),
  stale generation (`stale_generation`), unknown connection (`not_found`),
  or a driver that implements no delivery seam
  (`capability_unavailable`) — appends a host `capability.degraded` event
  naming the reason. Both facts dedupe on `host:prompt:<runId>`, so the
  handoff, like the PTY submit, happens at most once per run.

Delivery provenance is canonical and auditable: a delivered submit appends an
authoritative host `turn.user_input` event with `workspace_private`
classification whose payload carries the fenced-write provenance (run id,
`pty_input` transport, terminal id and generation, chunk/byte counts) and
the filtered original user text. This is a delivery fact, not evidence that the harness consumed the input. A
typed non-delivery (no terminal runtime composed, no live terminal for the
session, refused or interrupted fenced write) appends a host
`capability.degraded` event naming the reason. A delivery failure never fails
the launch (partial failure retains the terminal/worktree) and never silently
masquerades as delivered.

### Content-bearing production prompt records (#1396)

After successful ACP handoff or guarded PTY submit, `turn.user_input.payload`
contains `text` and `textTruncated` for the original `initialPrompt`, alongside
existing delivery provenance. The host filters credentials, private home paths,
URL credentials and non-display controls **before persistence**, preserves line
breaks/tabs and bounds the projection to 16 KiB of UTF-8 at a code-point boundary.
Lone UTF-16 surrogates become U+FFFD before encoding so JSON and CBOR agree.
`textTruncated: true` explicitly discloses a cut. The harness still receives the
original admitted prompt; filtering changes the transcript projection only.
The workspace-memory preamble is a separate input: only its counts enter the
receipt. Memory-only deliveries and legacy receipts have no invented text.
Failed/refused delivery has no content-bearing `turn.user_input` record.
A successful delivery does not imply an assistant answer or a harness turn.
This changes the production launch producer; the current desktop Chat host has
no composed follow-up `sendInput` transport and this issue does not invent one.

### Workspace memory preamble

ADR 0012 memory rides launch step 7. Before the run record exists, the
launch transaction asks the shell's memory store
([local-content.md](./local-content.md), "Workspace memory") for the preamble
of the session's own workspace — `session.scope.workspaceId`, which the
register has already proved equals the authenticated scope; the request body
names no workspace and another workspace's entries are never read:

- **Compile.** The workspace's `active` entries (never `pending` proposals),
  newest first by creation time then id, become one block: a fixed header line
  followed by one `- ` bullet per entry, continuation lines indented. The bound
  is `workspaceMemoryLimits.preambleMaxBytes` — 16 KiB of UTF-8 — enforced over
  whole entries: the block carries the longest newest-first prefix that fits
  and never cuts an entry.
- **Overflow.** When entries are left out the run is created with a typed
  diagnostic, `HarnessRun.diagnostics: [{ code: 'memory_truncated',
  includedEntries, omittedEntries, limitBytes }]`, which the launch reply and
  run history (`dev.harness.runs`) carry, and the run's stream gains one host
  `capability.degraded` fact with the same counts (dedupe key
  `host:memory:<runId>`). Overflow is never silent.
- **Delivery.** The preamble leads the initial prompt, separated by one blank
  line, in the SAME single delivery described below — the ordered
  native/ACP → harness API → guarded PTY channel, at most once per run, no
  blind retry. With no initial prompt the preamble is delivered alone. With
  injection switched off for the workspace, or no active entries, nothing
  extra is sent and a launch without an initial prompt delivers nothing.
- **New conversations only.** A launch that reopens a conversation
  (`resumeFromHarnessRunId`: wake, Resume, Start again, Continue in CLI) sends no
  preamble: the conversation got the notes when it began, and sending them again
  would start a turn nobody asked for.
- **Provenance.** The delivery's `turn.user_input` (or `capability.degraded`)
  payload adds `memoryEntries` and `memoryBytes` — counts only. Neither entry
  text enters an event, a log, or the run record. Only the separately supplied original user prompt can become the bounded transcript projection below.
- **Failure.** A store that cannot be read injects nothing; the run's stream
  records a host `capability.degraded` fact with code `memory_unavailable`
  and the launch proceeds.

Agent-written memory is a proposal: `dev.memory.propose` (body
`{ runtimeSessionId, expectedGeneration, text }`, text 1–2,000 characters,
`runtime_session` resource required, capability `dev.memory.propose`) is
admitted only while a harness run is active for the session, re-checks scope,
resource binding and generation like every session-bound operation, and
stores the text as a `pending`, `agent`-sourced entry of the session's
workspace. Its reply, `MemoryProposalReceipt { memoryEntryId, status:
'pending', createdAt }`, never echoes the text; the pending bound refuses
`limit_exceeded`, a host without a memory store refuses
`capability_unavailable`, and the audit trail records the entry id and
outcome only. A proposal becomes memory only when the user accepts it in
Settings › Workspaces › Memory.

### Harness installs

ADEA bundles and pins no harness. Pi, Claude Code, Codex, Antigravity and the
rest are
ordinary user installs: discovery finds them, the person can run them from
their own terminal, and they update from Settings like any other harness. The
list of harnesses ADEA can install, each with its project's own official
installer, is `HARNESS_CATALOG` in `packages/types/src/harness-catalog.ts`.

`dev.harness.install { harnessId }` starts that installer and answers at once
with the `installing` status; `dev.harness.installStatus { harnessId }` reads
it until it settles. A POSIX installer runs as `curl -fsSL <url> | sh|bash`
in a PTY, so a yes/no prompt is answered; Windows runs the PowerShell
installer where the project publishes one; an npm harness runs
`npm install -g <package>@latest` with the person's own npm. Installs are
single-flight per harness and bounded to ten minutes. After the installer
exits the host rescans, and the install is `ready` only when the inventory
holds that family; the reply then carries its installation id and version.

Every failure is a typed status, never installer output:

| Condition                                             | Code                     |
| ----------------------------------------------------- | ------------------------ |
| No unattended installer for this harness on this host | `capability_unavailable` |
| npm harness and npm is missing                        | `capability_unavailable` |
| The installer ran past its deadline                   | `timeout`                |
| The installer finished but discovery found nothing    | `not_found`              |
| The installer failed                                  | `unavailable`            |

The dev view, the terminal's agent menu and Settings › Harnesses all install
through these two operations. A harness without an unattended installer on the
platform links to its homepage instead.

### Launch orchestration, preferences, and the root default

Preferences are the user-expressed overlay on a runtime node, stored per
account/workspace/runtime node keyed by stable harness-installation ID (plus
an optional project scope for per-project defaults). A preference records
enabled, order (`sortKey`), default, and optional preferred profile/model;
credential values do not exist in the model and are never persisted. A
disabled harness is never auto-launched.

Root-default policy (owner decision, 2026-09-16): on a **clean desktop** — no
stored preference of any kind — the effective preference list synthesizes
**the person's own Pi as the enabled global default** when discovery found
an enabled Pi; nothing is written until the user expresses a preference.
Discovered user-installed harnesses enter the ordering only through user
action. `dev.harness.preferenceReset` clears the stored overlay (scope-wide,
or per project), so the Pi-first projection returns.

`dev.session.launchDefault` resolves the launch candidate in strict order —
project default (enabled), then global default (enabled), then the Pi
root default — and requires an explicit AgentProfile from the caller; the
model resolves as explicit body → preference default → the harness's own
default. An explicit default that names an existing but unlaunchable
installation (auth not ready, unhealthy, missing) refuses with that typed
reason and never silently launches a different harness; with no resolvable
default the typed `capability_unavailable` carries the
`dev.harness.install` remediation. Launch is idempotent (the same installation/profile on a live run
returns that run), fenced to one active run per session, and emits
`run.created`/`run.starting` canonical events. `dev.harness.preferenceUpdate`
creates records addressed as version 0 and fences updates by optimistic
version (`stale_version`); setting a default clears its sibling defaults in
the same scope slice.

The Dev composer's Resolve & launch also retains a failed or refused read of the
stored direct-session model as a blocker. Auto never replaces that choice with
an inventory model, including in account-free local fallback. Customize can
supply an explicit replacement model; without one it retains the blocker. A
verified empty default still permits the existing local harness-default path.
This only preserves selection intent: Control Plane denials and native launch
eligibility remain authoritative, and no account or access requirement changes.

### First-reply timing (adea#449)

When an open structured chat hands a prompt to its send path, it records monotonic renderer-local
offsets for local acceptance paint, the observed user input, received assistant
text and visible assistant text. Only a new, matching user event and real
assistant delta or message for its run can complete the sample. The transcript
observes its corresponding visible entry after a browser paint opportunity;
tool activity, result summaries, placeholders and history cannot count as a
reply. The first matching text bypasses the renderer frame batch, while the
same accumulated stream preserves preceding events and subsequent batching.

A prompted new conversation starts its renderer timing when the composer submits the launch
decision, or when the model receives a direct prompted creation. The pending trace follows the
creation request only to its returned canonical session and generation. The newly opened chat
observes the matching input and assistant text even if they arrived during launch. Decision
refusal ends the trace, and retrying an already-known creation request never begins a second
measurement. The request and session handoff expires at the original trace deadline.

The host's provider-text endpoint is independent of the renderer's received-text
endpoint. Unobserved route, host or startup dimensions remain unknown. New
`run.created` facts identify the resolved harness family and model without
recording a prompt or credential. Renderer samples remain local in a bounded
Performance timeline under `adea.first-reply.renderer`; this stores only
opaque trace keys, enumerated dimensions and monotonic phase offsets. Closing or replacing
the chat ends a pending sample as `view_closed`. Unmounting the view finalizes the
sample without notifying the disposed paint target.

### Steering a running turn (adea#451)

`dev.session.steer` is one host operation under `dev.session.manage` and a
`runtime_session` resource binding (peer tier `operate`). Its `SteerRequest`
carries `runtimeSessionId`, `expectedGeneration` and `action`:

- `read` returns the `SteerSnapshot`: `capability` (`immediate`, `next_turn`, or
  `unsupported` with a reason: `no_active_run`, `turn_not_running`,
  `awaiting_approval`, `adapter_unsupported`, `not_connected`, `archived`), the
  live `target` while a turn runs, and the generation's bounded command ledger
  (32 entries).
- `send` adds `commandId` (the client's stable id), `sequence` (monotonic per
  client), `mode` (the one `read` showed), `text` (1 to 16,384 UTF-8 bytes, no C0
  controls but tab/CR/LF) and `target` `{ harnessRunId, harnessInstallationId,
  agentProfileId, agentProfileVersion, providerProfileId?, turnId }`.

The host applies the strict `decodeSteerRequest` before admission; a body with
any other field (model, mode, permission, sandbox) is refused. Admission
re-checks the channel before replay or any effect. A known `commandId` with the
same digest replays the ledger; another body is `idempotency_conflict`. Only the
command id, its digest, its outcome and the sequence high-water mark reach disk,
so a retry after a host restart replays rather than redelivers; text stays in
memory.

A restarted host never sends what it held (adea#456). Its snapshot adds
`restored` `{ highestSequence, outcomes }`, at most 32 outcomes and never the
text: a settled command keeps its outcome; one still held for the turn's end is
`lost`; one whose hand-off had begun (recorded before the adapter is called), an
`ambiguous` one and an id an earlier build kept without an outcome are
`unknown`. A client older than this field refuses such a snapshot and shows
Steer as unavailable until the session's next generation. Chat keeps reading
while the host is away, shows the words this window sent beside each restored
outcome, and calls a send with no answer `unknown`, never unsent.

Each command ends `accepted`, `delivered`, `superseded`
(`newer_steer` | `stopped` | `run_ended`) or `failed` (`turn_ended` |
`turn_mismatch` | `target_changed` | `refused` | `ambiguous`):

- A run of another session is `identity_mismatch`. The same run under another
  installation, agent profile or provider account is `target_changed`. A
  replaced run, an idle run, or another running turn is `turn_ended` with
  `nextTurnOffered`: the client offers the person's own Send and never applies it
  to another turn by itself.
- A command whose sequence is not above the highest already taken is
  `superseded` (`newer_steer`). Commands for one session run one at a time in
  arrival order.
- `immediate` (Codex in its TUI): Codex app-server `turn/steer` with
  `{ threadId, input: [{ type: 'text', text }], expectedTurnId }` on the thread
  the native follower already reads. Codex's own refusal maps to `turn_ended`,
  `turn_mismatch` or `refused`; a 5 s timeout or a lost connection is
  `ambiguous` and is never resent.
- `next_turn` (Claude Code stream-json and other structured lanes with prompt
  delivery): the host holds the command and hands it to the same run, over the
  ready lane of the same installation, at the next observed `awaiting_input`
  boundary of the same run version, one command per boundary. Stop, a new
  generation or the run ending supersedes held commands. A delivery records one
  `turn.user_input` (`sourceEventId` `host:steer:<commandId>`).
- A run in a terminal with no structured server is `unsupported`
  (`adapter_unsupported`). No PTY keystroke fallback exists.

Chat reads `capability` before sending and shows it on the Steer control, draws
each command with its state above the composer, and records submit-to-ack as
the `steer.submit_to_ack` phase for the shared latency benchmark (#449). It
never reports a provider response time.

### Authorized queued follow-ups (#1393)

`dev.session.followUps` is one host operation under the existing
`dev.session.manage` capability and a `runtime_session` resource binding.
Its `FollowUpQueueRequest` always carries `runtimeSessionId`,
`expectedGeneration`, and one exact action:

| Action    | Additional required fields             | Behavior                                                                          |
| --------- | -------------------------------------- | --------------------------------------------------------------------------------- |
| `read`    | none                                   | Return the current generation's authorized queue snapshot.                        |
| `enqueue` | `expectedVersion`, `messageId`, `text` | Append a bounded follow-up without interrupting a running turn.                   |
| `remove`  | `expectedVersion`, `messageId`         | Remove one pending or ambiguous item; an in-flight claim cannot be withdrawn.     |
| `reorder` | `expectedVersion`, `messageIds`        | Supply every pending ID exactly once, in its new order; no claimed item may move. |
| `deliver` | `expectedVersion`                      | Claim and hand off one head item at a freshly authorized observed input boundary. |

Mutations require the envelope's existing printable-ASCII `idempotencyKey`
(1–128 characters). Each transport retry still needs a fresh authenticated
nonce. An identical key/body replays the **current** snapshot without repeating
the mutation or delivery; reuse for another body is `idempotency_conflict`.
Exact replay precedes version comparison, while scope, channel, expiry and live
generation admission always precede replay. New changes use optimistic queue
`expectedVersion`; concurrent writers cannot silently overwrite each other.
The shared canonical command decoder validates the bounded envelope and the
`runtimeSessionId`/`expectedGeneration` fields needed to bind the body to its
resource. The execution host then applies the full
`decodeFollowUpQueueRequest` schema before authorization, locking, or state
changes; unknown actions, extra fields, and malformed action-specific versions
fail closed there. This host-only schema keeps queue action validation out of
the general client command contract.

Bounds are 16 pending/claimed items, 16,384 UTF-8 bytes per nonempty text, and
65,536 UTF-8 bytes across the queue. NUL and other C0 controls except tab/CR/LF
are refused. IDs are nonblank strings of at most 128 characters. Request, snapshot, and queue-event identifiers must also contain well-formed Unicode: reject lone high/low surrogates before durable mutation, while preserving valid astral code points without normalization or replacement. Within one
generation, retain the newest 256 used message IDs and 1,024 mutation receipts,
and always the ID of an item still in the queue; a long session never runs out
of either. A request whose receipt was dropped still cannot run or deliver
twice: it names the queue version it was made for, which only rises, so its
replay is refused with `stale_version`. A new generation resets both. Storage
retains at most 128 session queues per account/workspace/runtime-node scope.
Past that, a new queue takes the place of the least recently changed one that
holds no item and no unpublished event; when every queue holds one, return
`limit_exceeded`.
An initial read records a sealed generation fence (version 0); an older host
instance cannot replace a newer retained generation with its stale projection.

The snapshot is `{ schemaVersion: 1, runtimeSessionId, generation, version,
delivery, items, lastDelivery? }`. Each item is `{ id, text, bytes, state }`,
where state is `queued | dispatching | ambiguous`. `delivery` is
`unavailable | busy | ready`, derived from the actual bound run/transport,
never a process name, terminal idle appearance, or a guessed capability.
`lastDelivery`, when known, is `{ messageId, status: 'accepted'|'ambiguous' }`.
The complete Dev Runtime entry exports the queue types and the strict reply
decoder `decodeFollowUpQueueReply`. Strict request/snapshot/event-payload
decoders are exported from the focused `dev-runtime-follow-ups` entry, which
does not load the complete entry, so a surface that only reads or edits the
queue (Chat, Source Control review notes) does not download it. Browser stream and replay use
`decodeRuntimeBrowserEnvelope` to strictly decode authoritative-host provenance,
envelope identity, and the complete prompt-free `queue.updated` payload. The
general wire decoder checks authoritative-host provenance, envelope identity,
and the absence of prompt-text fields for `queue.updated`. The host event log
applies the full queue-event payload decoder both before append
and while projecting persisted/replayed events.
Returned snapshots and queue-event payloads are detached and frozen so caller
mutation cannot change the admitted queue facts.

Delivery is **explicit and one at a time**. Enqueue-time authority is not a
background execution grant: there is no automatic drain or timer. A fresh
`deliver` command must re-pass M10 admission after acquiring the cross-process
mutation lock. A synchronous channel/expiry/lifecycle fence and the canonical
session generation are checked immediately before effects, before handoff,
after the await, and again after waiting to finalize its receipt. The live run
must be observed `awaiting_input`, be the canonical session's selected active
run in the same scope, and have
a ready structured connection for the same installation. Capture that
connection's actual ID/generation; replacement makes the old attempt inert.
Run generations and session generations are independent domains: launching a
run at generation 1 advances the canonical session generation. Binding uses
`activeHarnessRunId` plus the run's session/scope identity, while the command
still fences the canonical session generation and actual connection identity.
The driver must implement the existing structured `deliverPrompt` seam.
Absent key, run, or real structured transport yields typed unavailability or
state refusal; there is no PTY fallback, invented queue capability, or UI.

Claim the head and persist its idempotency/observed-run-version fence **before**
offering text to the transport. A successful handoff removes it and records
`accepted`, meaning only the authenticated driver accepted that exact byte
count, not that a model consumed the message or produced a reply. Each observed
run version admits at most one attempt; another item needs a new observed
input boundary (same-state status replay does not create one). Timeout (5 s),
negative/unknown result or an interrupted claim is ambiguous and is never
retried automatically, including after host restart. A retained `dispatching`
claim is proof of a possible send, not proof of a currently running call.
The host holds a separate cross-process delivery lock from before claiming
through receipt finalization, including the publication and handoff gap.
Under the queue mutation lock, recovery first replays the durable outbox,
then tries to acquire that delivery lock without waiting. An active owner
keeps the item `dispatching`; it cannot be removed. If the lock is available
(including recovery of a provably dead owner), persist and publish
`delivery_ambiguous` with a new queue version. Read that current version and
explicitly remove the ambiguous item; neither recovery nor idempotent replay
sends it. A publication failure before handoff releases ownership too, even
though recovery conservatively cannot claim that the item was never sent.
Heartbeat age alone never permits stealing a delivery lock from a live
same-node process. Unknown owner identity remains blocked for explicit
operator recovery; elapsed time does not establish that a send is safe.
Ambiguous items block further delivery until explicitly removed or Stop starts
a new generation; removal does not recycle their IDs. Reorder/remove cannot
silently retract bytes already offered by an in-flight claim.

Stop (`dev.session.cancelHarness`) retains its existing authorization and
changes the canonical session generation before awaiting queue cleanup. It
then cancels/discards that old generation's remaining queue before returning;
an in-flight item has an ambiguous receipt and late completion cannot report
accepted or deliver a second item. An unreadable cleanup journal produces a
degraded recovery fact; the old generation is still inert.

Stop also ends the agent itself. For a run in a terminal the host ends that
terminal and every process the agent started under it (SIGTERM, then SIGKILL
after 2 s; a shared Codex `app-server` is spared and its turn interrupted). The
run reads `cancelled` only when the end is confirmed, else `disconnected`. The
request names the session's current generation, which every launch moves: a
caller that holds a run re-reads the session, and stops it only while
`activeHarnessRunId` still names that run.

Steer is its own
separately authorized operation (`dev.session.steer`, above): enqueue never
invokes it and it never drains this queue. Queue delivery refuses
working/approval/unknown, archived and disconnected states.

Every mutation publishes a strict `queue.updated` replacement snapshot with
IDs, ordering, byte counts, item states, `change`, and any delivery receipt;
**text is omitted**. It is an authoritative host fact with workspace-metadata
classification, and payload session/generation must equal the event envelope.
`change` is `enqueue | remove | reorder | delivery_started | delivery_accepted |
delivery_ambiguous | cancelled`. Queue version advances for each change,
including claim and completion separately. An encrypted durable outbox precedes
event append; interrupted publication replays the same generation/version
source ID through canonical deduplication before another mutation proceeds.
It cannot silently lose a committed mutation or send twice to repair an event.

Queue state is owner-only, sealed AES-256-GCM under the **existing** local
content device key, with a fresh nonce and AAD binding format, full scope,
session and generation. This feature never creates, rotates, overwrites or
changes access to key material. Ciphertext lives in scope-digest files under
`dev-runtime/harness/follow-ups/`; the existing host cross-process mutation
owner serializes each scope. Corrupt/unknown state is retained and refused,
not replaced with an empty queue. Retained corruption copies and stranded
temporary writes remain explicit `recovery_required` barriers even when the
original file is absent; they cannot reset idempotency or generation fences.
The existing authorized workspace cleanup
validates ownership/authentication and rejects an active lock or unreadable
ciphertext before deleting anything; it removes only that scope's queue file,
preserving sibling queues and reusable keys. This inherits the transitional
device-key storage limits in [local content](./local-content.md), not the
unimplemented OS-keyring target. No transcript-content contract from #1396 or
consumer UI adoption is changed by this operation.

### Observed run status

Run status transitions follow the canonical machine (see "Runtime session and
harness run") and are applied only from OBSERVED facts — the gate operation
`dev.harness.runStatus` (scope + `runtime_session` resource + generation
fenced) records each transition with its source
(native/ACP/authenticated-hook/terminal-fallback/host) and observed time,
mirroring the supervision discipline: a signal is never treated as an exit and
an unknown protocol response never becomes success. Same-state re-observation
is an idempotent replay that changes nothing; illegal edges refuse with
`invalid_state`; terminal states refuse re-observation with
`already_completed`; terminal transitions stamp `finishedAt`. Legal
transitions append the matching `run.*` (and session-lifecycle) canonical
events so Dev and Chat observe the same fact through the same stream. The
per-run transition journal is host-side diagnostic history bounded at 50
entries and never crosses the wire inside the `HarnessRun` DTO.

### Run history retention

`HarnessRun` records persist durably per scope with a target of 200 total
records. When that target is exceeded, the oldest terminal runs are evicted
first; active runs are never evicted, so the store can exceed 200 while more
than 200 runs remain active. History reads
(`dev.harness.runs`) are newest-first with bounded pages (default 100, maximum 500) and an opaque cursor. Resume remains
resume-as-new-generation under the same canonical `RuntimeSession`. The
registry is one shared file for every scope on the device; a write replaces
only the writing scope's records and carries every other scope's records
through unchanged, so a workspace switch never erases another workspace's run
history.

### Cross-workspace run summary

`dev.summary.workspaces` (capability `dev.summary.read`, no resource, strict
empty body `{}`) answers `{ items: [{ workspaceId, running, needsInput }],
observedAt }` for ADR 0011's collapsed workspaces and "Needs you" strip. It is
a pure fold over the shared run registry:

- only runs whose scope has the active scope's `accountId` AND
  `runtimeNodeId` count — another account's or node's runs never appear;
- `resolving`/`starting`/`working` count as `running`;
  `awaiting_input`/`awaiting_approval` count as `needsInput`; terminal states
  and the `unknown` holding state count as neither;
- archive state lives in each scope's authority partition, which this read
  never opens. Runs of the active scope are filtered through its own,
  already-open authority (archived or unresolvable sessions are excluded);
  another workspace's runs are counted by run state alone. Archiving a
  session does not cancel its runs, so a sibling workspace's archived
  session with a live run still counts until that run reaches a terminal
  state;
- items are sorted by `workspaceId` (code point), contain only workspaces
  with at least one counted run (absent means zero), and are bounded at 256;
  the strict reply decoder rejects unknown keys, duplicate or non-UUID
  workspace ids, and negative or fractional counts.

The command itself is still scope-admitted for the active scope only; a
sibling workspace's id is returned as data and never becomes an authorized
scope. The read writes nothing. The client helper `workspaceSummaries()` in
`apps/web/src/lib/desktop-dev-runtime.ts` is a one-shot pull that fails
closed to `undefined`; the consuming UI owns polling cadence.

### Desktop harness notifications

The shell may request a generic desktop notification when a canonical durable
`run.status` transition enters `awaiting_input`, `awaiting_approval`, or
`completed`. It compares the durable run snapshot before and after the event;
an approval asked beside an open question, or a question beside an approval,
leaves the run's state as it was and is told once from its own `run.waiting`
event; initial composition and other events do not notify. The selected
non-archived runtime session is an ephemeral presentation hint sent through
the signed legacy invoke channel. It is revalidated against the current
authenticated host projection, and never grants input authority. A focused
desktop window with a selected runtime session holds notifications back (see
"Desktop Chat presentation notifications" for the waits told once ADEA is left). The native
request contains only the fixed title `Adea` and body
`A conversation needs your attention.` — no IDs, display names, prompts,
paths, or tool output. A missing or throwing host API is ignored after the
durable transition; an API call returning records only a request, not proof of
user-visible delivery. Composition changes dispose the old observer and seed
the new one from existing history, preventing old runs from replaying. A same-scope
host recomposition preserves the selected-session hint only if the new host
projection still validates that non-archived session; a scope change or invalid
session clears it before the replacement observer can use it.

The shared notification-title derivation redacts PEM-like spans with a linear
delimiter scan before applying the 120-character display limit. Incomplete or
malformed PEM blocks redact the remaining title rather than exposing their
contents. Token and private-path redaction and ordinary title fallback remain
part of this pure presentation boundary.

The shared derivation is exported from the narrow
`@adea-ai/dev-view/chat/notifications` subpath and depends only on Dev Runtime
DTO types. The desktop shell may import this pure host contract, but must not
pull the Dev View UI barrel into its main-process graph. The desktop boundary
test bundles the production notification entry and rejects UI, styling, and
browser modules.

### The runtime-events-v1 stream

`dev.session.events` mints a read-direction `runtime-events-v1` stream grant
through the channel authority against the CALLER's authenticated identity —
bound to channel, scope, resource generation, single-use at attach, and
expiring — the same pattern as `dev.browser.attach`; archived sessions keep
their history readable (only the generation binding must hold). The stream
serves the canonical event log: append-only, sequence-ordered per (session,
generation) with canonical uint64 `seq`; dedupe on
`(runtimeSessionId, generation, source, sourceEventId)` where the identical
event is an ignored duplicate and a different event under the same key is
`idempotency_conflict`; bounded retention (oldest dropped first per session in
generation-aware order — 1,000 events/session, 5,000/scope); reads are bounded ascending windows
(page maximum 500, default 100). A line of the log or of the run history that cannot be read is
passed over, and the file is kept whole as `.corrupt-<time>` before a compaction drops the line. The
session whose event was on it gives up what came before the gap, so no reader takes the rest for the
whole conversation and an approval asked for before it cannot be answered. A damaged header still
refuses the whole file. The host appends `session.*`/`run.*`
lifecycle facts (session created via the register's publishes; run
created/starting/resumed/cancelled; observed status transitions) as
`authoritative` host events with `workspace_metadata` classification; harness
turn/tool/approval events arrive only through their own tiers and are never
fabricated here. At attach the handler replays at most the newest 500 events
of the granted generation from (or after) `fromSequence`. When that bound
raises the actual replay floor above the requested cursor, the handler emits a
`resync { reason: 'checkpoint_required', checkpointSequence }` frame naming
that floor before the CBOR `data` frames. After the replay it sends one
`heartbeat { throughSequence }` carrying the newest sequence at attach ("0" for an
empty log): the replay-end marker. A reader that has held events through
`throughSequence` (or sees "0") has proof the replay finished; without it a quiet
stream is unconfirmed, never complete. It then streams live
append-matched events, accepts only `ack` control frames, and closes
`stale_generation` when the session moves to a newer generation — grants
minted under an old generation are inert, never ambiguous.

### Authorized earlier transcript history (#1396)

`dev.session.history` requires `dev.session.read` through the authenticated M10
command channel. It revalidates account/workspace/runtime-node scope, canonical
session resource and its **current** generation, including archived sessions.
The body is `{ runtimeSessionId, expectedGeneration, generation?, beforeSequence?,
cursor?, limit? }`. `expectedGeneration` is always the current one and authorizes the
read. `generation` picks an earlier generation of the same session to read instead
(adea#488): stopping an agent or starting it again begins a new generation, and the
prompts before it stay the session's own. One ahead of the current generation is
refused `invalid_state`, and a host from before the field refuses the body. `beforeSequence` is exclusive; omit it for the current newest page.
`cursor` and `beforeSequence` are mutually exclusive. Limit defaults to 100,
maximum 500. Pages take the newest preceding events and return them in ascending
sequence order, never crossing session/generation. Encoded event content is
bounded to 192 KiB/page (reply decoder ceiling 224 KiB, within the 256 KiB control
budget); a single oversized payload becomes `{ omitted: 'history_payload_limit' }`
with its canonical envelope/sequence retained. Consumers must not infer missing
content. Credential/restricted-local payloads are empty; serialized strings and
secret-bearing fields are filtered again, including old records.

The reply carries `runtimeSessionId`, `generation`, exclusive `beforeSequence`,
`items`, optional `nextCursor`, `retainedFromSequence`, `retainedThroughSequence`
and `historyStart` (`generation_start`, `retention_boundary`, `unavailable`).
The retained bounds are explicit; empty/unavailable is not proof that a generation
never had events. The existing log retains 1,000 events/session and 5,000/scope,
oldest first. This operation recovers retained events outside the stream's newest
500 and of the generation asked for, never deleted history or another session.

Opaque HMAC cursors bind scope, session, generation, retained floor and its event
identity, snapshot high-water, next exclusive boundary and page size. Their
owner-only host key survives restart; a cursor is pagination state, never an
authorization grant. Every retry reauthorizes. Same-cursor retries replay the
same ordered items while that floor survives, even with concurrent appends.
Any pruned/replaced floor or unexplained sequence gap refuses `resync_required`
without partial insertion; malformed/tampered or query-mismatched cursors refuse
`invalid_state`. A changed page size cannot reuse a cursor. Refresh the stream
and restart from its disclosed replay checkpoint after a retention refusal. A
checkpoint can be raised by retention or the newest-500 replay bound; only
authoritative history-page metadata distinguishes the retained floor.

The concrete `openRuntimeEventStream` handle exposes `loadOlder({ signal? })`
and `hasOlder()`. Loading is single-flight, cancellation/disposal fenced, and
merges against the latest live state before resolving. It validates page identity,
order, continuity and duplicate equality; older insertion does not advance live
acknowledgements or the forward replay cursor. The 1,000-event client bound still
holds. The client preserves the host's retained floor from validated
history-page metadata, so `hasOlder()` stops at that floor even when sequence
numbers begin above one. A resync replay of an identical backfilled event consumes its expected
forward sequence without duplicating the row, so the next live event cannot
become a false gap. `ChatConversationModel.openTranscript` publishes accepted backfill into
its existing canonical event projection; optional methods preserve compatibility
with unavailable/demo providers. No second transcript store or scroll authority
is introduced. The #1385 owner must connect these methods to the shared
`MessageScroller` (`hasOlder`, `loadingOlder`, awaited `onLoadOlder`) and retain
stable message anchors and reset scope; this branch does not edit that canvas.
See implementation evidence and the exact integration handoff.

## Browser and device lanes

Kinds:

- `human_embedded`: an isolated context in Electrobun's bundled CEF, which also
  renders the shell; no automation grant;
- `task_owned`: a separate headless Chromium the shell drives over CDP (its own
  process per lane; `Bun.WebView` remains a fallback), persistent
  per-task owner-only profile, supervised by the authorized host. It may use macOS WebKit or a
  dedicated local Chromium/CDP target as ADR 0006 permits; it is not the shell's
  CEF context and cannot share its profile;
- `user_context`: dedicated external Chromium over CDP, explicit per-origin
  grant, mirrored screencast and visible takeover.

A real-browser extension is out of M12 scope. Each lane displays kind, runtime
node, profile label, automation owner, takeover, and recording state. Lane and
profile IDs are immutable; generation increments on ownership transfer.

Each `task_owned` and `user_context` lane runs its own Chrome, which an idle lane
gives back. After 10 minutes with no stream subscriber and no engine call, the
engine closes the lane's view, and its Chrome process exits. A lane that is
navigating, recovering or crashed is never closed this way. The lane stays: a
`ready` lane rests as `suspended`, a lane still `provisioning` stays so, and it
remembers the last `http`/`https` URL it showed. The idle check runs only while
some lane has a Chrome, so it stops when the last one exits. The next
`dev.browser.attach` stream or engine call (screenshot, capture, inspect,
viewport, navigate) provisions a new view through the normal path, on the same
profile. Before that call is answered, the remembered URL is navigated again
through the provider's gate, which checks DNS and policy afresh, exactly like
`dev.browser.navigate`. A navigation of the caller's own replaces it. The lane
returns to `ready`, or stays `suspended` under human takeover. Meanwhile the
screencast stream sends `{kind: "opening"}` and then `{kind: "opened"}` control
messages, and the pane keeps showing "Opening the page…" rather than a blank
page. Nothing in this changes the lane's generation.

A Chrome process that exits on its own, or a page whose renderer crashes, puts
the lane to rest the same way at once: the view closes, a `browser-gone` crash
diagnostic is written, the lane's streams close `incompatible` (the pane offers
Reconnect), and the next attach or engine call starts Chrome again on the page
it showed.

Navigation permits `http`/`https` only. Resolve and revalidate DNS/IP before
connection and after redirects; block cloud metadata, loopback privileged
routes, Unix sockets, private/LAN ranges unless the selected target is a proven
Adea-owned loopback service on that runtime node. Redirects repeat policy.
A server running in one of a Local or Worktree session's own terminals is such a
service for that session's lanes, and for no other session's: at every hop to
`localhost`, `127.0.0.1` or `[::1]` the host looks at the listeners again and
applies the rules of the session's port inventory, `[::1]` included. A port that
another program also listens on, ports 80 and 443, and every other local address
stay refused. The pane's Ports list opens such a server in the lane shown.

In a Sandbox session's lanes `localhost` is the sandbox. When a lane opens a port
that the inventory verifies there, the host listens on this computer's loopback
and carries each connection into the guest with `sbx exec`; nothing is published.
The server keeps its port number, and the sandbox's other verified servers open
beside it on theirs, so a page can call its own API. Where a program here already
has the asked port, the lane opens another one, and a server beside it stays
closed. A redirect to a port that moved this way is refused. A forward closes when
its server or sandbox is gone, after 10 minutes without a connection, and with the
app. Like any dev server, it can be reached by other programs on this computer.
Policy is provider-controlled, never engine-controlled: the lane engine must
obtain admission from the provider before opening every connection — the
initial URL and every redirect target — and may connect only to the freshly
resolved addresses that admission was computed on (DNS is re-resolved per hop,
so rebinding between hops is refused). A redirect chain is bounded and a loop
back onto an already-visited hop is refused. Visits are counted within one
chain: each navigation the person or agent starts (and each one the page
starts) has its own ledger, so opening the same URL again is never a loop.
A lane under human takeover navigates too (its generation moved with the
takeover, so the agent's old grants are inert) and returns to `suspended` when
the navigation lands; a takeover during a navigation settles to `suspended`
when it lands. An engine-reported final URL is
never trusted: the provider verifies it against its own admitted-hop ledger
and reports the last admitted URL; an engine that lands elsewhere or bypasses
the gate fails closed (lane crashed, typed `ssrf_blocked`).

A new navigation of a lane takes over from one still running: the older one stops
loading and ends `navigation_blocked`, and the newer one starts once it has
settled. Only the page a resting lane opens again never takes over. An address
that opens no page (a download, an empty answer) ends `navigation_blocked` and
leaves the lane on the page it shows.
Downloads/uploads, clipboard, camera, microphone, geolocation, notifications,
popups, and certificate exceptions are lane-specific and default denied. A
lane's Chrome refuses every download, and a toast says so when the lane's page
started it. A window a page opens is never shown, so a sign-in in one works only
if it finishes without the person's input.

A page's own dialogs are answered at once, because a headless Chrome shows none
and an open one stops the page: an `alert` and a `beforeunload` are accepted, a
`confirm` or `prompt` is answered Cancel. Each but `beforeunload` adds a console
row with its text.

A site that asks for a name and password (HTTP Basic or Digest) is answered as if
Cancel was pressed, so the page never waits, and the pane shows its own sign-in form
naming the site. What the person types is used once, for that site only, on a reload,
and is kept nowhere. Only a page or a frame asks; a picture or a script never does.

A lane shows one page, so a page never gets a second window. A window opened by a
person's click or key (a `target=_blank` link, `window.open`) opens its http or
https address in the lane instead, through the page's navigation gate. Any other
is refused with a policy diagnostic. The window itself, and a tab a middle or Ctrl
click opens, is held before its first request and closed.

The browser pane sends URL entry, port-preview selection, and reload through
`dev.browser.navigate`, binding the request to the selected lane and its current
generation. A port-preview row must pass the host's Adea-ownership and listening
checks, then navigate its explicit requested URL; it must not depend on URL-field
focus or substitute a target-list refresh. The current operation contract has no
back/forward history commands, so those controls remain disabled and must not
present a target refresh as browser history.

The browser pane's DOM inspector uses an explicit CSS selector against the
active page target. It sends `dev.browser.inspect` with the selected target ID,
the lane's expected generation, and a lane-resource binding; it does not claim
to pick an element from preview pixels. A returned inspection may show the
element role, accessible name, and bounds. Selector-based DOM inspection is
separate from screenshot display, coordinate annotation, and live frame
subscription. Results are cleared when the lane, target, selector, or emulated
viewport changes. The current caller/transport gap and bounded amendment are
recorded in the browser caller gap note.

The BrowserPane screenshot action binds `dev.browser.screenshot` to the
selected lane generation and current page target. It may display only metadata
from the returned `ScreenshotRef`: reference ID, dimensions, content type,
expiry, and the exact host-provided `redacted` boolean. The caller does not
request or display screenshot bytes. Runtime instance, scope, session, lane ID
and generation, target/navigation, or emulated-viewport changes clear the
displayed result and make pending success and error replies inert; unmount does
the same for pending replies. This metadata-only result is not a pixel preview
and does not authorize rendering bytes when `redacted` is false. Annotation
still has its separate control capability and provenance contract.

#### Send to chat (2026-11-25)

`dev.browser.capture` (capability `dev.browser.read`, `browser_lane` resource) is the
one operation that returns screenshot bytes, and only to fit a chat attachment. Body:
`{ browserLaneId, expectedGeneration, targetId, mode: 'viewport' | 'full_page' |
'element', selector?, clip?, maxBytes? }`, with `maxBytes` 1,024 to 131,072 (the chat
attachment limit, which also caps it host-side). The reply is a `BrowserCapture`: the
recorded `ScreenshotRef`, `contentBase64` whose decoded length must equal the reference's
`byteLength`, the page's address, title, viewport size, scroll and device scale, the
captured `clip` in CSS px of the document, the image `scale` (image px per CSS px), and,
for `element`, the element's description.

- The host reads the page in an isolated world. `viewport` is the visible area;
  `full_page` is the whole document, cut at 16,384 CSS px tall, captured with
  `captureBeyondViewport`; `element` crops to the selector's box padded by 8 CSS px, or to
  `clip` when the selector no longer matches, else `not_found`. A selector over 1,024
  characters or with control characters is `invalid_state`.
- The image starts at device scale, lowered to fit a 4,096 px edge and 2.4 MP. Small
  images try PNG first, then JPEG at quality 85, 72, 60 and 48, then the scale drops by a
  quarter, for up to six rounds. Nothing over `maxBytes` is returned: the last refusal is
  `limit_exceeded`.
- The element description holds a selector checked to match exactly that element (test
  ids, then id, then name/ARIA/placeholder/title attributes, then a path), the tag, role
  and accessible name (Chrome's accessibility tree when it answers), up to 30 computed
  styles, the box, text cut at 2 KiB and outer HTML cut at 8 KiB. The HTML is taken from
  a scrubbed clone: script, noscript and template contents emptied, event handler
  attributes dropped, secret-named attributes and form field values replaced by
  `[redacted]`. No cookie, storage value or request header is read.
- The reply's address, and the one a screenshot is filed under, is the page the browser
  shows, which a link may have changed since the last navigation asked for. A page that is
  not http or https keeps the last one the navigation gate admitted.

The browser pane offers it as Send to chat: a screenshot of the visible area or the full
page, the picked element (its cropped image plus a Markdown context file), and submitted
annotations (one image per view with numbered marks drawn in, plus a notes file with each
mark's place in CSS px and its note; several annotations go as one message, and marks on
more than three views stay in the batch for the next one). The pane
again redacts the address (user info, credential-named query values, a fragment with
parameters) and the element HTML (the same scrubbing, plus credential query values in URL
attributes and long inline data) before anything leaves it. Delivery uses the
`adea:insert-files` event to the composer marked `data-insert-files`, the same pattern
as `adea:insert-text`: the chat composer on screen that takes files wins; of several, the
focused one, else the one used last, else the person picks. With no chat, element and
annotation notes go to the terminal as text (the focused pane, else the one used last,
else the only one, else a pick), and a screenshot is copied to the clipboard instead. The
files are ordinary staged attachments, bound by the limits above.

Cookie import is opt-in, source/profile/origin scoped, previewed, encrypted at
rest, and atomic: any write/cancel failure rolls back the whole import. Each
browser profile is its own source (Chromium profiles keep their store under
`Network/Cookies` since Chrome 96, or `Cookies` before; a profile is named as
`Local State` names it). `dev.browser.cookieSourceDomains` lists one source's
domain families with their cookie counts, busiest first, from the host column
alone: no cookie name or value, and no Keychain read. `importable: false` marks
a family the policy never imports (google.com). The panel lists them with a
search and checkboxes, takes a typed domain too, and plans exactly the checked
domains (at most 128); a plan reads only the source rows under those families,
so a large profile is not refused for cookies the plan would skip. Maximum
10,000 cookies and 16 MiB serialized input. Preserve partition/SameSite
semantics. A lane whose browser runs takes the cookies through that browser
(CDP), so the page has them at its next request; one whose browser does not run
gets them in its profile's cookie file. Cookie values never enter events/logs. Reset cannot affect the
user's normal browser profile.

Sources per platform:

- macOS: Chromium profiles under `~/Library/Application Support/<vendor>`.
  The key comes from the "<Vendor> Safe Storage" Keychain item (PBKDF2-SHA1,
  1003 iterations). Firefox profiles are under `Firefox/Profiles`, and Safari
  is reported as `unsupported_format`.
- Linux: Chromium profiles under `$XDG_CONFIG_HOME` (default `~/.config`) in
  `google-chrome`, `chromium`, `BraveSoftware/Brave-Browser` and
  `microsoft-edge`.
  - A `v10` value uses the fixed password "peanuts".
  - A `v11` value uses the "<Vendor> Safe Storage" secret from the Secret
    Service. It is read with a bounded `secret-tool lookup application
    <app>`, then `kwallet-query`. Both take a fixed argv, the stdout is
    bounded, and the stderr is only noticed, never kept.
  - Both use PBKDF2-SHA1 with 1 iteration.
  - The secret is asked for only when a chosen row is `v11`.
  - Missing secrets are typed, never a partial import: no service or client
    is `secret_service_unavailable`, and no item, or a locked one, is
    `secret_not_found`.
  - Firefox profiles are under `~/.mozilla/firefox`,
    `$XDG_CONFIG_HOME/mozilla/firefox`, the snap
    (`~/snap/firefox/common/.mozilla/firefox`) and the Flatpak
    (`~/.var/app/org.mozilla.firefox/.mozilla/firefox`). Each is named from
    `profiles.ini`.
- Windows: Firefox profiles under `%APPDATA%/Mozilla/Firefox/Profiles` are
  importable. Chrome and Edge profiles are listed with availability
  `unsupported` and the detail "app-bound encryption"; other Chromium vendors
  are listed as `unsupported` too.

All schemes use AES-128-CBC with a 16-space IV. A store whose `meta` version
is 24 or later prepends the SHA-256 of the host, which is checked before it is
stripped, so a wrong key is a typed `decryption_failed`, never a misread value.

The lane profile is sealed as its browser reads it:

- macOS: the "Chromium Safe Storage" Keychain item.
- Linux: the lane's Chrome runs with `--password-store=basic`, so values are
  `v10` under "peanuts".
- Windows: AES-256-GCM under the 32-byte `Local State` key, sealed with DPAPI
  for the current user through a bounded PowerShell `ProtectedData` call. A
  profile that has never run gets a fresh key.

Screencast defaults: 30 FPS, maximum 60; a lane whose CSS viewport times the
render scale (2) is at most 1,600,000 device pixels streams at the 60 FPS
ceiling, a larger one at 30, whatever the pane's scale. A frame is the CSS
viewport at the pane's device scale, capped at the render scale, so a 1x pane
gets 1x frames. Maximum 4096×4096 and 8 MiB/frame;
JPEG at quality 90; one in-flight plus one newest complete frame (each Chrome
frame is acked on arrival and the newest wins); input maximum 240
events/second, where one pane input batch counts as one input;
resize/takeover/input carry lane/session/generation/viewport sequence. Stale
subscriptions and old input are inert. Escape always releases human capture.

The pane coalesces pointer moves and wheel deltas into one `batch` input per
display frame (at most one per 16 ms); a press, release, key, pasted text,
copy or popup choice is never dropped or reordered and flushes the batch at
once. A batch is `{ kind: 'batch', seq, events }` with at most 64 events; the
engine checks and bounds every event, then sends their CDP calls in order
without awaiting each reply. A wheel is a CDP `mouseWheel` with the real
pixel delta (line and page deltas converted by the pane). Smooth scrolling is
off in the lane so one wheel moves the page by its whole delta in one frame.
At a fixed zoom whose page is larger than the pane, a wheel moves the pane around
the page first and reaches the page once the pane is at its edge.

A browser `video` frame may carry `page`: the page's scroll offset and scale
from the screencast metadata, the document's scrollable size from
`Page.getLayoutMetrics`, and `inputSequence`, the newest batch Chrome had
handled when it drew the frame. The pane uses it to scroll optimistically (it
draws the last frame shifted by the unreflected wheel deltas, clamped to the
document's scroll range, so the real frame takes over without snapping back)
and to show input-to-frame latency and frame rate in the console devtool.
On the relay `page` travels on a frame's first chunk only. A frame's width and
height are the CSS size the screencast metadata names (`deviceWidth`,
`deviceHeight`); a frame whose pixels are of another aspect than that size (a
surface mid-resize) is acked and not shown, and the pane draws every frame at
its own aspect, never stretched on one axis. A page narrower or shorter than a
window can be (Chrome keeps a window about 500 px wide, so the Phone preset's
390 px page) can arrive in the top-left of a larger surface, which macOS
screencasts whole. When the pixels show such a surface (within 640 CSS px), the
frame names the page's size and `page.surfaceWidth`/`surfaceHeight` the
surface's; the pane draws only the page's corner, and the screencast is
restarted with the surface's bounds at the pane's scale, so the page keeps its
full scale.

The stream's `data` frames carry CBOR control messages from the lane to the
pane: the page agent's pointer cursor and page background, a popup to draw,
copied text, the main frame's new address (`location`, sent on
`Page.frameNavigated` and `Page.navigatedWithinDocument`, so a link, a form,
`history.pushState` or an anchor moves the pane's URL field; Chrome's error
page is not an address), a download the lane refused (`download`), and a
first-use browser download's progress (`install`, with `phase` and `percent`,
or `phase: 'failed'` before the stream closes).

Human input reaches the lane through `dev.browser.input`, which returns a
`DevStreamGrant` for a write-direction `browser-frames-v1` stream bound to the
lane resource and generation. Input is admitted only while the lane's
automation owner permits the caller: a `human_takeover` lane accepts the
controlling user's input, a `task_owned` lane accepts input only within the
owning task's grant, and `none` rejects input. Ownership transfer increments
the generation, so input granted under an old generation is inert.

The `browser-frames-v1` handler may receive a valid stream grant immediately
after lane creation, before navigation or screenshot has provisioned a view.
The host resolves the lane from its registry, provisions the owner-scoped view
at stream attach, and checks the lane generation again after asynchronous setup
before publishing frames. A missing lane, stale generation, or failed setup
closes the stream with a typed refusal; a valid first attach is not treated as
stale merely because no view existed yet. The handler installs the stream's
close cleanup before provisioning begins, so a socket that closes while the
view is starting cannot acquire a subscriber after setup completes; an
authoritative generation change during that window also refuses the attach.

The packaged browser engine spawns one headless Chromium per lane from the
shell worker and drives it over `--remote-debugging-pipe` (fds 3 and 4) with
its own CDP client, keeping the `BrowserWebView` surface, Bun.WebView's
default flags (without `--disable-gpu`), the per-lane profile directory and
the `url: false` start. GPU raster is requested on macOS (ANGLE Metal) and
Windows (ANGLE D3D11); Linux keeps SwiftShader unless `ADEA_BROWSER_GPU=1`,
and `ADEA_BROWSER_GPU=0` keeps it everywhere. `ADEA_BROWSER_HOST=bun-webview`
selects the `Bun.WebView` host instead, and `=pipe` forces the pipe.
Page events count only when they come from the page's own session once it is
known; an attach announced from the browser session (Chrome's own attach of
the page, sent before the reply that names it) is never taken as a frame.

Windows starts on Bun.WebView: Chrome there reads its pipe from inherited
fds 3 and 4, which Bun's Windows spawn is not known to pass. On any host the
lane switches to Bun.WebView for good in two cases:

- a spawn that cannot hand over the pipe (`PipeUnsupportedError`), right away.
  This includes a pipe that fails to open with `EBADF`, `ENOTSUP`, `EOPNOTSUPP`
  or `ENOSYS` (Bun's Windows spawn reports `EBADF` for fds 3 and 4); the browser
  it started is stopped first;
- on Windows only, a browser that exits before its first pipe record. The
  lane's recovery relaunch then runs on Bun.WebView.

Bun.WebView runs one `cdp()`
at a time, so that host's CDP calls are queued in order (a refused screencast
ack would otherwise stop the frames). Each view requests an
owner-only persistent `dataStore` directory derived from the immutable lane
profile identity, under `<data dir>/dev-runtime/browser/profiles`. The data dir is
the shell's own: `ADEA_DATA_DIR` when it is set and not empty, otherwise
`~/Library/Application Support/Adea` on macOS, `%LOCALAPPDATA%\Adea` on Windows,
and `$XDG_DATA_HOME/adea` (default `~/.local/share/adea`) on Linux
(`desktopDataDir` in `desktop-profile.ts`); the shell's own Electrobun window
(system webview, or CEF on Linux) is never reused.
One process per lane gives each lane its own process-level data store; the
packaged macOS acceptance evidence for that isolation is still required.

The lane's browser is resolved in order: `ADEA_BROWSER_PATH`; an installed
Google Chrome, Chromium or Chrome for Testing; Microsoft Edge on Windows;
else Chrome for Testing's `chrome-headless-shell`, downloaded on first use.
On Linux a snap Chromium is passed over, since its confinement cannot open
the lane profile. The real binaries (`/opt/google/chrome/chrome`,
`/usr/lib/chromium/chromium`, ...) come before the `/usr/bin` launchers, and a
launcher script is replaced by the browser binary it execs, or passed over
when none is found, so a person's `chromium-flags.conf` never reaches a lane.
The browser starts without `CHROMIUM_FLAGS`-style variables, with
`--disable-extensions`, and with the lane's own flags last. The download is pinned by version, SHA-256 and size per
platform in `headless-shell-pin.json`, comes only from the pinned host,
resumes a partial download with an HTTP range, is verified before anything
is unpacked, unpacks into a staging folder that is renamed into place in one
step, and records the executable's digest, which every later use checks
again. The pane shows the download's progress and offers a retry when it
fails. The resolved executable reaches the factory as `backend.path`.

The lane's size is applied as the window bounds (with full headless Chrome's
window frame, measured once on the first resize, added) and as
`Emulation.setDeviceMetricsOverride` with the pane's device scale, at
provisioning and on every viewport change; a viewport change that arrives
while the lane is still being prepared waits for the preparation, so it is not
undone by it. The screencast is stopped and started again with the new bounds
(the CSS viewport at the pane's device scale, capped at the render scale).
Viewport changes apply one at a time and only the newest waiting one runs, so
two fits sent close together cannot interleave and leave the older size. The
pane fits the lane to its box on every resize, after 200 ms without one, and
again after a takeover, a release or a lane state change; a fit the lane did
not take is sent again on the next change. Frames that keep disagreeing with
that size get it applied again, at most every 2 s.

A page agent runs in an isolated world (`adea-lane-agent`) of every frame of
the lane and reports through a CDP binding: the main frame and its in-process
frames get it through `Page.addScriptToEvaluateOnNewDocument`, and each
cross-site (out-of-process) frame attaches paused through `Target.setAutoAttach`
(`flatten`) on hosts that can talk to frame sessions (the pipe client), gets the
binding, the script, its own document gating (`Fetch`) and diagnostics, and
then runs. A frame's reports are in its own coordinates; the engine places a
frame's popup on the page by adding each frame element's content box
(`DOM.getFrameOwner` and `DOM.getBoxModel`, frame by frame up to the page) and
commits the choice in that frame's world. Only the main frame's world reports
the page background, and a pointer over a frame never lets the pane scroll the
page ahead. It draws nothing in the page: it reports the cursor under the
pointer as Chrome resolves `auto` (an I-beam on a glyph of selectable text and
in text fields, a hand over links, the arrow beside text and where
`user-select: none`) and the page background, and for a `<select>`
and the date, time, datetime-local, month, week and colour inputs, whose
popups a headless page cannot show, it keeps the native popup closed and
reports the control and its options. The pane draws the popup as an ADEA
popover; the choice returns as a `popup` input event, and the agent sets the
value and fires `input` and `change` as a person's choice would. A text field's
`datalist` suggestions and a form's validation message, which a headless page does
not draw either, are reported the same way and drawn by the pane. Only reports
from the agent's own worlds are taken. A page's file input is
intercepted (`Page.setInterceptFileChooserDialog`): within 10 s of a press or
key in the pane, the shell's open dialog is shown and the chosen paths are set
with `DOM.setFileInputFiles`; a chooser the page opens on its own gets nothing.
A drag the page starts is intercepted too (`Input.setInterceptDrags`): it follows
the pointer with `Input.dispatchDragEvent`, drops where the button is let go, and
Escape gives it up.
Copy and cut read the page selection in the agent world and send it to the
pane's clipboard, a long one in several control messages (`more: true` on all but
the last, 1 MiB of text at most); paste sends the text as `Input.insertText`, a long one in
parts of at most 3,000 bytes and 480,000 bytes in all, past which the pane says only
the start was pasted. A page's own copy button (`navigator.clipboard.writeText` or
`execCommand('copy')`) reaches the person's clipboard only within 5 s of a press or
key in the pane; a page never reads it. Keys go through a hidden text field over the
canvas, so an input method can compose there and only its finished text is sent;
they reach the page only while that field is focused; app shortcuts stay with ADEA, and on
macOS editing shortcuts carry their editing commands, which headless Chrome
does not map itself.
The engine enables CDP `Fetch.requestPaused` for document requests before
navigation. It calls the provider's admission hook for the initial request and
each redirect, continues only admitted URLs, records diagnostics, and fails
closed when the view reports a navigation error. The diagnostics the console
devtool lists come from `Runtime.consoleAPICalled`, `Runtime.exceptionThrown`
(uncaught errors, with where they were thrown), `Log.entryAdded` (browser
messages; its network lines are left to the network rows) and the network
domain (a 4xx or 5xx response, a failed load, with origin and path only: no
query string or fragment). A cancelled load and a document the lane's own
policy refused already have their row. The devtool reads the lane's newest
200 rows, again every 1.5 s while it is open. CDP
`Page.captureScreenshot`, DOM inspection, viewport emulation, and
`Page.startScreencast` provide the live host surface. Screencast publication
uses the one-in-flight/latest-frame bound and sends `video` frames through the
authenticated `browser-frames-v1` stream; write frames decode only bounded
CBOR input controls, and Escape invokes the generation-fenced release path.

The current Electrobun 2.0.5 shell declaration exposes only `BrowserWindow`
and its view's id, renderer and partition; it has no CDP handle for the human
embedded CEF context. The
engine therefore keeps that context isolated and does not claim a CEF target
until the packaged host exposes an authorized BrowserView seam. Packaged
macOS CEF evidence remains a required #537/#426 acceptance gate.

When the CDP target contains iframes, `Page.getFrameTree` supplies child-frame
targets and `Page.createIsolatedWorld` gives selector-based inspection a
frame-specific execution context. `dev.browser.inspect` can therefore query
same-origin and cross-origin iframe DOM through the authorized CDP target
without injecting a page script. This host operation does not provide
preview-pixel click picking. Screencast frames remain compositor output for the
whole page; they include iframe pixels but carry no separate iframe byte
stream. A future requirement for per-frame capture or frame-specific redaction
needs a host adapter that exposes OOPIF capture identities and coordinate
transforms.

Profile directories remain immutable and owner-only, but Bun's Chrome backend
does not expose a process-per-`dataStore` guarantee. The engine refuses to
reuse a lane directory while it is alive; this is useful lifecycle protection,
not proof that two Chromium profiles cannot share process state. Packaged
acceptance still needs an independently supervised browser process per lane or
an equivalent CEF profile boundary before cookie/profile isolation can close.

Screenshots/annotations carry origin, viewport, time, lane/profile, and
redaction provenance; maximum 25 MiB each and workspace retention limits apply.
Browser page content cannot invoke Adea commands through origin or loopback.

Responsive emulation is always available. iOS uses verified `xcrun simctl`
inventory; Android uses verified `adb`/emulator inventory. Commands use fixed
argv templates and inventory IDs. Starting/stopping is explicit, and Adea stops
only a still-identity-matching process it launched. Physical devices require a
separate pairing/grant.

## Computer use lanes

A computer-use lane is the one supervised surface through which an agent
harness may view the execution host's real desktop (bounded screen frames) and,
where separately consented, synthesize keyboard input. The lane is a
session-scoped grant: it is created for one `runtimeSessionId`, dies with that
session (closure revokes every outstanding consent and frame/input stream), and
never becomes a global permission. Lane and consent IDs are immutable; the
generation increments on every ownership or authority transfer, and input or
capture authorized under an old generation is inert — dropped without error,
never executed.

Lane states: `idle` (created, no live authority), `granted` (a consent record
is active and the permission state behind it still holds), `suspended` (human
takeover), `closed`, `crashed`. `automationOwner` is `none`, `agent`, or
`human_takeover`. `dev.computeruse.takeover` suspends agent input instantly and
increments the generation; `dev.computeruse.release` is the Escape path and
returns authority to the base owner with a new generation. Closing the lane is
the kill switch: input authority is revoked immediately, in-flight captures
stop at the next publication boundary, and stale-generation input is inert.

The authority gate fronts every operation and re-derives every decision from
facts it owns — the provider trusts no engine, harness, or caller claim:

1. the M10 channel gate (identity, proof, replay, expiry, capability set,
   scope shape) has already passed;
2. the lane exists and belongs to the command's
   `(account, workspace, runtime node)` scope — the scope binding is the
   runtime-node authority, never a session string alone;
3. the command's `expectedGeneration` equals the lane generation;
4. the lane's automation owner admits the principal (`human_takeover` accepts
   only the controlling user; `none` accepts nothing);
5. a consent record ties the operation to the #471 permissions substrate: the
   record is issuance-backed (created by `dev.computeruse.consent` with an
   owner confirmation, mirroring the owner-approval verifier's fail-closed
   semantics), scope/lane/generation-bound, single-use, and expires within
   60 seconds; a consumed, expired, wrong-scope, wrong-generation, or
   forged record refuses. The consent request carries only the owner
   approval's `reference` — never the scope, action, or validity window —
   and the gate resolves that reference inside the `authorize computer-use
   input` action and scope against the shared durable owner-approval ledger.
   A reference no owner prompt ever issued has no issuance record to consume
   and refuses, so a caller — including any authenticated channel holding
   `dev.computeruse.control` — cannot mint input authority for itself. The
   permission state is settled first, so a denied host returns its Settings
   remediation rather than an approval-shaped refusal, and a request that
   could never be granted does not burn the owner's confirmation;
6. the permission state behind the record is still fresh: input requires the
   accessibility probe to report `granted`, and the gate re-probes through the
   permissions service when its snapshot is older than the record's window. A
   permission that moved from granted revokes admission immediately; a probe
   that cannot answer refuses admission — it never defaults to allowed.

All capture and input execute through the authorized fixed-argv host-tooling
path with launch/audit records; free argv elements never come from caller
text. No synthetic input ever originates from browser context: input reaches
the lane only as `desktop-frames-v1` write frames minted by
`dev.computeruse.input` from an authorized execute reply against the caller's
authenticated channel identity, and every frame is re-admitted through the
same gate with per-submission sequence and the lane's hard 240-inputs/second
rate cap before the engine may inject anything.

Screen frames inherit the screencast rules, keeping a 15 FPS default (60 maximum),
4096×4096, 8 MiB per frame, one in-flight plus one newest complete frame, and
stale generations/sequences are inert. Frames carry
scope/lane/generation/sequence provenance, are classified before leaving the
host, and inherit workspace screenshot retention when attached to the
canonical session.

Frame publication (issue #624) is the read direction of `desktop-frames-v1`.
A read attach is gated on a FRESH screen-recording preflight answer: capture
that cannot be proven closes the stream typed (`revoked` for a refused or
unanswered prompt, `incompatible` for an unanswerable probe) and no frame is
ever fabricated — the capture tool itself cannot detect a missing grant (it
exits 0 and produces wallpaper-only frames), so the preflight is the only
honest gate. When the preflight proves the grant, the publisher captures the
main display through the macOS `screencapture` host tool (fixed argv, engine
generated temp path), parses the PNG dimensions, and enforces the bounds
before the pacer sees a frame; an over-bounds capture is a typed refusal
(downscaling is not available in this lane), never a silent shrink or drop
into a placeholder. Observation rides the lane's authority fences: a live
consent record is required (publication never consumes the single-use record
— consumption mints input), and every publication tick re-derives lane state,
generation, automation owner, and the consent's permission digest, so a
takeover or kill switch stops frames synchronously in the same call and a
moved TCC state stops them at the first boundary after the consent freshness
window. Every published frame is classified before egress: the frame record
carries lane/session/generation/sequence provenance and the classification
`restricted_local` (full-desktop pixels can include credential prompts) with
`redacted: false` recorded honestly — no pixel-level redaction exists in this
lane; the consented, authenticated channel is the boundary. Delivery follows
the shared screencast flow control: the grant's frame bound is the initial
credit, acks refresh it, a frame larger than the remaining credit is never
sent, and the newest complete frame waits instead of queueing.

Capability probing is honest per the permissions page's rules: a capability
exists only where a probe or host tool can prove it. Input synthesis requires
the accessibility grant (the `osascript` System Events probe proves it) and a
fixed-argv input tool on the host. Screen capture requires the screen
recording grant, which the JXA `CGPreflightScreenCaptureAccess` preflight
measures for the responsible process without ever showing the consent prompt
(issue #624): a `true` answer proves the capture capability available, and
anything less — a `false` answer, an unanswered prompt, or a probe that
cannot answer — keeps capture refused with the probed state or the exact
missing piece; the preflight proves only granted and not-granted, so a
`false` answer reports the fail-closed `denied` state and the Settings pane
is the repair path for a refusal and a never-asked prompt alike.
`dev.computeruse.capabilities` reports the row truthfully.
Accessibility-tree reading has no authorized bridge in this lane
and reports the same unavailable treatment. Capability-missing and
permission-denied states block launch with actionable guidance through the
permissions page (denied accessibility routes to the exact Settings pane); TCC denial is never
silently degraded into a working-looking lane.

The lane has no native ScreenCaptureKit bridge and no authorized
accessibility-tree bridge to the Bun process: capture goes through the macOS
`screencapture` host tool behind the preflight gate, and AX-tree reading stays
typed-unavailable (issue #624 leaves it deliberately out of scope). The
browser CDP frame path cannot satisfy computer-use capture: it sees only the
browser lane and cannot claim the full desktop. #542's packaged real-TCC
frame gates (granted-preflight frames flowing end to end, TCC-denied refusal
copy on the packaged bundle identity, revocation timing against a live
desktop) remain owner-side evidence: this machine class cannot grant Screen
Recording headlessly, and the packaged lane must record the bundle's own
permission identity, frame provenance, and generation revocation behavior on
a host where the grant is real.

| Capability | Depends on                                                   | This lane's honest state until proven otherwise                                                             |
| ---------- | ------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------- |
| input      | accessibility grant + host input tool + active consent       | `denied`/`not_determined`/`unavailable` mirrors the probe; never assumed                                    |
| capture    | screen recording grant (preflight probe) + host capture tool | `denied`/`not_determined` mirrors the preflight; `capability_unavailable` only when the probe cannot answer |
| ax_tree    | accessibility bridge for tree reads                          | `capability_unavailable` (no authorized bridge in this lane)                                                |

Threat-model closure (see `docs/security/dev-view-threat-model.md`,
TM-015–TM-017): agent-driven typing into privileged surfaces (password
fields, Terminal, sudo prompts) is bounded by consent records that name the
session, are single-use, and die with the run — but the residual risk is
accepted and documented, not engineered away; capture of secrets
(keychain/password-manager prompts) is bounded by the #624 fences — frames
flow only while the screen-recording preflight and the lane's live consent
hold, are classified `restricted_local` before egress with honest
`redacted: false` provenance, and stop at the next boundary after revocation
— while pixel-level redaction of credential surfaces remains unbuilt and the
residual risk stays documented; grant escalation via harness compromise
is bounded by the gate re-deriving every admission from provider-owned state,
so a compromised harness can never extend, replay, or widen a grant.

## GitHub provider

The provider exposes host-neutral IDs and DTOs. GitHub response objects
never enter UI state. Reads prefer API/GraphQL and use ETags/cursors; `gh` is an
authenticated transport option, never output to scrape.

Credentials are host/account scoped. Enterprise hosts require explicit trust;
github.com credentials are never sent elsewhere. Every `gh` child and every
push resolves the active workspace's git hosting binding for its host
(Workspace connections): a binding adds that host's token to the one child's
env; no binding is the device's own `gh auth`, recorded `device_default`. All mutation results are
reread before success. PR create uses an idempotency/reconciliation key and
searches for an existing matching head/base after timeout. Before a PR-create
POST, the host durably records the authorized scope, repository, head, and base
as an opaque key under its owner-only runtime data directory. It returns only
an exact open head/base match whose head owner and base repository match the
authorized remote. A per-key file lock fences concurrent host processes before
the POST. A timed-out POST, lost response, verification failure, or
host crash keeps the record: later attempts reread GitHub, reconcile when the
matching PR becomes visible, and refuse another POST while the outcome is
unknown; the same holds for an HTTP 5xx response or any other failure without
an observable HTTP verdict. A definitive refusal that proves GitHub created
nothing — an HTTP 4xx response body, or a pre-flight failure that never
reached GitHub's evaluator (missing `gh` binary, pre-flight auth gate,
rate-limit throttle) — clears the record after one final reread, so an
"already exists" refusal reconciles and a pure validation refusal leaves the
head/base pair retryable instead of wedged (#597). A successful POST also
requires an authoritative reread before the record is cleared. A corrupt
retained record also blocks further POSTs. An
unresolved record requires manual GitHub verification; the UI must never
silently retry creation for the same head/base.

Push defaults to normal fast-forward/upstream setup. Force requires a separate
plan and confirmation using `--force-with-lease=<ref>:<expectedSha>`; raw force
is prohibited and protected/default branches refuse. Update branch shows exact
base/head SHAs and strategy; merge/rebase is explicit, conflicts remain
recoverable, and reset/force-push is never automatic.

PRs are draft by default per repository policy. Merge is explicit, uses the
repository's permitted strategy, and refuses unresolved required checks,
reviews, conversations, or branch rules. No admin bypass.

Issue, PR, review, and check text/logs are untrusted display content. They are
sanitized, bounded, and never automatically inserted into a privileged prompt
or shell command.

`dev.gitlab.repositories` mirrors it for the project picker's GitLab source:
a fixed-argv `glab api projects?membership=true&archived=false&order_by=last_activity_at`
read on gitlab.com (owned, group and shared projects, most recently active
first, at most 100 per page, 200 in all), mapped to the same
`GitHubRepositorySummary` rows with `path_with_namespace` as `nameWithOwner`.
Nested group paths stay whole: the clone body's owner path is everything before
the last segment. The REST page size stays fixed across requests so that numbered
page offsets do not overlap; only the final result is truncated to the requested
limit.

`dev.github.repositories` is the provider's one account-scoped read: it lists
the authenticated `gh` account's repositories (the add surface's "From
GitHub" import source) without a repository resource. The listing covers the
account's owned, collaborator, and organization-member repositories (a bare
`gh repo list` only lists personally owned ones, which hid every organization
repository). The invocation is a fixed-argv `gh api graphql --hostname
github.com --input - --method POST` of the viewer's `repositories` connection
(fixed document, `first`/`after` variables on stdin, newest-updated first, at
most 100 per page) through the bounded runner (the workspace git-hosting
binding resolves its token env exactly like every other `gh` child). The
host follows the cursor until `N` entries are read; `N` defaults to and caps
at 200. A partial reply (an organization that enforces SAML SSO answers with
an `errors` entry beside the repositories it could read) still lists what was
readable; a reply with no data fails closed. The reply is a strict
`GitHubRepositorySummary[]<=200` — the DTO normalizes gh's upper-cased
GraphQL visibility enum to `public`/`private`/`internal` before the literal
guard. Reads cache with the provider's short TTL and every gh failure answers
through the shared typed classification (unauthenticated, rate-limited,
remote-unavailable), credential-redacted. It names remotes to clone; it never
implies a local registration, and it feeds only the managed-clone binding
described in the add-surface contract.

### Pull request collaboration (source control app)

The source control app reads and acts on pull requests across every
registered repository whose `origin` is a trusted GitHub remote. Its
operations extend the provider above under the same credential rule: GitHub
auth is the user's `gh` CLI context, and Adea stores no GitHub token.

- **Sidebar tree and the show-more bar.** The tree groups registered
  repositories under their provider owners, counts active projects whose
  every binding has no registry record separately from archived ones (the
  empty state names auto-adoption, its failure fallback, and the panel's
  remove action, and always states unregistered archived projects
  separately — auto-adopt skips them), and collapses archived projects into
  their own section. Repositories the viewer does not want listed sit below
  the show-more bar: hiding is a per-repository display preference in the
  app's scope-scoped browser storage (`hiddenRepoIds`), never an unlink —
  hidden repositories stay adopted and registered, keep their rows inside
  the collapsed group, and are excluded from the shortcut counts and the
  default selection while every newly adopted repository is visible by
  default (membership is an explicit set, so auto-adopt lands above the
  bar). The bar itself is a divider between the owner sections and the
  collapsed group, present whenever any active project exists, and it is
  the pointer fast path, not a second state model: dragging a repository
  row across the line and releasing commits the same `hiddenRepoIds` write
  the per-row hide/show controls make — below the line hides, above it
  restores. It never reorders: owner grouping and within-section order are
  fixed, so a drop on the row's own side is a no-op. The pointer mechanics
  mirror the published resize handles — pointer capture on the row, a
  6px travel threshold before a press becomes a drag, a 12px hysteresis
  band around the line before the landing zone flips (a click never
  toggles), and Escape, pointer cancellation, and lost capture abort
  without a drop and without falling through to the row's click; the line
  highlights while a drag is live and arms once the pointer crosses. Touch
  keeps its scroll (`pan-y`): a scroll that wins fires pointercancel and
  aborts the drag, so the explicit controls are also the touch path.
  Keyboard parity stays with the per-row hide/show controls; the bar
  exposes itself as a labelled separator plus a grip button that toggles
  the collapsed group, mirroring how the resize grips are exposed.

- **Read models.** `pullRequestSummaries` (one repository, newest update
  first, at most 50 a page) and `pullRequestSummary` (one PR, plus `body`,
  the compare-derived `behindBy`, and `requiredApprovals`, the larger of the
  base branch's ruleset pull request rule and its classic branch protection,
  each read best effort so a refused read — classic protection needs admin —
  leaves it absent) return `GitHubPullRequestSummary`: author
  (`user`, `bot`, or `team`), the base ref's oid (`baseSha`, omitted when
  absent), requested reviewers, the latest review per reviewer, GitHub's
  review decision, `mergeable`, `mergeState`, a check
  rollup with per-bucket counts, auto-merge, the repository's allowed merge
  methods, and closing issues. `timeline` returns comments, reviews, commits
  with their rollup state, review threads (first page only, with the first
  comment's diff hunk), and a fixed set of lifecycle events; an unknown node
  type is skipped, never guessed. `commits`, `files` (patches capped at
  256 KiB and marked `patchTruncated`), `labels`, `assignableUsers`,
  `branches`, and `compare` back the app's lists and pickers. `repository` also carries
  `defaultBranchHead` (the default branch's head SHA and check rollup), read
  best effort so a failed decoration never fails the repository read. `checks` takes
  an optional `sha` so each commit's runs can be read, and a check run carries
  its own output `title`. A commit's statuses (the older API some CI services
  report through) are listed with its check runs, as the rollup counts them. `checkLog` returns the sanitized last 512 KiB of a
  GitHub Actions job log (terminal escapes and control characters stripped,
  `truncated` set); any other check is `not_found`.
- **Transport.** GraphQL documents and every request body that carries user
  text travel on gh's stdin (`gh api --input -`); argv carries only fixed
  paths and flags. An `errors` array in a GraphQL reply fails closed.
- **Conversation writes.** `comment`, `threadReply`, and `threadResolve` are
  single operations that re-read server truth before replying. A thread
  operation first re-proves that the thread belongs to the addressed pull
  request and refuses `identity_mismatch` before any mutation is sent.
  `metadataUpdate` adds or removes reviewers (an `<org>/<slug>` login is a
  team), assignees, and labels; every login must match GitHub's login syntax.
- **Reviews.** `submitReview` binds `expectedHeadSha`: when the head moved
  since the reviewer read the diff it refuses `stale_version`, because inline
  comments would otherwise land on the wrong lines. Requesting changes needs
  a summary; a comment review needs a summary or at least one inline comment.
- **Merge outcome and branch rewrites are plan/commit pairs.**
  `autoMergePlan` binds the head SHA, the enabled state, and the method;
  blockers report a repository that disallows auto-merge or the method, a
  draft, a PR that can merge now, or a no-op. `syncBranchPlan` updates the
  head from its base on GitHub (merge or rebase, explicit and confirmed in
  the UI) and reports a branch already up to date or conflicts; GitHub's
  `viewerCanUpdateBranch` reflects up-to-date branch protection, not
  permission, so it gates nothing and GitHub refuses a viewer who cannot push. Each commit re-reads the PR and refuses
  `stale_version` when the head moved. A plan keeps its blockers, and the commit
  of a `mergePlan`, `autoMergePlan` or `syncBranchPlan` that has any refuses with
  the first one's code before anything is written, on GitHub and on GitLab; the
  way past a blocker is a new plan. The worktree-local
  `updateBranchPlan` above is unchanged.
- **#423 extensions.** `mergePlan` takes `deleteBranch`: after a verified
  merge the host deletes the head branch only when it lives in the base
  repository and is neither the default branch nor protected (by GitHub or by
  the registrar's `protectedRefs`); the reply's `headBranchDeleted` reports
  the outcome and a refusal never fails the merge. `updatePlan` patches take
  `state` (`open`/`closed`, refused on a merged PR), and `draft` now converts
  in both directions through GraphQL, since REST cannot change draft state.
- **Re-running failed jobs.** `rerunFailedJobs` resolves the job's workflow
  run and refuses `identity_mismatch` unless the job ran for the pull
  request's head branch.

### GitLab provider (source control app)

`dev.gitlab.*` mirrors 30 source control operations of `dev.github.*`
with identical request bodies, the same reply DTOs, and the capability pair
`dev.gitlab.read`/`dev.gitlab.write`. The host provider
(`apps/desktop/shell/src/dev-runtime/gitlab/register.ts`) follows the GitHub
provider's rules, with these differences:

- **Credentials.** GitLab auth is the user's `glab` CLI context (its
  per-host credential store) unless the active workspace binds a git hosting
  connection for the host, which adds `GITLAB_TOKEN`/`GITLAB_HOST` to that one
  `glab` child (Workspace connections); Adea stores no GitLab token outside
  the vault. `gitlab.com` is
  trusted; a self-managed host must be trusted explicitly. Request bodies
  carrying user text ride `glab api --input -` stdin, never argv. A missing
  binary is `capability_unavailable`; a signed-out CLI is `unauthenticated`.
- **Identity.** A merge request id is `gl:<full/project/path>!<iid>`: the
  full path keeps every subgroup. The provider re-derives the project from
  the registered repository's `origin` before any repository-scoped read.
- **Mapping.** Merge requests map to `GitHubPullRequestSummary`. GitLab's
  `Draft:` title prefix becomes the `draft` flag and is stripped from the
  title; approvals become `approved` reviews and a reviewer who requested
  changes a `changes_requested` review; `reviewDecision` follows the
  project's approval rule, whose `approvalsRequired` is `requiredApprovals`,
  and the diff's start sha is `baseSha`. The head pipeline's jobs are the checks
  (`stage / name`); an `allow_failure` job that failed is `neutral`, manual
  and skipped jobs are `skipped`. Discussions anchored to a diff position
  are threads (their id is the discussion id), `outdated` when GitLab left the
  position on an earlier head; other notes are comments;
  system notes for approval, merge, close, reopen, draft and ready, review
  requests, target changes and force pushes become review or lifecycle
  events, and other system notes are dropped. Job logs drop GitLab's
  section markers with the terminal escapes.
- **Checks.** `checks` without a `sha`, or with the merge request's own
  head, reads the head pipeline; an older `sha` reads that commit's latest
  pipeline. Only a job's latest attempt counts, here and in the rollup.
- **Writes.** Reviews post inline comments as positioned discussions
  against the head's diff refs (an unchanged line carries its old and new
  number, a renamed file both paths, read from the merge request's diffs, and a retry
  after a failure halfway posts only the missing parts), then the summary note, then the approval
  bound to `expectedHeadSha`. Merge binds the planned head through GitLab's
  `sha` guard and removes the source branch on request (never a fork's).
  Auto-merge is merge-when-pipeline-succeeds, also bound to the head.
  Updating a branch is a rebase. Draft and title changes travel through the
  title prefix. `createPullRequest` opens a draft and reconciles onto the
  open merge request for the same source and target. Re-running retries the
  failed jobs of the job's pipeline, only for this merge request's branch.
- **Refusals.** A `merge` branch update and a `request_changes` review are
  `unsupported_capability` (a plan blocker for the former); a team reviewer
  (`org/team`) is `unsupported_capability`. The app hides these actions
  through per-provider capabilities rather than failing on them.
- **Rate limits and caching.** Hot reads cache with tiered TTLs by default
  (5 min for slow-changing `account` and `project` metadata; 2 min for
  `repositories`, `pullRequestSummaries`, default-branch head and pipeline,
  `labels`, `assignableUsers`, and `branches`; 30 s for per-MR `pullRequestSummary`
  and `checks`), deduplicate concurrent in-flight requests per cache key, and
  invalidate on writes or `repository { refresh: true }`. Concurrent `glab`
  processes are bounded to two per host (`MAX_CONCURRENT_PER_HOST`). When GitLab
  returns HTTP 429, the host enters a cooldown for the parsed `retry after Ns`
  window (default 30 s, capped at 120 s): reads serve stale cached payloads when
  present and otherwise fail fast with `rate_limited` without spawning `glab`
  until the cooldown elapses.

Pinned by `apps/desktop/tests/dev-runtime-gitlab-provider.test.ts` on a
scripted `glab`; the opt-in, read-only
`apps/desktop/tests/live/gitlab-collaboration-live-read.ts` runs every read
against a real project through the production `glab` transport, or with
`--anonymous` against a public project over HTTPS (reads GitLab keeps behind
sign-in then refuse with typed errors).

### Source control app (client)

`packages/dev-view/src/source-control-app/**` is the rail's Source control
app. It reaches GitHub and GitLab only through the operations above and
holds no provider state of its own beyond these rules:

- **Projects.** The sidebar lists Dev projects whose repository `remote` is
  on GitHub or GitLab, grouped by owner or group and labelled with the
  provider (organizations, then the viewer's own account); other projects
  are counted, not listed. Archived projects collapse into one row.
- **Providers.** The client picks the operation family from the pull
  request id (`gh:`/`gl:`) or the repository's catalog provider. Each
  provider has its own account and viewer; a provider that is signed out
  shows its reason on its own projects while the other keeps working, and
  the app is disconnected only when every provider in use is. Capabilities
  per provider hide what it cannot do: GitLab offers only a rebase update,
  no request-changes verdict, and no team reviewers. The Git providers
  dialog checks every listed provider when it opens and re-checks on
  demand. A check updates the affected row in place — chip, caption, and
  busy control — and must never rebuild the menu or collapse a row's
  sign-in help while the check runs; the same no-rebuild rule holds for
  every menu fed by an async refresh, whose refetches update the rendered
  list in place instead of swapping it for a loading state.
- **Session link and agents.** A pull request belongs to the Adea session
  whose non-archived worktree has its head branch checked out in the same
  repository (a live session wins); forks never link. The link is derived on
  every sync from `dev.worktree.list` and `dev.session.list` and never
  stored. An author is an agent when GitHub reports a bot or the pull
  request has a session link.
- **Inbox grouping.** Every open pull request lands in exactly one group, in
  order: draft; the viewer is a requested reviewer without a review on the
  head; ready (approvals met, checks passing or absent, not behind, no
  conflicts, not held by GitLab for a requirement no row shows, such as open
  threads); blocked (failing checks, requested changes, behind, conflicts, or
  so held); waiting. The rules are pure functions with unit tests.
- **Merge dock.** Merge is offered only when every row is green and is
  confirmed first; otherwise merge-when-ready is offered when the repository
  allows auto-merge; conflicts, requested changes, failing checks, and
  drafts disable it with the reason shown. A merge request GitLab still
  holds is never offered as ready to merge now.
- **No agent hand-off.** The app never sends pull request, review, or check
  text to an agent session; it offers Open session, which selects the
  session in the Dev view.
- **Local state.** Browser storage, scoped to the runtime scope, holds the
  selected project, the details panel per tab, the merge method, the diff
  layout, the delete-branch choice, viewed files per head, pending review
  comments until Submit review, and a comment or reply being typed until it is
  sent. Every read decodes strictly and falls back to defaults.
- **Sync.** Every 60 seconds and on window focus; a mutation re-reads the
  pull request and folds it back into the inbox. The sync reads lists only: an
  open pull request is re-read when its list row tells something newer
  or leaves the list.

## Process, port, metrics, and usage

A destructive process action requires an Adea launch record plus PID start
identity, executable identity, parent/process-group/session relationship,
runtime node, worktree/session owner, and generation. Recheck immediately before
every signal, or use a stable OS process handle. PID, PGID, name, argv, cwd,
parent, or port alone is insufficient. A replacement between scan and signal
must survive.

Ports derive first from launch/session metadata and are confirmed by scoped OS
inspection. A listener Adea did not launch is never stopped through the
Adea-owned path above. With the default `machine` resource coverage it becomes a
`ForeignProcessRecord`, and only the user-confirmed foreign stop in
"Machine-wide inventory and foreign stop" may signal it. With the `adea` coverage
it is displayed as external without a stop button. No LAN-wide scan,
`pkill`, `killall`, `lsof`-wide termination, or termination selected by port,
name, or argv.

Metric defaults:

- visible active session: 2-second sample;
- visible idle: 10 seconds;
- hidden/background: 60 seconds; pause during sleep;
- system-call concurrency: 4/runtime node;
- command timeout: 5 seconds; output cap: 1 MiB;
- retained history: 720 points/metric/session and 24 hours, downsampled;
- CPU uses monotonic deltas; memory distinguishes process and descendants;
- unknown/unsupported/permission-denied/stale are explicit, never numeric zero.

Usage adapters label source as `official_api | harness_protocol |
local_transcript_estimate`, account-safe label, period, unit/currency,
used/remaining, confidence, captured/expires times, and typed failure. Estimates
are never billing truth. Cache/backoff honors provider limits; manual refresh
has a 60-second floor unless an official contract permits less.

Usage endpoints are fixed reviewed URLs or explicit trusted-host allowlists.
Non-loopback requires HTTPS. Revalidate DNS/IP, deny metadata/private networks,
and refuse or revalidate every redirect. Credentials are host scoped and never
forwarded to an untrusted URL. Provider undocumented endpoints require terms and
current-behavior review.

External telemetry is off by default. If enabled, scrub paths, commands,
project/worktree names, environment, exception messages/frames, SDK contexts,
attachments, terminal/prompts, and credentials before egress.

### Host provider policy (M12 #424)

The shell serves `dev.resources.*` from proven sources only, and every
listing without a source is truthful-empty rather than fabricated:

- The process inventory joins the supervision engine's durable launch/exit
  journal against its live snapshot. A launch is listed `running` (and only a
  `running` row offers a stop) when journal identity, live PID, PID start
  identity, executable identity, and launch generation all match; a reused
  PID or replaced executable renders as `unknown`, and a journaled exit
  renders as `exited` for a bounded retention window. Exited-but-unrecorded
  and never-journaled processes are not listed at all.
- Ports come from the #422 inventory (launch/session metadata confirmed by a
  loopback-only scan); unknown listeners are `unknown` with no Adea-owned
  stop path (the foreign stop below is a separate, user-confirmed path).
- Metrics are pull-based: a bounded sample is recorded when the snapshot or
  metrics surface is read, never on a timer. CPU is a monotonic delta
  between consecutive samples of one owner; the first sample carries no
  `cpuPercent`, and unobservable values stay absent (never numeric zero).
  History is bounded to 720 points per owner and 24 hours. Each pull makes at
  most one `ps` observation of 64 distinct PIDs. The sampler rotates that
  bounded window through the current inventory, so a stable large inventory
  is covered across successive pulls without a command burst or permanent
  first-page bias. An unsampled process has no fabricated metric. Reads
  maintain the full listing between pulls — points append in listing order
  under the monotonic sampler clock and reads fold only the delta since the
  last read — so host read cost tracks the bounded sample delta instead of
  re-deriving every retained point (#596).
  `dev.resources.snapshot` keeps returning the full retained listing (and the
  pre-delta reply shape) for `{}`. An optional `metricsSince` requests only
  points at or after that timestamp (inclusive, preserving host order), with
  optional `metricsEpoch` identifying the caller's retained history. A delta
  reply carries the current `metricsEpoch`; a restart, an out-of-order clock
  append, or a mismatched epoch replies with the full listing plus the current
  epoch. The resources sheet reads full once, then requests deltas and
  merges/prunes to the same 720-point/24-hour bounds, replacing its metrics on
  an epoch change or a full reply (including a host that ignores the delta
  fields), and falls back to full `{}` reads for the pane's lifetime if a delta
  request is rejected as an unknown body key. Sampling still precedes every
  read.
- Usage adapters are sequenced by a cache service with exponential backoff
  plus jitter, per-provider in-flight dedup, and the 60-second manual-refresh
  floor. A failed poll stores an explicit typed-failure row (quantity
  `unknown`, never 0) and never blocks the listing or any other lane.
  Official-API adapters require a fixed reviewed endpoint (HTTPS off
  loopback), host allowlisting, DNS revalidation that denies private and
  metadata ranges, `redirect: 'error'`, a bounded 5-second fetch, and a
  vault credential — without a credential they report `auth_required` and
  never touch the network.
- Stopping a process is a plan/commit pair bound to the envelope resource
  `{kind: 'process', id: processRecordId, generation}`. The plan mints the
  supervision engine's stop confirmation; the commit re-checks the binding,
  the live generation, the plan digest, and the still-proven inventory entry
  before calling the engine's public stop API — which re-proves the launch
  identity immediately before any signal (TM-004). The first attempt is
  graceful; a retry after an unconfirmed stop window escalates explicitly.
  Failures map typed (`ownership_unproven`, `stale_generation`,
  `already_completed`, `plan_stale`, `timeout`) and never signal PIDs
  directly.
- Cleanup policies are durable drafts that become approved only through a
  single-use owner approval; approval fails closed (`auth_required`) without
  the owner approval authority. Evaluation observes facts only and returns
  `executesNothing: true` always; unavailable facts, an expired policy, or a
  non-approved state produce blockers and `matched: false` — automatic
  background cleanup can never run on an unprovable state.
- The composition constructs and holds the supervision engine when the
  component manifest is available (`componentManifest`): the engine's durable
  launch/exit journal lives under `<data dir>/dev-runtime/supervision/`, and
  the resources surface binds to that engine — listings join the journal
  against the engine's live snapshot, and the stop commit delegates to the
  engine's public stop with its identity re-proof. Without a manifest (and
  without a scripted engine override) the listings stay truthful-empty and
  stop fails closed with `capability_unavailable`. The packaged shell entry
  supplies the manifest in production: at boot it locates the `.app` it
  itself runs from (`Contents/Resources/app` → bundle root) and loads the
  component manifest through the packaging lane's strict install-location
  resolution (`loadPackagedManifestForEntry`); a repo dev run has no bundle,
  and a found bundle whose resolution or decode fails loads nothing — the
  shell logs the reason and boots the same truthful no-supervision
  composition, never a fabricated manifest.
- Metrics sample through the bounded process-sampler seam: one fixed-argv,
  read-only `ps` observation per pull (`ps -o pid=,time=,rss= -p <pids>`;
  the composition's default sampler; tests script the transport) with a
  5-second command timeout, a 1 MiB output cap, and 64 PIDs per invocation.
  `time` is the OS cumulative CPU time (the history derives monotonic
  deltas), `rss` the resident set size. Rows `ps` did not report are absent
  from the reply — never numeric zero.
- The retained-data breakdown is a read-only byte projection over the owning
  slices' stores. It counts retained browser screenshots and promoted
  dependency-template records. Herdr Core owns terminal scrollback, so the
  projection has no Adea terminal checkpoints to count. Each source is
  independently best-effort: an unreadable source contributes nothing
  (absent, never zero) and is never rewritten or moved by the projection.
- Cleanup-policy evaluation facts come from a read-only adapter over the
  worktree service: the durable worktree record, the lease store's live
  views (active and suspect leases count as live), and fixed-argv read-only
  git observation (`status --porcelain`, upstream `rev-parse`, `rev-list`
  counts). An unknown worktree returns no facts at all; a failed git read
  or push state that cannot be proven leaves that fact absent, and facts
  the adapter cannot prove at all (PR merge state, attached owned
  resources) stay absent by design — every predicate over an absent fact
  fails closed.

### Machine-wide inventory and foreign stop

Agents leave servers, debuggers, and automation browsers running outside
Adea's launch records: harnesses run in other terminals, and a dev server
started in an Adea terminal has no launch record either. The resources sheet
therefore defaults to the whole machine. `ResourcePreferences.coverage =
'adea'` restores the Adea-only listing, and then the snapshot carries neither
`foreign` nor `machine`.

The host composes this surface only where it can observe processes: the
desktop shell uses its bounded command runner on macOS, and a test or another
host injects one (`runResourceCommand`). Without a runner, `foreign` and
`machine` are absent, foreign stop fails closed with `capability_unavailable`,
and external listeners keep the no-stop rendering above. The shell modules are
`apps/desktop/shell/src/dev-runtime/resources/{capped-command,machine-inventory,foreign-stop,worktree-storage,preferences,janitor,janitor-model}.ts`.

Inventory (one bounded pull per snapshot read):

- Every observation goes through the capped runner: fixed argv, 5-second
  timeout, 1 MiB output cap, and the child is killed when it exceeds either.
  A killed, truncated, or failed run is reported as such and never read as
  an empty answer.
- One `ps -axww -o pid=,ppid=,uid=,rss=,time=,lstart=,comm=` listing gives
  PID, parent, owner uid, resident bytes, cumulative CPU time, start identity
  (the whitespace-collapsed `lstart`), and executable identity (`comm`). An
  incomplete listing proves nothing: the pull reports no foreign rows and
  forgets the previous observation, so no stop plan can bind to it. One
  `ps -axww -o pid=,args=` listing supplies command lines for attribution and
  the redacted preview.
- `lsof -nP -iTCP -sTCP:LISTEN -F pcn` lists listeners, filtered to loopback or
  wildcard binds inside `portRange`. On Linux, `/proc/net/tcp`, `/proc/net/tcp6`,
  `/proc/<pid>/fd` and `/proc/<pid>/cwd` answer with the same loopback/wildcard
  filter for every process when `lsof` is unavailable, and otherwise for the
  processes it leaves out: `lsof` 4.95 (Ubuntu 24.04, Debian 12) skips a process
  whose kernel name holds an unpaired parenthesis, which every Next.js server's
  does (`next-server (v1`). The listener scan runs at most once
  per visible sample interval and never faster than every 2 seconds. `lsof`
  exiting 1 with no output is an empty answer; any other failure leaves
  `listeningPorts` absent for that pull. One `lsof -a -d cwd -nP -F pn -p <pids>`
  call reads the working directory of rows not seen before; it is cached per row.
- The Adea tree is the shell, its descendants, and every proven launch with
  its descendants. The Herdr Core processes above a live Adea terminal and
  everything below them belong to it too, wherever they hang: Core outlives the
  app, so after a restart its parent is PID 1. Inside it, a process below an interactive shell (`zsh`,
  `bash`, `fish`, …) was started by the user in an Adea terminal and is
  listed with `adea_terminal` attribution, because no launch record proves
  it. Everything else in the Adea tree (helpers, sidecars, the shells
  themselves) is never listed, and journal-proven `ProcessRecord`s are never
  foreign rows.
- A foreign row is emitted for every listener, every automation app (the top
  of its tree only), and the 64 largest remaining Adea-user processes, at most
  256 rows. Descendants that are not rows themselves fold into their row's
  tree: `childCount`, tree `residentBytes`, and tree CPU.
- Attribution walks the parent chain, at most 16 hops, and is a display hint
  only:
  - `automation` when the process proves it itself: a Chrome for Testing or
    Simulator executable, or `--enable-automation`,
    `--remote-debugging-port`, or `--remote-debugging-pipe` on its command
    line (only with `includeAutomationApps`). Computer-use lanes launch no
    apps of their own, so there is no separate computer-use attribution.
  - `harness` when an enabled `recognizedHarnesses` entry matches the
    executable basename or the first script argument (`node …/claude`). The
    matchers are fixed executables shipped with Adea; the preference only
    selects which are on.
  - `adea_terminal` as above, otherwise `unknown`.
- `adeaTerminal` marks every row below a shell in an Adea terminal, also one
  attributed to a harness or automation. Adea's memory already holds it, so the
  sheet counts it as Adea's, not as a dev tool elsewhere.
- `worktreeId` is the registered worktree whose root contains the working
  directory (longest root wins).
- Metrics follow the existing rules: CPU is a monotonic delta over the tree,
  absent on the first observation, and unknown values are absent, never zero.
  Each row keeps 10 minutes of tree resident bytes and reports at most 30
  evenly spaced points; history is dropped when the row disappears.
- `commandPreview` and `cwdLabel` are redacted before they leave the host:
  home becomes `~`, values after secret-looking flags (`--token`,
  `--api-key`, …) and in secret-looking assignments (`GITHUB_TOKEN=…`) are
  masked, and the preview is truncated to 160 characters. Both are
  display-only and never become event payloads or telemetry.
- `MachineResourceSummary` reads total and free memory, cumulative CPU times
  (the percentage is a delta between pulls), and the free and total bytes of
  the volume holding the home directory. Under machine coverage it also sums
  the memory of Adea's whole process tree (the shell process, its
  helpers and sidecars, proven launches, and everything below them) as
  `adeaResidentBytes`, never its launcher ancestors.
- Each process is measured by its physical footprint on macOS
  (`proc_pid_rusage`, `ri_phys_footprint`: what Activity Monitor's Memory
  column shows), by its anonymous and shared-memory pages on Linux (`RssAnon` and
  `RssShmem` in `/proc/<pid>/status`), and by its resident bytes where neither can
  be read (another user's process, another platform). RSS counts every shared page
  once per process, and every Chromium helper and every Bun process maps the
  same framework, so a sum of RSS over the tree read well above what it holds.
  `adeaMemoryMeasure` says which measure the total used. Foreign rows use the
  same measure.
- `adeaComponents` splits the total by what each process is for. A process
  belongs to the outermost process below the shell that names a component: a
  proven launch (`launches`), a recognized agent CLI from the full harness
  list regardless of `recognizedHarnesses` (`agents`), an interactive shell
  (`terminals`), `herdr-core` (`terminal_core`), the Pi host bundle
  (`pi_host`), a browser pane's Chrome (`browser`), or a Chromium
  `… Helper (…)` of the window (`window`). An agent below a terminal shell is
  an agent. The shell process itself is `app`; anything else is `helpers`.
  `adeaAppBytes` sums `app` through `helpers`; the Resources overview shows
  the total with one row per component, the app's first. The Herdr Core
  server and its holder processes run outside the tree (they outlive the
  app) and are not part of it.

Protection, evaluated by the host on every observation and again before
every signal:

- `other_user`: the process is owned by another uid.
- `system`: PID 1 or lower, `kernel_task`, `launchd`, `WindowServer`,
  `loginwindow`, an executable under `/System/`, `/usr/libexec/`,
  `/usr/sbin/`, `/sbin/`, or `/Library/Apple/`, and the Adea tree outside its
  terminals plus the chain of processes that launched the shell.
- `protected_list`: the executable basename or `.app` name matches
  `protectedExecutables` (an entry ending in `*` is a prefix). The default
  list is postgres, redis-server, mysqld, `com.docker.*`, and ollama.

A protected row is listed with its reason and has `stoppable: false`. No
operation accepts it.

Foreign stop is `dev.resources.foreignStopPlan` → `dev.resources.foreignStopCommit`,
under the separate `dev.resources.stopForeign` capability:

- The plan binds the envelope resource
  `{kind: 'foreign_process', id: foreignProcessId, generation: observationGeneration}`
  to the latest observation. It refuses an unknown row (`not_found`), another
  generation (`stale_generation`), and a protected or unstoppable row
  (`ownership_unproven`). It records PID, start identity, executable
  identity, uid, and the descendant set, and its steps name every PID to be
  signalled, children first. `force` is a plan option, so changing it means a
  new plan. The plan expires after 60 seconds and is single use.
- The renderer shows the plan in the shared `AlertDialog`: the redacted
  command, folder, PID, start time, child count, attribution, that Adea did
  not start it, that unsaved work may be lost, and the PIDs the plan names.
  Confirmation is per process. There is no bulk confirm and no "remember
  this choice".
- The commit re-reads each PID (`ps -o uid=,lstart=,comm= -p <pid>`)
  immediately before signalling it. If the root's start identity,
  executable identity, or uid changed, or it became protected, nothing is
  signalled and the commit fails `ownership_unproven`. A child that changed
  or exited is skipped. A root that already exited reports `already_gone`.
  The first signal is SIGTERM, children first. The commit then waits up to 10
  seconds for the root to exit; without `force` an unexited root reports
  `still_running`. With `force`, each survivor is re-proven and sent SIGKILL,
  and the outcome is `forced` or `still_running`.
- Foreign stop never participates in automatic cleanup, cleanup-policy
  evaluation, or `Complete and clean…`. A worktree whose preflight is blocked
  by a foreign process stays blocked until the user stops that process
  through this path and the preflight is re-run.

Restart (`dev.resources.restartPlan` → `dev.resources.restartCommit`, under
`dev.resources.stop`) applies only to proven, running Adea launches of a
supervised component. The plan binds `{kind: 'process', id, generation}` like
the stop plan. The commit fences the generation and identity itself (the
engine's restart takes a component id) and then calls the supervision
engine's `restart`, which re-proves identity, stops, and relaunches the
component from its manifest command as a new generation. The reply is the
relaunched `ProcessRecord`. Without an engine restart the plan fails closed
with `capability_unavailable`. Foreign processes have no restart.

Worktree storage (`dev.resources.worktreeStorage`) returns one
`WorktreeStorageRecord` per registered, non-quarantined worktree:

- Measurement is lazy: a request schedules it and the reply carries the
  current state (`measuring` until the first walk finishes). The sheet asks
  only while its Storage tab or clean-up review is open.
- One walker runs per runtime node with at most 4 concurrent directory reads.
  It never follows symlinks, never crosses a mount point, and spends at most
  2 minutes per worktree. A walk that runs out of budget reports `stale`,
  keeps its previous bytes, and resumes from where it stopped on the next
  request.
- A finished result is served from cache and re-measured on request once it
  is at least 15 minutes old.
- Bytes inside `node_modules`, `target`, `.venv`, `venv`, `dist`, `build`,
  `.next`, `.turbo`, `.output`, `.svelte-kit`, `__pycache__`, `.gradle`,
  `Pods`, and `DerivedData` count as `buildBytes`; allocated blocks are
  counted where the filesystem reports them.
- An unreadable root is `unreadable` with bytes absent, never zero; an
  unreadable subdirectory contributes nothing.

Resource preferences (`dev.resources.preferences` under
`dev.resources.read`, `dev.resources.preferencesUpdate` under
`dev.resources.configure`) persist `ResourcePreferences` per device in the
shell's private data directory (`dev-runtime/resources/preferences.json`):

- The update carries `expectedVersion`; a different stored version fails
  `stale_version`. Every accepted update increments `version`.
- Every numeric field is clamped:
  - memory alert: 256 MiB–64 GiB; growth: 16 MiB–64 GiB;
  - growth window: 1–60 minutes; snooze: 0–7 days;
  - idle time: 15 minutes–7 days;
  - quarantine retention: 1–30 days;
  - retained-data retention: 1–90 days;
  - visible sampling: 2–60 seconds; background sampling: 30–600 seconds.
- Lists are bounded to 32 printable entries without `/`. A harness name
  without a shipped matcher is dropped.
- A stored document that cannot be read is replaced field by field with
  defaults, never rejected wholesale. Without a store, reads answer with the
  defaults and updates fail closed with `capability_unavailable`.
- These are the only resource settings. App Settings has no resource section.
- What reads each setting today: the host reads `coverage`,
  `includeAutomationApps`, `recognizedHarnesses`, `portRange`,
  `protectedExecutables`, and `sampling.visibleSeconds` (listener scan
  interval). The sheet reads `alerts.residentBytesAbove`,
  `alerts.growthBytes`, `alerts.growthWindowSeconds`, `cleanup.mode`,
  `cleanup.serverIdleSeconds`, and `sampling.visibleSeconds` (poll interval).
  The remaining fields are stored and validated but not yet acted on, and the
  sheet does not offer them. `cleanup.mode = 'automatic'` is shown as
  unavailable: no background runner for approved cleanup policies exists.

Clean-up review composes existing authorities and adds none:

- Candidates:
  - a running Adea launch whose worktree is no longer registered, or whose
    CPU stayed under 1% for the whole `serverIdleSeconds` window;
  - an archived, managed, Adea-provenance worktree;
  - a stoppable foreign row that holds a port or is over the memory alert.
- Pre-selected: those Adea launches unless they are leaking, and those
  archived worktrees once their plan has no blockers. Leaking servers,
  protected rows, and foreign rows are never pre-selected. A later reading of
  the machine pre-selects only what is new to the open review, so a choice
  already made stands.
- When the review opens, each archived worktree is planned through
  `dev.worktree.cleanupPlan` with `quarantine_worktree` and
  `unregister_worktree` (branch kept); a plan with blockers is listed under
  "Can't be cleaned up" with the host's reasons.
- Confirming runs each selected item in turn and plans it again first:
  servers through the Adea-owned stop plan/commit, worktrees through
  `dev.worktree.cleanupCommit`. Foreign rows each open their own foreign stop
  confirmation.
- Retained data is shown read-only in the Storage tab; no prune operation
  exists for it, so the review does not offer one.
- `cleanup.mode = 'off'` hides the banner and disables the review.

### Machine-wide janitor

Junk exists regardless of origin: git worktrees no Adea register tracks,
wherever they live (an owner's own `~/Developer/.worktrees`, an agent tool's
`~/.codex/worktrees`, a repository nested several levels down), rebuildable
developer-tool caches (npm, Bun, pnpm, Yarn, Cargo, Gradle, Maven, `~/.cache`),
stale dependency and build folders (`node_modules`, `dist`, `build`, `target`,
`.next`, `.venv`, `Pods`, and the like) of projects untouched for a month,
Xcode DerivedData, archives and device-support leftovers, `~/Library/Caches`
and `~/Library/Logs` entries, stale entries in the shared temp root, and the
Trash itself. The janitor is an additional section of the resources sheet (the
"Junk & leftovers" tab) beside the adea-created resource tracking, which stays
as-is; the janitor never touches a registered worktree, a proven launch, or any
retained data. A checkout or project folder registered in any workspace on this
device, and every folder that holds one, is never an item of any section, and
each commit checks that again (a session may have started there since the scan).

Safety contract (non-negotiable, enforced by the provider design):

- Nothing is ever deleted automatically and nothing is deleted in place.
  Every deletion is an explicit user action — per item or a checked bulk
  selection — and every run is a single-use `dev.resources.janitorPlan` →
  `dev.resources.janitorCommit` pair under the dedicated `dev.resources.janitor`
  capability: the plan binds the sheet's scan generation and digests each
  named item's proven identity (device + inode); the commit re-proves the
  identity immediately before each disposal and reports one typed outcome per
  item (`trashed`, `emptied`, `pruned`, `skipped`, `failed`). A changed
  identity is skipped, never disposed.
- The default disposal is the platform Trash: a `trash` item is renamed into
  the user's `~/.Trash` (recoverable, destination names deduplicate without
  overwriting, and a cross-volume rename fails the item instead of deleting).
  Only entries discovered inside the Trash offer `trash_empty` (the OS already
  classified them deleted). Git worktrees dispose two ways: a provably stale
  admin entry (`git worktree list` `prunable` reason, directory proven gone at
  commit time by listing the nearest folder above it, since Git calls a folder it
  may not open gone too) offers `prune` (fixed-argv `git worktree remove -- <path>` in the
  reporting repository, which drops that one registration and never its stale
  siblings), and a healthy unregistered worktree — any worktree the
  user created outside Adea included — offers `trash` like the junk roots. A
  linked worktree is locked in Git before the rename; if protection fails,
  nothing moves. Its index, HEAD and reflog live in the main repository's
  admin directory, not in the checkout, so a Trash move never prunes that
  directory. After re-proving the moved identity, `git worktree repair` updates
  the Git pointers to the Trash path (including relative pointers). The lock
  remains across Trash moves and later prunes so staged-only contents and
  detached history remain available through their retained Git metadata. Git
  can still expire reflogs and collect otherwise unreachable commits; a lock
  does not preserve detached history indefinitely. Repair failures and failed
  renames report that a recovery lock may remain. Git has no unlock ownership
  token, so the operation never unlocks a lock that another actor may have
  replaced. Existing user locks are never released. Retention assumes other
  actors do not independently remove the lock; a timed-out lock or changed
  checkout reports that a lock may remain and needs manual verification.
  To restore, move the checkout out of Trash, run `git worktree repair <path>`
  from its main repository, verify the staged files and history, then run
  `git worktree unlock <path>`. The main repository must be retained. Emptying
  Trash does not automatically remove the recovery lock or Git metadata;
  discarding that remaining recovery state is a separate deliberate action.
- Discovery and sizing are read-only: `readdir`/`lstat` at the item roots,
  never symlink-following, and fixed-argv git. The scan universe is closed
  over first-level entries of the well-known roots (Derived Data, Caches,
  Logs, the Trash, Xcode `Archives` and `* DeviceSupport`, CoreSimulator
  caches, `~/.cache`, and the shared temp root's entries older than a day
  that are not system-owned), the fixed developer-tool cache directories
  (each offered as one item), plus the worktrees of every repository the
  search reaches; only these discovered paths can ever be disposed, and paths
  never leave the host (home-abbreviated labels only). Adea's own quarantine
  trash (`.adea-worktree-trash`) is excluded. A folder that is another disk's
  mount point is never an item. A shared temp entry is an item only when a
  bounded walk proves it left over: nothing inside changed or arrived (was
  unpacked, copied or moved in) within the last day,
  and it holds no socket or pipe, no mounted disk and no Git checkout. An entry
  the walk cannot finish is left out and reported as truncated, and the commit
  repeats the proof (`used since the scan`). Each section list is bounded;
  a full list reports `discovery.truncated` rather than dropping items
  silently.
- Sizes and modified times are computed asynchronously with bounded budgets
  (per-item deadline, bounded depth and entries, a per-command global budget);
  an unmeasured item stays unknown rather than zero, and a budget that ran out
  reports `stale`. The sheet asks for at most 64 ids per measure command.
- Responsiveness on a large home. The scan is phased: `janitorScan` takes an
  optional `phase`. `junk` answers with the fixed junk locations alone (a few
  milliseconds) and starts a new observation generation; `repositories` then
  adds the repository search, worktrees and stale folders on the SAME
  generation, so a selection or plan made from the first results stays valid;
  `all` (the default) runs both; `stop` ends a running repository search and
  keeps what it found, reporting `discovery.truncated`. A newer `junk`/`all`
  scan supersedes a running search, which then applies nothing. Every
  filesystem walk (repository discovery, size measurement, artifact checks)
  hands the event loop back after each 8 ms slice of synchronous work, so the
  host stays responsive however deep a `node_modules` is; the existing
  per-phase time and entry bounds still apply. The sheet shows the junk list
  immediately, a "still looking" note with a Stop control while the second
  phase runs, and merges the final report without clearing the selection.
- Worktree discovery runs `git worktree list --porcelain` per repository
  root. Repository roots are the configured scan roots (default: the
  register's authorized repository roots — the user's configured project
  roots; the composition's `janitorScanRoots` seam overrides) plus a bounded,
  read-only search of the home folder (`searchRoots`): at most four levels
  deep, 40,000 directory entries, 400 repositories and 3 seconds, never
  following symlinks and never entering a checkout. A directory holding a
  `.git` directory is a repository; a linked worktree's `.git` pointer file
  (`gitdir: <main>/.git/worktrees/<name>`) contributes its main repository,
  so worktrees whose primary lives outside the search still surface. The
  search skips `Library`, `Applications`, `Desktop`, `Documents`, `Downloads`,
  `Movies`, `Music`, `Pictures`, `Public` and hidden folders (except
  `.worktrees`, `.claude`, `.codex`, `.cursor` and `.conductor`): macOS gates
  several behind a consent prompt the user never asked for. A repository the
  user keeps there is still reached through the project roots they added.
  `git worktree list` runs six at a time within a 10 second budget. The scan
  reply's `discovery` reports the repositories listed and whether any bound
  stopped the search. The primary checkout, every Adea-registered root, and a
  locked worktree are never candidates, and neither is a path that is the
  home, an ancestor of it, under `~/Library`, or in the Trash. Every other
  unregistered worktree is a candidate: Git's `prunable` reason (a registry
  entry whose directory is gone) offers `prune`, and a healthy directory
  offers `trash`, listed only when `lstat` proves a real directory carrying
  a `.git` pointer file at scan time, and disposed through the same
  identity-re-proved move to Trash as the junk roots. The Trash name is
  `<repository>-<folder>`, never the branch label.
- Stale dependency and build folders: for every project the search reached
  (primary checkouts and unregistered worktrees; Adea's registered roots keep
  their own lifecycle), a fixed set of names (`node_modules`, `.next`, `.nuxt`,
  `.svelte-kit`, `.turbo`, `.parcel-cache`, `.gradle`, `.venv`, `venv`, `Pods`,
  `dist`, `build`, `target`) at the project root, or one level under `apps`,
  `packages`, `services` and `libs`, is offered only when ALL of these hold: a
  real directory (never a symlink); its own change time and the project's
  activity (the newer of its Git `index`/`HEAD` and its folder; a worktree
  reads its admin directory through the `.git` pointer) are at least 30 days
  old; and `git check-ignore` proves Git ignores it (so tracked source named
  `build` is never offered, and an unreadable project offers nothing). The
  item's `modifiedAt` is the last use (the newer of the folder and its
  project), shown as "last used". The commit also skips a folder whose change
  time moved after the scan (`used since the scan`), in addition to the
  identity re-proof. The disposal is the usual Trash move; a reinstall or
  rebuild restores it.
- Extra search folders: `ResourcePreferencesInput.janitorSearchFolders` (at
  most 16, stored home-abbreviated, normalized by the host: absolute or `~/`
  only, no `.`/`..`, never `/`, an ancestor of the home, or a single top-level
  folder, deduplicated) names more folders for the repository search, besides
  the home and Adea's projects. The home-folder skip list (Library, Desktop,
  Documents, Downloads, ...) applies only when searching the home itself, so a
  folder the owner adds under Documents is searched on purpose. The tab edits
  the list through `dev.resources.preferencesUpdate` (typed path, or the
  desktop's native folder picker) and rescans.
- A healthy worktree's safe preview rides the measure: `git status
  --porcelain` (`changes`: `clean`, `uncommitted`, or `unknown` when git
  failed or timed out — never `clean` by default) and `git rev-list --count
  HEAD --not --remotes` (`unpushedCommits`), both fixed-argv, read-only and
  bounded to four seconds. The sheet shows them on the row and the plan
  confirmation names every worktree that holds unsaved work or commits no
  remote has; the Trash move keeps the checkout intact and the branch stays
  in its repository, so the preview informs rather than blocks. One plan names
  at most 100 items.
- The whole authority composes on macOS only; elsewhere every janitor command
  fails closed with `capability_unavailable`.

The scan/measure pair rides `dev.resources.read`; the plan/commit pair rides
`dev.resources.janitor`. The commit binds the envelope resource
`{kind: 'janitor_plan', id: planId, generation: scanGeneration}`; a rescan
between plan and commit fails the commit `stale_generation`, and the reply's
strict decoders (`JanitorScanReport`, `JanitorMeasurePage`, `JanitorPlan`,
`JanitorCommitResult`) fail closed like every other operation's.

### Harness inventory

`dev.harness.inventory` (`dev.harness.read`) returns the machine's discovered
harness installations as a `RuntimeConnectionInventorySnapshot`: one entry per
family with its display name, version, `auth` and `health` states, declared
`capabilities` and `sessionOperations`, `limitations`, and the eligibility
verdict with typed blockers, plus a parallel `freshness` list. It is a pure
projection of the last stored observation and never probes the machine, so an
empty list means "not scanned yet" or "nothing found", not "not installed".

`dev.harness.inventoryRefresh` (`dev.harness.manage`) is the explicit rescan.
It runs the shell's discovery sources (the local-executable source: path
resolution plus a bounded fixed-argv version probe per found executable, no
shell text), stores the observation, publishes `dev.harness.updated` with
`kind: 'inventory.refreshed'`, and returns the fresh snapshot. Overlapping
rescans share one pass. A host composed without discovery sources returns the
stored observation unchanged. Making a discovered installation the default
goes through the existing `dev.harness.preferenceUpdate`; the default is per
runtime node (optionally per project), not per workspace.

### Default harness: device and workspace

A new session with no explicit harness starts with the first of: the project
default, the workspace default, the device default, the Pi root
default. The project and workspace defaults are `HarnessPreference` records
(`default: true`, scoped to the active account, workspace and runtime node);
setting one through `dev.harness.preferenceUpdate` is the per-workspace
override, and clearing it (`default: false`) returns the workspace to the
device default. A stored preference outlives its installation: when the
installation is uninstalled or lost in a rescan the record stays listed and
`preferenceUpdate` still accepts a patch that does not set `default: true`
(clear or disable); making a missing installation the default is `not_found`.

`dev.harness.deviceDefault` (`dev.harness.read`) and
`dev.harness.deviceDefaultUpdate` (`dev.harness.manage`) hold the device
default: one known harness family (`harnessFamilySpecs`: `claude-code`, `codex`,
`opencode`, `pi`, `gemini` and the others there) shared by every workspace on this device, so a new workspace needs no reconfiguring. It
names a family, not an installation, because installation ids are bound to one
workspace scope. The update is fenced by `expectedVersion` (0 when never set,
`stale_version` with the current version otherwise); omitting `family` clears
it; an unknown family is `invalid_state`. While a device default is set the
Pi root default is not synthesized into `dev.harness.preferences`.

`dev.harness.launchDefaults` (`dev.harness.read`) and
`dev.harness.launchDefaultsUpdate` (`dev.harness.manage`) hold the device's
launch defaults (Settings › Harnesses › Launch defaults): `skipPermissions`
(off unless set) adds each family's own switch that skips its permission
prompts (`--dangerously-skip-permissions`, `--yolo`, `GOOSE_MODE=auto` and so
on; a family with none is left as it is), `fullscreen` (on unless cleared)
adds its fullscreen TUI switch, and `extraFlags` keeps the person's own flags
per family, one family per update (`family` with `extraFlags`; empty text
clears it). Extra flags are split like shell words and passed as argv; text
with an unclosed quote, a control byte or a shell operator is `invalid_state`.
Every terminal launch adds them, and the structured lanes honour
`skipPermissions` (Claude Code in `bypassPermissions` mode; an ACP harness's
request is answered with its one-time allow). The reply lists, per family,
the argv words and variables a launch adds now (`families`), so the ADEA
terminal view can add the same words to an agent command the person types.
The update is fenced by `expectedVersion` like the device default.

`dev.session.launchDefault` resolves the device default family to a
launch-eligible installation in the active workspace (scanning once when the
workspace was never scanned). An installation the user disabled never
qualifies, and the workspace's own account for the family is resolved first: a
delivered account satisfies a missing native login when the launch attaches a
terminal, the same rule the launch itself applies. The session is read again
after any scan, so one archived or transferred meanwhile launches nothing
(`stale_generation` or `invalid_state`), and a default that changed meanwhile
refuses `invalid_state` (retryable). A family that is not installed or not
eligible refuses `capability_unavailable` with remediation
`dev.harness.inventoryRefresh`; it never launches a different harness.

### Runtime activity

The Agents pane mounts the harness status surface above the Activity section:
the session's derived run state (idle stays idle, `unknown` stays unknown, a
fallback-only transport offers jump-to-terminal instead of implying structured
events), the effective default harness, and the preference rows with their
installation display states, all projected through the pure status model from
`dev.harness.runs` / `dev.harness.preferences`.
The History pane mounts the bounded run-history rows (newest-first,
redacted by construction, resume/jump affordances through caller-owned
callbacks only). Both ride their own lazy chunks inside the Dev boundary and
render their capability state truthfully when the runtime is unavailable.

The Agents pane also carries an Activity section built from `dev.harness.runs`
(event provenance: the harness substrate's run records). Rows show the
agent/profile, model, state, and elapsed time; `awaiting_input` and
`awaiting_approval` states are attention-ranked first, so the pane answers
"what needs me?" without terminal scrolling. Stop controls ride the
session-scoped, generation-fenced `dev.session.cancelHarness` command and
are disabled while the session generation is unknown. The workspace top bar
carries the runtime-resources action on every view. Its detail sheet is docked
by the shared inset Sheet to the workspace's end edge below the bar on every
host, widened to 37.5rem through its `dev-resources-sheet` hook. All resource
management and all resource settings live in this one sheet
(`packages/dev-view/src/resources/`):

- **Pinned title band:** the published `SheetHeader` part — the #1082
  two-toned muted band — holds the title, the coverage (`This machine` or
  `Adea only`), and the refresh and settings `ActionButton`s. The close
  button stays the sheet's own corner action.
- **Pinned action band:** the published `SheetFooter` part holds the clean-up
  section (the clean-up button and its ask-first note) on the main view, so
  the decision stays reachable while the body scrolls. The drill-in reviews
  carry their own action rows; the band yields to them.
- **Scrolling body:** the published `SheetBody` part scrolls the overview,
  attention banner, tabs, and drill-in views between the bands.
- **Overview:** the memory used by Adea (its whole process tree when the
  machine-wide listing ran, otherwise proven launches plus processes in Adea
  terminals; under 1 GB in MB, under 10 MB with one decimal) over a machine memory bar split into Adea, other listed
  processes, other apps, and free; then CPU, ports (`N Adea · M other`), and
  storage tiles.
- **Attention banner:** the pre-selected clean-up count and the disk it
  would free (or how many things need a look), with one line naming every
  kind of issue present — servers leaking memory, servers over the memory
  limit, servers whose worktree was deleted, idle servers, and archived
  worktrees — and a Review action. A process Adea did not start that only
  holds a port is normal (an agent CLI, a browser): it stays listed in the
  clean-up review but never raises the banner.
- **Servers & apps tab:** rows grouped by worktree (proven launches and
  foreign rows whose working directory is in a registered worktree), then
  deleted worktrees for launches whose worktree is gone, then "Adea", then
  "Elsewhere on this machine", then "Protected". A deleted worktree's group
  keeps the branch title the sheet last listed for it (remembered for the
  page's lifetime) and says the worktree was deleted; without one it reads
  "Worktree deleted". Each row shows its port (the column fits a full
  loopback address and truncates anything longer), what it is, who started
  it, a memory sparkline, and tree memory, plus row actions: restart (proven
  launches), stop (stoppable rows), and details. A proven launch's second
  line names its executable, PID, uptime (from its start identity; the state
  instead when it is not running), and its runtime session (`this session`
  for the session the sheet is scoped to). A row is leaking when its memory
  grew by at least `alerts.growthBytes` within `alerts.growthWindowSeconds`,
  and the leak line names that window (`Leaking · +600 MB in 10 min`); a row
  is over its limit when it holds at least `alerts.residentBytesAbove`; both
  use the warning tone. Protected rows show why and have no stop.
- **Storage tab:** a disk bar (worktree source, builds and dependencies,
  retained data), the worktree list with state badges and sizes, and the
  read-only retained-data breakdown. The tab trigger carries a badge: the
  measured total once storage has been measured, the worktree count before.
- **Junk & leftovers tab:** the machine-wide janitor's sections (Git
  worktrees first, then Derived Data, Xcode archives & device support,
  Developer tool caches, Caches, Application logs, Old temporary files,
  Trash) with per-item size and modified time as the bounded measure lands,
  a Stale dependencies & build output section (second, "last used" age),
  a Folders to search block (chips, typed path, Choose folder… on desktop),
  per-item selection plus a per-section Select all / Clear (capped at 100
  items), worktree rows titled `repository · branch` with Uncommitted
  changes / N unpushed commits / Clean badges, a plan confirmation that names
  every path, its disposal, the total size and a warning for every worktree
  holding unsaved work, a note of how many repositories the search looked
  through (and whether it stopped early), and the same section show-more
  window as the server lists.
- **Agents & usage tab:** the provider usage cards.
- **Drill-in views:** server details (memory and CPU history charts with a
  time axis, the memory chart with a dashed line at `alerts.residentBytesAbove`
  when the limit is within twice the highest sample; facts including the
  command, session, and the start time as relative age plus locale date; and
  ownership), the clean-up review, resource settings, and the stop, restart,
  and foreign-stop confirmation in the shared `AlertDialog`. The confirmation
  has an Owner row (the launch owner and session, or who started a foreign
  process) and formats the start time the same way. A proven launch with a
  preview URL offers **Open preview** (the host's external-link hand-off on
  desktop, a new tab on the web), and one with a runtime session offers **Go
  to session** when the host supplies the hand-off: the sheet closes and the
  workspace navigates to Dev with the `devProject` (from the launch's
  registered worktree) and `devSession` deep-link params, which Dev View
  resolves like any deep link.
- **Section lists:** a servers section with more than 8 rows collapses to its
  first 8 behind a `Show n more` control, with `Show less` restoring the full
  section; the expanded choice persists for the session. A section at or
  under the limit never collapses and never shows a control.
- While the sheet is open and the page is visible, it re-reads the snapshot
  every `sampling.visibleSeconds`.

Lanes without a Dev runtime channel render the typed unavailable state; absent
capability renders as typed states.
The resource refresh icon uses the shared explanatory `ActionButton`; an
unavailable runtime keeps the action inert while its tooltip explains how to
enable it. Stop and cancel actions use shared destructive and outline button
variants rather than private control colors, padding, or shape overrides.

### Design tools: design MCP servers for agents

`dev.design.state` and `dev.design.save` serve the Design tools section of Settings › Machines ›
Connections. Its state is saved whole at `<data>/design/state.json`:

- **Connections.** A design tool's MCP server: a harness-safe name, a Streamable HTTP endpoint
  (https, or http on loopback only, such as Figma's desktop server) and `agents`. Figma
  (`https://mcp.figma.com/mcp`) and Canva (`https://mcp.canva.com/mcp`) are offered by default;
  any other server can be added by URL.
- **Canvases.** Legacy. The built-in Design app that listed Claude Design, Figma and Canva canvas
  links is gone; the installed Design app (`adea.design`, an App Library module with its own
  project sidecar and editor) replaces it. Saved canvases still decode and save unchanged so an
  older state file keeps its connections, but nothing shows or opens them.

Every connection with `agents: true` is handed to each harness launch next to Adea's own MCP
servers (none): ACP harnesses get them in `session/new` as `{ type: 'http', name, url, headers: [] }`
when their `agentCapabilities.mcpCapabilities.http` is true and none otherwise, and Claude Code gets
them as one inline `--mcp-config` under `--strict-mcp-config`. The harness connects to each server
and runs its sign-in itself; Adea stores no MCP credential. A state file that does not decode reads
as empty, so a damaged file hands no launch a server.

A launch's MCP servers may also be local stdio servers (`{ name, command, args, env }`, such as an
Adea Design session for the project). Every ACP harness gets those in `session/new` as
`{ name, command, args, env: [{ name, value }] }`, since stdio is the protocol's baseline, and
Claude Code gets them in the same `--mcp-config` as `{ type: 'stdio', command, args, env }`.
Terminal launches get them too, as per-launch flags only: Claude Code `--mcp-config <file>`, a 0600
file per session under the data folder (`dev-runtime/harness/launch/<session>/`, removed when the
session is archived; `harness/launch-files.ts`), and Codex one `-c mcp_servers={...}` inline table,
merged with the isolation's disabled entries into a single override. A harness line typed at the
shell's prompt stays under 768 bytes (a terminal's canonical line is 1024 on macOS; a longer one was
cut mid-string): a longer line is written to a 0600 script under the runtime folder that removes
itself and is sourced (`. <script>`), so the wrapper still reports the harness's start and exit.
The launch's environment goes ahead of the command as shell assignments, never through `env`, so it is
not a process argument other accounts on the machine can list.
Pi has no MCP, and OpenCode, Gemini CLI, Antigravity and the rest take MCP servers only from
settings files Adea does not change, so their terminal launches get none (`harness/mcp-servers.ts`).

An installed app can contribute a view in the primary local agent pane. The shell
gives the view the selected project and runtime session, and adds
`ADEA_APP_AGENT_PANE_SESSION_ID` to the installed apps' stdio MCP servers for
that same primary session. External HTTP servers and alongside terminal runs
receive no pane identity. The app can correlate its own local activity with the
pane without putting a preview in the conversation transcript. Agent Tasks can
show the same contribution when a scope-checked local session read confirms the
exact runtime session and its project binding.

### Usage app: estimates across every agent (ccusage)

`dev.usage.status`, `dev.usage.setEnabled` and `dev.usage.report` serve the Usage app, which shows
tokens and estimated cost from every coding agent on the machine (Claude Code, Codex, Pi, OpenCode
and the other harnesses ccusage reads). Every figure is a `local_transcript_estimate`: it is read
from the agents' own transcripts, never billing truth, and the report says so (`basis`).

- **Opt-in.** Nothing reads a transcript until the user turns Usage on. `setEnabled { enabled: true }`
  first installs the pinned ccusage; a failed install (offline, checksum mismatch) leaves Usage off
  and returns a typed error the app shows with Retry. The choice persists at
  `<data>/usage/ccusage.json`. Turning Usage off clears every cached result and deletes the install.
- **Pinned install, not bundled.** The app ships `apps/desktop/shell/resources/ccusage/package.json`
  (the exact ccusage version) and `bun.lock` (the sha512 integrity of `ccusage` and all six
  `@ccusage/ccusage-<os>-<cpu>` platform packages). Enabling copies both into
  `<data>/tools/ccusage/` and runs the shell's own Bun: `install --frozen-lockfile --production
  --ignore-scripts`, with a private package cache, a local bunfig (hoisted linker) and a private
  `HOME`/`XDG_CONFIG_HOME`, so neither a shared cache nor the user's global Bun config can change
  what is installed. A tampered lockfile or package fails closed. The native binary's sha256 is
  recorded at install and checked before every run; a changed binary is refused
  (`digest_mismatch`). When an app update ships a different lockfile, the next run reinstalls.
- **Runs.** Argv only, never a shell: one `daily --json --by-agent --sections
  daily,weekly,monthly,session --timezone <zone> [--offline]` run loads every unified section at
  once; `blocks --json` serves Claude's 5-hour windows. `--offline` is passed unless the user opted
  into online price refresh. A run is bounded (180 s, 32 MiB of stdout). A range costs ccusage
  about as much as all history (about a minute on a busy machine), so there is one scan per zone
  and price mode, never per range (#252): the host slices it. Days, blocks and sessions (by last
  activity) are filtered to `[since, until]` in the report's zone; weeks (starting Monday) and
  months are rebuilt from the kept days, per agent and per model, so a range starting mid-week
  counts only its own days. Results are cached for 5 minutes from when the scan finished (the
  report's `generatedAt`), expired entries are evicted, a running scan is joined (Refresh too),
  and a finished one is rescanned on Refresh. Turning Usage off aborts any scan still running:
  the child is killed and its partial output dropped. `dev.resources.usage` waits at most 2 s for
  stale sources and then serves the cache; the open Agents & usage tab asks again while a figure
  has expired. A figure reads Stale only when it had expired as it was read.
- **Parsing.** Strict against the pinned version's unified shape; a drifted field or the legacy
  `{type,data}` shape is `invalid_state`, never a partial report. Rows are capped at 400 (oldest
  dropped, counted in `omittedRows`). Token counts and micro-dollar costs travel as decimal strings.
- **Agents & usage.** While Usage is on, the `dev.resources.usage` listing also carries one
  `ccusage:<agent>` row per agent for the last 30 days (`estimated`, tokens, `costMicros`); while it
  is off the adapter reports nothing and reads nothing. A failed run is a typed failure row, never 0.

## Appearance and App Library

The settings dialog can mount without application providers. Its Appearance
fallback uses the persisted theme control when the host supplies a theme
provider; otherwise it reports that appearance settings are unavailable in
this view. Missing preference ownership must not throw, reset the document's
theme, or prevent navigation to other settings sections.

Settings is the one place for app and workspace configuration, deep-linked as
`#settings/<section>`. Its groups are Account (Account & app, then Appearance,
Terminal and Code, which open the Appearance panel on their tab), Machines (Your
machines, Execution, Harnesses, Providers, Octy, Connections, Permissions &
capabilities), Workspaces (Your workspaces, then the selected workspace's
General, Machines, Overrides and Memory), Automations (Agents,
Source control, Input & notifications, Voice, Prompt templates, Keyboard shortcuts) and Data & access
(Privacy & data, Sync, Archived sessions). `settingsSections` in
`packages/workspace-ui/src/settings-section.ts` owns the order; an app adds its
own pages after them. Your
workspaces lists the member's workspaces in their own order with Open and
Customize actions and a New workspace entry; the workspace sections show a
"Settings for <name>" banner with a Change workspace action, so the active
target is always visible. General saves the workspace's name, icon (the default
Home or box mark, another icon from the picker, an uploaded image, or one
emoji), accent and Virtual world as they change against the workspace version.
The sections keep their scope: nothing about whether a setting applies to the
account, a workspace, a project or a device changes. The retired
`#settings/workspace-providers` and `#settings/workspace-connections` links open
`machine-providers` and `machine-connections`, and are rewritten to that hash
(`retiredSettingsSections`).

The workspace selector lives in the top bar beside the sidebar toggle
(`WorkspaceSwitcher` from `@adea-ai/ui`), with Workspace settings… and New
workspace beside the list; the global rail carries only the product mark,
search, views and account menu. The Dev sidebar is scoped to the selected
workspace alone: its Agents, Projects and Conversations sections never list
other workspaces, and switching workspaces changes only what the window shows
(no durable agent restarts, record moves or discarded work). Projects are
top-level accordion groups (no workspace level and no subfolders); each expands
independently, the row toggles its group, and the row actions (Add session,
Project settings) act on their own. Project settings holds the project's name,
icon and optional icon colour (no override uses the effective workspace or app
accent), plus the device-local directory (with Browse where the execution
context allows) and the default harness and model. Harness and model default to
Inherit through the existing configuration hierarchy and apply to new sessions
only; existing and running sessions are never reconfigured. Conversations lists
the workspace's personal and group chats with its durable agents; its "+"
starts a conversation with the workspace's existing lead agent, and other
permitted agents or members are added through the existing group audience flow
so no replacement lead agent or implicit access is created.

Each signed-in user and guest receives exactly one persistent personal workspace,
initially **Home** with a home icon and the established app defaults. A member of somebody else's personal workspace that is still called Home sees “<owner>'s Home”, so no list holds two called Home. Its persisted
`is_personal` identity is independent of name, logo, accent and Virtual world;
settings remain editable, and General’s **Move up / Move down** controls persist the member’s own workspace order. The API checks the complete current membership list, and ordering a shared workspace never changes another member’s list. It is the default
workspace when no explicit workspace is selected, even after reordering. No
account connection, project, agent or integration is created by this bootstrap.
Additional workspaces use the **New workspace** dialog (a name only), a box
icon, empty workspace data and no account bindings; they append to the user's
list and can be reordered. On a signed-out desktop, whose one Home lives on that
computer, the dialog offers Sign in instead of the form. An unbound harness still uses the established **Use
device default** behavior; an empty binding document is not an explicit account
connection, and this change does not expand authorization.

Migration uses only stable legacy `default-home`/`default` metadata, preserving
IDs, names, logos, accents, worlds, memberships, order and content. A proven
archived root is restored; legacy Work is never removed or reseeded. Historical
claims that lost seed metadata retain all their workspaces and gain a new personal
Home at next bootstrap. First sign-in preserves the guest root. A guest claim
into an account with its own root retains the account's personal identity and
keeps the incoming guest workspace as an additional workspace, without dropping
content: the guest's private conversations, group and project membership,
mentions and read marks move to the account. Owner locking, a partial unique index and an active-root check enforce
a single persistent personal identity. Personal-root deletion/archive is refused
in database helpers and API routes, including retries; the UI hides destruction
even if a stale capability says it is allowed, and fresh native deletion proof is
unavailable for the root.

General shows a disabled owner-only **Delete workspace** action for additional
workspaces with an explicit availability notice. Active permanent deletion is
currently unavailable: the server lacks a native cleanup-completion verifier.
Both prepare and final requests return `workspace_deletion_cleanup_required`,
preserving the cloud root and data. Owner/name/version checks and personal-root
protection remain authoritative. A caller boolean/header, desktop origin,
owner credential, local receipt or prepare timestamp is never completion proof.
No new pending intent is created. Historical deleted receipts are retryable only
when the cloud root is absent; a receipt alongside an active root cannot produce
`deleted` proof. Native historical recovery retains an empty creation fallback; the web keeps the
established inline New workspace navigation. Home prevents a normal last-workspace
flow. Chosen emoji marks remain intact.

Native preflight uses signed-window commands and `workspace-deletions/cleanup.json`
to fence admission and refuse live work, PTYs, browser/device lanes, unresolved
managed worktrees and ambiguous ownership. Fresh active proof permits cancelling
a prepared fence. A pending cloud intent authorizes no session archival, local
purge or identity removal, including direct native calls, restart and repeated
retry. Existing interrupted intents remain visible/frozen with **Retry cleanup**
and truthful refusal. Historical already-deleted roots may resume scoped recovery
cleanup from fresh owner proof. Completed receipts permanently fence stale writes.

Recovery cleanup archives/detaches Adea's idle session projection and preserves
harness-owned histories. It verifies indexed ciphertext, authenticated memory and
injection overrides, scoped bindings/audits, root/grant/repository/worktree/policy
records and proven completed journals, fingerprints, template caches and browser
profiles. Managed clones use ownership-proven unbind/quarantine; failure retains
recovery state. Shared profiles/vault keys, ordinary repositories/checkouts and
unread legacy/corrupt ownership are retained. These foundations do not make active
workspace deletion supported without a server-owned completion contract.

Used/unverified Control Plane scope, any registered runtime node including
revoked/offline nodes, queued/running/review tasks and browser inability to verify
local resources are additional refusal reasons. Legacy scopes are conservatively
marked used by migration. Mutating signed credential issuance records external
ownership before minting and serializes against pending intent; reads/shared host
authentication do not mark workspace resources. Workspace-wide Control Plane
physical-purge receipts and all-device cleanup/acknowledgement contracts are also
missing. No broad Control Plane infrastructure is introduced and no catalog,
execution/history/evidence, cloud credential or marketplace installation purge is
claimed. Running work is never silently terminated. Native/browser fixtures and
raw database cascade fixtures do not establish packaged or deployed acceptance.

Additional workspaces have no seeded account binding. Clearing a binding still
means **Use device default** under ADR 0012, so existing device CLI sign-in may be
used. There is no explicit “no account” policy mode in the current native resolver,
nor verified personal/additional metadata in its membership-ID contract. Home's
ready-to-use defaults and that existing fallback are preserved. Isolated account
behavior requires a separate persisted policy and launch-path implementation.

Client preference schema:

```ts
type AppearancePreferencesV2 = {
  version: 2
  mode: 'system' | 'light' | 'dark'
  lightThemeId: string
  darkThemeId: string
  /** `'theme'` follows the interface theme; a theme id pins that palette. */
  terminalThemeId: 'theme' | string
  /** The code palette, on the terminal's rule. Absent reads as `'theme'`. */
  codeThemeId?: 'theme' | string
  /** A preset id (the default is the Violet preset), a theme-carried
    `ansi-<slot>` id, or a validated `#rrggbb` color. Legacy documents may
    still store `'theme'`; normalization migrates it. */
  accent: 'theme' | string
  surface: 'opaque' | 'frosted' | 'translucent'
  reduceTransparency: boolean
  // Absent in legacy V2 records; normalized by the published UI font contract.
  fonts?: {
    ui: { family: string; size: number }
    content: { family: string; size: number }
    code: { family: string; size: number }
  }
}
```

The stored `surface` is kept but drives nothing: panels are always opaque and the
editor has no Glass row. A see-through window is the desktop's Window Opacity row
(Opaque, Transparent or Glass, `apps/desktop/shell/src/window-opacity.ts`), stored
as `windowOpacity` in the workspace preferences with an optional strength
(`windowTransparency` 0.5 to 1, `windowGlass` 0.3 to 1). `system`, the default,
follows the desktop's own choice where it has one (Omarchy) and is otherwise
opaque. On Hyprland the shell fades its windows through `hyprctl`; on macOS and
Windows native helpers make the window see-through and the page paints its own
fills at the level's opacity. A change applies to open windows. Elsewhere the row
is not offered.

Font choices are device-local and use the shared UI's supported family IDs and
normalizer, with System defaults at 14px for UI/content and 12px for code. The
shared three-row group places System first above a divider in each family menu;
each row has a size input, and the rows close the editor's option list. The
platform zoom chords — Cmd/Ctrl with `=` or `+` zooming in, `-` zooming out,
`0` restoring the System defaults — step all three tiers one pixel within the
shared range instead of browser page zoom: the provider owns the chord, every
text element is tied to one of the three tiers through the shared projection
(UI drives the `text-*` scale; content and code scale their own roles), and
the live projection reflows without a reload. Live preview, Save, Cancel,
Reset, and dismissal include all three font roles. Existing V2 documents recover missing fields without
discarding the document. Font projection and structural typography remain
shared UI-owned; terminal/editor adapters consume its code tokens without
recreating the runtime session or losing output/selection. This owner follow-up
supersedes #425's earlier exclusion of font controls.

All Adea-owned Dev View surfaces consume those same three projected roles.
Interaction labels, statuses, owner identifiers, metadata, and captions use the
UI family and scale; readable chat/search text, onboarding explanations,
permission explanations, resource messages, and source-control discussion use
the Content family and size; terminal/editor text, browser URLs/inspection and
diagnostic output, resource error codes and ports, source-control paths,
identifiers, diffs, and logs use the Code family and size. Editable fields and
other published UI controls keep the typography supplied by their shared
primitives. Browser acceptance pins computed Content/UI in
`apps/web/e2e/chat-transcript-composition.spec.ts`, computed UI/Content/Code
roles in Browser and Resources panes in `apps/web/e2e/dev-browser-pane.spec.ts`,
real-provider UI/Content roles in Resources and Permissions in
`apps/web/e2e/dev-view-permissions.spec.ts`, and Source Control captions,
discussion, and diffs in `apps/web/e2e/source-control-app.spec.ts`. The
terminal suite pins computed Code styles and current-generation PTY resize in
`apps/web/e2e/dev-view-terminal-pane.spec.ts`.

Migrate the old `theme` key without flash or deletion. System mode follows the
OS; pinned modes do not. Accent affects only semantic accent/interactive roles
and must pass contrast validation; the accent override owns `--primary`,
`--primary-foreground`, `--primary-hover`, and `--ring`, so a non-default
variant's own copy of those roles must never be written over an active override — otherwise presets
silently revert to the theme's primary on every catalogue and imported theme
while working only on the default pair. Accents are one global preset axis for
every theme, not a per-theme list, and the default accent is itself one of the
six catalogue presets (Violet) rather than a seventh "theme default" entry
beside them: the picker offers the six presets plus the custom color, a stored
legacy `'theme'` value migrates to the default preset on read and on resolve,
and every selection — the default included — is therefore an active override
that owns the accent tokens. OS or user reduced transparency forces
opaque. Browser content is not recolored. Terminal ANSI and CodeMirror
syntax/diff/search roles come from the same manifest and update without remount.
The terminal palette follows the resolved interface theme unless
`terminalThemeId` pins another registry theme: the pin resolves at apply time
and its `--terminal-*` roles are written after every variant token, so it
overlays inline variant maps and stylesheet-owned defaults alike; dropping the
pin hands the names back to the interface variant (or the stylesheet on the
default pair), and an unknown pinned id degrades to the interface palette,
never a blank terminal. Terminals only exist after application JavaScript
mounts, so the pre-paint script deliberately skips the pin — there is no
pre-hydration terminal paint.
The built-in registry is the published `@adea-ai/themes` catalogue, projected
by the shared `@adea-ai/ui` ThemeProvider into CSS, terminal, editor, and chart
roles, led by the `adea-light`/`adea-dark` default pair; all published themes
clear the editor floor. The provider is shared, not forked: Adea runs the
published provider through the host seams `@adea-ai/app-framework` ships
(ADR 0014; one shared copy under the `solid` condition). The framework's
`appearance-preferences` owns the stored document: the keys `appearance`,
`appearance.library`, `appearance.recovery` and the legacy `theme`, the V2
field set and its normalization, the legacy migration, and the fresh-install
defaults (the Violet accent). Its `custom-theme-library` owns the
imported-theme library and its own recovery key,
`appearance.library.recovery`, so a corrupt library can no longer overwrite the
preference's quarantine. Its `appearance-host` configures the provider
(`persistence`, imported `themes`, the stylesheet palette,
`accentContrastFloor: 3`, `editorRoles: 'floor'`, hex tokens, font
zoom) and exposes the V2 `update`/`preview` seam the appearance editor
(`appearance-surface`) writes through; the shell (workspace accent, identity
marks) reads the shared context directly, and `accentRolesFor` derives a
workspace accent over the active variant. The appearance editor is the
framework settings dialog's Appearance section, placed after Account.
Preference IDs and the stored document remain Adea-owned; the pre-paint script
is the shared `themeScript` rendered from the same storage schema as the
persistence, so first paint and the mounted provider read one document.
Every variant, including the default pair, ships in the published
`@adea-ai/ui/theme-variants.css` sheet, imported after the published theme
sheet; the pre-paint script resolves the attribute and the render-blocking
stylesheet paints the stored palette. The root carries `data-appearance`
(`light`/`dark`), `data-theme`, and `data-accent` (the preset id, `custom` for
a `#rrggbb` accent, absent for a theme-derived accent until the provider mounts).
App-authored styles cannot redeclare published palette tokens. Palette
normalization, accents, and contrast math remain catalogue-owned; the sheet
writes colors in the catalogue's own notation and the provider writes inline
accent and imported-theme tokens as hex. Generated editor roles use the published
quantized-hex contrast projection, while the syntax API retains its quieter
comment role. An imported theme pre-paints only its stored flat tokens; the
roles derived from them appear when the provider mounts. Unknown stored theme IDs
fall back to the default of the same appearance in both the pre-paint script and
the mounted provider.

The workspace toolbar opens the appearance Sheet over the current view without
route navigation. Its editor/catalogue chunk loads on the first intentional
open. Save commits and closes; Cancel, Escape, and outside dismissal restore
the opening snapshot and close. Reopening takes a fresh snapshot of committed
preferences. Both the toolbar Sheet and the Settings section render the
published `AppearanceEditor`/`AppearancePopover` from `@adea-ai/ui`, configured
through its options rather than recomposed: the Sheet splits its rows into
Global, Terminal and Code tabs, the text (font) settings rows close the option
list (`fontSettingsPlacement: 'end'`) unless the app supplies rows to follow them
(`'after-rows'`, as Adea's Sheet does), the accent row draws the six
presets in one equally spaced line with a Custom button that opens the native
colour selector and changes nothing until a colour is chosen
(`accentEntryStyle: 'row'`), there is no theme-default entry because the default
accent is the Violet preset (`showThemeDefaultAccent: false`), the mode cards
carry their sun, moon and monitor glyphs (`showModeIcons`), and the toolbar
trigger holds the pressed rung while the Sheet is open (`triggerVariant:
'toolbar'`). The mode cards keep their miniature previews, the light, dark and
terminal menus render the published preview-card items. Adea owns no copy of the editor or its
primitives: row order, keyboard and focus handling and narrow-panel layout are
the published component's, and the theme API Adea needs (accent presets,
canonical records, the projection helpers the importer uses) comes from
`@adea-ai/ui` rather than a direct `@adea-ai/themes` dependency.
Its host remains responsible for the V2 draft snapshot,
live preview, persistence, cancellation, custom accent validation, and the verified App Library contract. The app-local package
is temporarily named `@adea-ai/app-ui` so the published package can be consumed
without a second package alias; app-specific shell styles and preference/host
adapters remain there until the broader package migration is reviewed.

The declared-license theme-library view uses the published `ModalDialog`,
including its nested-layer inertness and focus restoration. Opening it keeps
the appearance editor mounted beneath the dialog, so live preview and the
uncommitted draft survive Close and Escape; dismissal restores focus to
Manage themes without closing the containing Settings dialog or Appearance
popover. No application
copy of the dialog primitives remains. The import parsing and projection code
(`custom-theme-import.ts`) loads by dynamic import when a theme file is chosen,
not when Appearance opens; the dialog shows a pending status while it loads,
reports a failed load or read as an error, and drops the result of a run that a
newer selection, closing the dialog, or leaving Appearance has superseded before
anything is stored or selected (`theme-file-importer.ts`).

Appearance and rail preference storage uses a read-modify-write contract with
a recovery envelope: a malformed or future-version stored document is
quarantined — byte-for-byte, with a reason and capture time — into a separate
recovery key at read time, before any later write can touch the main key.
Saving valid preferences never destroys unread original data, and the legacy
key migrates without deletion. Layout storage retains unread values under its
unread key; rail storage quarantines malformed and future records the same
way. Storage-level round-trip tests, not only normalizer tests, pin each of
these behaviors.

A theme import stays on the device. “User supplied” does not prove redistribution
permission.

The workspace shell has one themed top bar, built from the published `TopBar`.
On macOS the pinned Electrobun window uses `hiddenInset`: native close,
minimize and expand controls stay native while the client uses their row.
Interactive controls opt out of the drag region. Back/Forward use the host
router's guarded history and only advertise proven router positions; a push
truncates the Forward branch. A tab-local watermark survives reloads but is
collapsed after an external or BFCache return. The left cluster controls the
contextual sidebar. In the Dev view, its pane-action group begins at a vertical
divider aligned to the contextual sidebar's right edge while that sidebar is
visible, or to the later of the outer rail edge and leading history/context
controls when the sidebar is collapsed or hidden. At phone widths, the
contextual sidebar is an overlay below the top bar and Dev actions remain in
flow after the contextual controls. The source control view's leading section
obeys the same geometry: its sync status and sync control begin at the same
vertical divider aligned to the contextual sidebar's right edge while that
sidebar is visible, and fall back in flow after the leading controls when it is
collapsed or hidden; the title-slot search sits strictly right of that divider
either way. The group contains the left utility
slot collapse/reopen control, split-pane action, and window-local reopen-closed-
pane action. Files versus Source Control is selected inside the left utility
slot; its top-bar control only opens or collapses that slot. The workspace-wide
runtime-resources action remains available by default on every view. The
active view's bundled utility sidebar toggle — one control for the right
slot's browser/devices/agents/history panes, reopening the pane last shown —
rides the trailing mount after the workspace actions, separated by a vertical
divider, and both hide while no view supplies it. Dev keeps this collapse
control available while a utility pane is full width. Dev pane actions
mount only while Dev owns the active surface. In Agent and Virtual the same
toggle opens Tasks; the Browser/Devices/Agents/History host is Dev's alone.
The integrated global shell owns that right slot and toggle once across all
three main views; standalone Dev integrations lazy-load the same host locally
only when a right utility is visible. Shell-owned Dev must not load a second
utility host merely by mounting its center. Focus
mode and a full-width left Dev utility hide the right slot without disposing
the shared owner. Standalone Source Control and Kanban retain their own content
and suspend these contextual utility bindings.
The utility resize divider spans the pane border with the shared centered grip;
its ruler matches each side's maximum width so the hit target stays on that edge. Expanding is a per-panel concern: the full-width control lives in each
utility pane's heading, and focus mode stays on its keyboard chord with no
top-bar control.
The outer rail remains visible in every view, including focus mode. Its header
is the static, non-interactive Adea mark at one rail-item height; the rail has
no workspace switcher (ADR 0011): the top bar's switcher lists the workspaces,
switches through the same guarded helper `?workspace=` links use, and opens the
New workspace dialog. Dev mounts the shared `@adea-ai/workspace-nav` accordion
inside the published `ContextualSidebar` (landmark "Workspace navigation", width
key `adea:workspace-sidebar-width`). It lists the selected workspace only: quick
actions, then the Projects heading with its group-by menu and add-project action,
then the projects. The grouping (project, status, recent: the one
`sidebarGroupModes` list in `@adea-ai/types`) is persisted per workspace, and its
menu is hidden while a project's sessions show as tabs. The
active workspace's accent themes the app while it is active, overriding the
appearance accent; a workspace without an accent keeps the appearance accent,
and each workspace mark in the switcher shows that workspace's own accent (or the
appearance accent) rather than the active one.
Agent view and Virtual view are separate from Dev's projects. Their sidebar
(`@adea-ai/workspace-ui/agent-sidebar`) lists only conversations with the
durable agents, one-on-one or in groups, with Octy's direct conversation
first, under the Agents, Synced (Agent view) and Mark all read quick actions.
Their right sidebar is Tasks (`@adea-ai/workspace-ui/agent-tasks`): the
workspace's Tasks, the lead turns that run them and wait on the person, and each
turn's child jobs with their state and cancel. The Dev sidebar lists projects only.
Dev shows each agent session as its terminal or as a chat of the same
RuntimeSession (`@adea-ai/dev-view/session-surface`): Appearance › Global ›
Agent view (Agent TUI or Chat UI) sets the device default, a pane's Show Chat UI
or Show Agent TUI action moves that pane alone, and the
chat renders in the session's primary terminal pane. While the runtime has no
session, Dev's centre shows first-run onboarding.
The top bar's title slot shows the open conversation's name in Agent and Virtual,
as a published `Breadcrumb` crumb. The workspace switcher names the workspace, so
no crumb repeats it, and Dev supplies no crumb: its session tabs take the slot. App
Library shows its plain title. Source
control is the one view that owns the slot instead: it portals its
pull-request search into the title mount, so the centered field takes
the slot, while its sync state and control stay in the
leading actions group — the search and that group both sit strictly right of
the view divider aligned to the contextual sidebar's edge, never over the
sidebar column.
Room and Character designer entries use the same global app container and retain
the global rail even when the private engine is unavailable. Both designers hide
the left and right contextual sidebars and their toolbar collapse toggles. The
utility owner suspends its active view while a designer or App Library hides
the contextual surfaces; entering and leaving that surface invalidates pending
archive operations even when the user returns to the same Virtual view.
The shared sidebar layout accepts view-owned content; future app views can replace
that content without rebuilding the container or its resize/collapse behavior.
Unavailable-engine content in these contextual shells uses the host's single
main landmark and fills its viewport, without nesting a second full-screen shell.
Collapsed contextual navigation is excluded from keyboard focus and the
accessibility tree at desktop and narrow widths; collapsing its grid column
alone is insufficient.

Owner correction #757
separates **App Library** from the external **Plugins** marketplace. Library is
an always-reachable full-screen destination directly below the rail's app
icons. Fresh installs enable Agent and Dev only. Virtual, Kanban, Source control
and Usage are compiled optional destinations, enabled explicitly in Library;
future extra destinations are opt-in too. Kanban
is the only full task board (Agent and Virtual list the workspace's Tasks in their
right sidebar; the left sidebars have no Tasks entry):
it mounts the task board full width, with no workspace sidebar, through a
route-scoped surface without changing the Agent view surface. A search
result or link to a task opens Kanban; with Kanban disabled, the board opens
inside Agent view instead. The board and the task
panel are lazy: the Tasks surface loads the board chunk on entry (a skeleton
shows meanwhile, and a failed load offers Retry, which reloads the page because a
browser keeps a failed module fetch for the life of the page), and the panel chunk
loads when a task is created or opened (a failed load closes the request and says
so on the board). A changed selection or disposed board invalidates its pending
load callbacks, so a stale failure cannot clear a newer task selection. Neither
is in Agent view's initial graph.
Library retains rail reorder and reset controls.
Add-ons are Library entries without a rail destination. The first is Cortana
([ADR 0019](https://adea.dev/docs/decisions/adea/adr-052-cortana-app-library-add-on/)): installing it is the
opt-in, it activates only through the compiled add-on registry, and every state
other than an active add-on leaves agents on the no-provider baseline. The desktop host installs
only a release it verifies, supervises it as the optional `cortana` component, serves its context
lane on loopback to the co-located Pi host, and offers a memory export before removing it. The
Library's Cortana entry shows the signed manifest's permissions before install, says when the
release key is not published yet, keeps Activate disabled until each workspace is mapped to a
Cortana project, and offers the memory export to a picked folder before uninstalling.
Chat’s central conversation surface uses the canonical theme background in
both light and dark modes, rather than imposing a separate grayscale palette.
Each reorder moves one enabled app by one visible rail slot, skipping disabled
and unknown entries while preserving their stored slots; boundary controls are
disabled relative to that same enabled order, independently of Library filters.
Source control projects the selected runtime
session into the existing source-control surface at full width, without
rewriting the Dev pane preferences. Code browsing remains available in Dev.

Enablement reuses the versioned rail order/hidden record, preserving unknown
IDs and quarantined data. The version-one record remains readable: explicitly
listed extra destinations, hidden choices and their order survive reload and
migration unchanged. Missing or unreadable records use Agent/Dev defaults;
normalization never appends optional IDs. Only the canonical `agent`/`dev` core IDs
can default on; new registry destinations require a stored explicit ID and
must not be hidden. Reordering or browsing Library never enables an extra.
Disabling an active app resolves to an enabled Agent, then Dev; if both are
disabled, Library remains available rather than initializing another optional
app. Disabled destinations and stale designer links cannot mount or preload
their optional entries. Agent and Dev need no Sim configuration, grant or entitlement
check until the user enables and opens Virtual. Enablement never installs external code, deletes
app data, replaces a RuntimeSession, or stops its harness. External metadata
cannot register or retarget a workspace destination.

The historical plugin contribution resolver remains fail-closed for its
external catalog records: installation, compiled entry membership,
entry-digest integrity, verified install-plan shape and source revision are
still required. These external-plugin checks are not prerequisites for
bundled app enablement. Installable community modules require an actual
verified installation lifecycle before they may appear as usable destinations.
No downloaded JS, `eval`, remote module URL, arbitrary postinstall, or empty
placeholder view is permitted. Cortana installs only through its own verified add-on
lifecycle above; Library does not pretend a plugin installation enables it.

## macOS permissions onboarding

Opening System Settings catches both synchronous bridge failures and rejected
host promises. A failed action clears its pending state and announces that
System Settings could not be opened; the permissions page remains usable.

The permissions page (issue #471) reports macOS TCC permissions the shipped
features depend on: `accessibility`, `screen_recording`, `notifications`,
`automation_apple_events`, and `microphone`. No permission ships without a
recorded feature reason in the page row metadata, and nothing is auto-granted,
prompted in a loop, or probed from browser context.

Status rides the guarded legacy invoke path behind the M10 channel gate —
`desktop_permissions_snapshot` and `desktop_permissions_open_settings` — with
DTOs in `packages/types/src/desktop-permissions.ts`. The shell measures the
real host (`apps/desktop/shell/src/desktop-permissions.ts`) through fixed-argv
commands with injectable runners; single-flight coordination means concurrent
snapshots share one probe set. Every report carries its probe time; a re-check
reflects System Settings changes within one interaction (focus-return triggers
one, never a polling interval) and no app restart.

Capability matrix (permission × what this lane can honestly report):

| Permission              | Probe (fixed argv)                                                           | granted                                  | denied                                                                                                                         | not_determined                              | unavailable                   |
| ----------------------- | ---------------------------------------------------------------------------- | ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------- | ----------------------------- |
| accessibility           | `osascript` System Events process count, 3 s deadline                        | exit 0                                   | assistive-access refusal text                                                                                                  | probe deadline hit (consent prompt pending) | other failures                |
| automation_apple_events | `osascript` Apple Event to Finder, 3 s deadline                              | exit 0                                   | `errAEEventNotPermitted` text                                                                                                  | probe deadline hit                          | other failures                |
| screen_recording        | JXA `CGPreflightScreenCaptureAccess` preflight (non-prompting), 3 s deadline | `true`                                   | `false` (not granted; the preflight cannot separate an unanswered prompt from a refusal, so the fail-closed state is reported) | — (the preflight never prompts)             | probe failure or deadline hit |
| notifications           | in-process `UNUserNotificationCenter` settings read, 2 s deadline            | `authorized`, `provisional`, `ephemeral` | `denied`                                                                                                                       | `notDetermined`                             | no answer, or no app bundle   |
| microphone              | none in this lane                                                            | —                                        | —                                                                                                                              | —                                           | `capability_unavailable`      |

Notifications are read in the shell's own process from
`UNUserNotificationCenter`, the center Electrobun posts through, so the answer
is the app bundle's. The settings handler's argument is freed when the handler
returns, before a thread-safe JS callback could run, so its invoke function is
a fixed C function compiled in process with Bun's `cc`: it reads
`authorizationStatus` on macOS's thread and leaves one word the shell polls
until the deadline. A process with no bundle identifier never calls the center.

`unavailable` is a first-class typed state (`capability_unavailable`,
`unsupported_platform`), never a stand-in for denied or granted, and no
fixture status exists in any production path (fixtures are E2E-only). A
non-macOS host reports `hostPlatform: 'other'`; a lane with no shell (plain
web tab) reports `hostPlatform: 'unknown'` and every row unavailable.

Deep links are the frozen `x-apple.systempreferences` anchors
(`Privacy_Accessibility`, `Privacy_ScreenCapture`,
`com.apple.preference.notifications`, `Privacy_Automation`,
`Privacy_Microphone`), resolved on macOS 13–15, held only in the shell's
`SETTINGS_PANES` table: the client names a permission id and the shell opens
that exact URL through fixed-argv `open`. No client string ever reaches argv,
and no arbitrary URL can be opened.

Screen Recording has one extra fixed step before its pane: macOS creates a
Screen Recording TCC entry only after the app itself calls the requesting API,
so `open`ing the pane never puts Adea in the pane's list (owner report:
opening System Settings "doesn't create the request"). Opening Screen
Recording settings therefore first dispatches the prompting
`CGRequestScreenCaptureAccess` through the same fixed-argv JXA discipline —
attributed to the packaged shell's bundle, a silent no-op once granted, and no
prompt after an explicit refusal — ignores the answer, and then opens the
pane. No other permission dispatches a request, and no request runs on a
non-macOS host.

The page (`packages/dev-view/src/permissions/**`, a Solid pane with a pure
DOM-free model) groups rows into System control and System interactions,
shows per-permission purpose and the feature-level consequence of denial
("Without it: computer-use sessions cannot start"), and offers Request only
where a probe can actually surface the macOS consent prompt; a denied
permission's repair path is the exact Settings pane, because macOS ignores
re-prompts. Accessibility contract: all actions are real buttons in DOM order,
status changes and action outcomes are announced through a polite live region
(only on change — first paint stays quiet), the pane carries no transitions
(reduced motion needs no override), and rem-based wrapping layout survives
200% zoom. `packages/dev-view` consumes the page service port
(`MacPermissionsPageService`); the desktop lane binds it in
`apps/web/src/lib/desktop-permissions.ts`, and every other lane binds
`createUnavailableMacPermissionsService`.

Pinned by `packages/types/tests/desktop-permissions.test.ts`,
`apps/desktop/tests/shell-permissions.test.ts` (probe outcomes, fixed argv,
settings table, bridge commands), and
`packages/dev-view/tests/permissions-model.test.ts` (presentation, action
affordances, announcements, honest degradation).

## Data classification and redaction

```ts
type DataClassification =
  | 'public'
  | 'workspace_metadata'
  | 'workspace_private'
  | 'credential'
  | 'restricted_local'
```

| Data                                                | Minimum class                   | Client/event policy                            |
| --------------------------------------------------- | ------------------------------- | ---------------------------------------------- |
| IDs, capability names, generic status               | workspace metadata              | authorized workspace clients                   |
| cross-workspace run counts (`dev.summary`)          | workspace metadata              | workspace id + two integers; no names or paths |
| local paths, repo names/remotes, command labels     | workspace private               | redact/home-alias remotely unless granted      |
| managed clone remote URL and managed paths          | workspace private               | desktop only; DTOs carry the redacted remote   |
| branch names, worktree titles, diff counts          | workspace private               | desktop only; never leaves the device          |
| terminal bytes, prompts/results, file content/diffs | restricted local by default     | bounded explicit projection only               |
| workspace memory entry text                         | restricted local                | owning workspace's settings and launch only    |
| screenshots/annotations/check logs                  | workspace private or restricted | provenance + retention + redaction             |
| cookies, tokens, keys, auth headers, secret env     | credential                      | never renderer event/log; vault operation only |
| connection bindings, account profile ids/labels     | workspace private               | device-local ids only; never leaves device     |
| connection resolution audit (ids, host, connection) | workspace private               | owner-only local audit; no secret material     |
| usage account identifiers                           | workspace private               | safe display label, no token/account secret    |
| process argv/env                                    | restricted local                | sanitized labels only                          |

Redaction runs before persistence to shared logs/events and again before remote
serialization. Secret patterns are defense in depth, not authorization. Error
messages never echo untrusted payloads, credentials, full terminal output, or
private file content. Audit records contain IDs, operation, actor, scope,
result/error code, byte/count summaries, and redacted target labels.
Chat transcript projection also drops any `credential`-classified event before
rendering, including a malformed producer's otherwise renderable event kind.
The bounded chat accumulator carries one boolean when eviction or a replay floor
removes the prefix of its leading assistant-delta streak. Projection then withholds
that whole leading streak until a canonical non-delta event; it exposes only an
explicit truncation marker, never a raw suffix, payload-derived label or event
reference. The flag follows later eviction within the same streak and clears at
a known event boundary. No evicted credential text or unbounded provenance list
is retained. Only copied run/generation metadata survives on withheld rows, so
the bounded response block can keep its identity while showing an explicit
unavailable-context notice. Trimming history must never undo earlier
cross-fragment redaction. Backward history prepends recompute this provenance
from the merged window after retention slicing. A newly leading assistant streak
with an unknown prefix stays withheld across pages and concurrent live appends;
loading sequence 1 or a canonical non-delta boundary restores redaction context.
When slicing drops a just-recovered prefix, the retained predecessor determines
whether the remaining streak still lacks context. The live replay cursor is
unchanged and no missing prefix text is retained.
Approval and question requests have a separate redacted request-context projection;
question wording takes precedence over incidental summary text. The existing
4,096-character display and bounded redaction scan limits remain. If that context
is missing or exceeds the display bound, the UI explicitly says it is incomplete
and disables approval/question submission, including the callback path. Inspection
must never label a clipped preview as the full request. Sanitizer provenance
records both input-window truncation and clipping after redaction replacements,
which can expand short tokens; either fences response callbacks. An exact-limit
sanitized value is complete only if no additional visible code point is dropped. Tool-output copy uses a
separate redacted layout-preserving projection within the same limit: LF and tabs
survive, CRLF is normalized to LF, and unsafe controls are removed.

## Error contract

```ts
type DevErrorCode =
  | 'unauthenticated'
  | 'unauthorized'
  | 'workspace_unavailable'
  | 'runtime_node_unavailable'
  | 'runtime_node_revoked'
  | 'capability_denied'
  | 'channel_unauthenticated'
  | 'channel_unauthorized'
  | 'token_expired'
  | 'replay_rejected'
  | 'not_found'
  | 'identity_mismatch'
  | 'stale_generation'
  | 'stale_version'
  | 'invalid_state'
  | 'unsupported_version'
  | 'corrupt_state'
  | 'already_completed'
  | 'idempotency_conflict'
  | 'unauthorized_root'
  | 'path_escape'
  | 'path_denied'
  | 'symlink_rejected'
  | 'special_file_rejected'
  | 'file_changed'
  | 'not_git_repo'
  | 'gitdir_unproven'
  | 'remote_unavailable'
  | 'base_not_found'
  | 'name_collision'
  | 'path_collision'
  | 'bootstrap_denied'
  | 'bootstrap_failed'
  | 'dirty'
  | 'unpushed'
  | 'behind'
  | 'conflicted'
  | 'protected_branch'
  | 'external_ownership'
  | 'dangerous_path'
  | 'nested_worktree'
  | 'lock_timeout'
  | 'unsupported_capability'
  | 'capability_unavailable'
  | 'unavailable'
  | 'limit_exceeded'
  | 'spawn_failed'
  | 'auth_required'
  | 'incompatible'
  | 'sidecar_incompatible'
  | 'profile_scope_denied'
  | 'remote_host_untrusted'
  | 'force_push_denied'
  | 'timeout'
  | 'cancelled'
  | 'backpressure'
  | 'sequence_gap'
  | 'resync_required'
  | 'checkpoint_corrupt'
  | 'crash_loop'
  | 'delivery_ambiguous'
  | 'navigation_blocked'
  | 'ssrf_blocked'
  | 'permission_denied'
  | 'cookie_import_failed'
  | 'rate_limited'
  | 'remote_changed'
  | 'branch_protected'
  | 'leased'
  | 'ownership_unproven'
  | 'plan_stale'
  | 'cleanup_blocked'
  | 'cleanup_partial'
  | 'recovery_required'
  | 'rollback_failed'
  | 'no_new_version'

type DevError = {
  code: DevErrorCode
  retryable: boolean
  message: string
  remediation?: { action: string; parameters?: Record<string, string> }
  currentVersion?: number
  observedAt?: string
}
```

Stable codes include:

- authority: `unauthenticated`, `unauthorized`, `workspace_unavailable`,
  `runtime_node_unavailable`, `runtime_node_revoked`, `capability_denied`,
  `channel_unauthenticated` (missing/invalid channel credential),
  `channel_unauthorized` (authenticated channel lacks this operation/scope),
  `profile_scope_denied`, `token_expired`, `replay_rejected`;
- identity/state: `not_found`, `identity_mismatch`, `stale_generation`,
  `stale_version`, `invalid_state`, `unsupported_version`, `corrupt_state`,
  `already_completed`, `idempotency_conflict`;
- filesystem/git: `unauthorized_root`, `path_escape`, `path_denied` (inside the
  root but private: credential stores, worktree administration),
  `symlink_rejected`, `special_file_rejected`, `file_changed`, `not_git_repo`, `gitdir_unproven`,
  `remote_unavailable`, `base_not_found`, `name_collision`, `path_collision`,
  `bootstrap_denied`, `bootstrap_failed`, `dirty`, `unpushed`, `behind`,
  `conflicted`, `protected_branch`, `external_ownership`, `dangerous_path`,
  `nested_worktree`, `lock_timeout`;
- runtime: `unsupported_capability` (platform can never provide it),
  `capability_unavailable` (known capability is temporarily not ready),
  `unavailable` (whole provider/read model unavailable), `limit_exceeded`,
  `spawn_failed`, `auth_required`, `incompatible`, `sidecar_incompatible`,
  `timeout`, `cancelled`, `backpressure`, `sequence_gap`,
  `resync_required`, `checkpoint_corrupt`, `crash_loop`, `delivery_ambiguous`;
- browser/provider: `navigation_blocked`, `ssrf_blocked`, `permission_denied`,
  `cookie_import_failed`, `rate_limited`, `remote_host_untrusted`,
  `remote_changed`, `branch_protected`, `force_push_denied`;
- cleanup: `leased`, `ownership_unproven`, `plan_stale`, `cleanup_blocked`,
  `cleanup_partial`, `recovery_required`, `rollback_failed`;
- harness updates: `no_new_version` (the requested update finished without
  installing anything newer), and `unavailable` when the manager itself
  failed — `message` then carries that manager's own last failure line
  (`mise upgrade … exited with 1: npm provenance … did not verify`), bounded
  and stripped of colour and control bytes, the same convention as a failed
  install.

Messages may change; code, retryability, and remediation shape are API. Unknown
host failures map to `invalid_state`/`unsupported_version`, never success.

## Failure behavior

Every UI surface distinguishes `loading`, `empty`, `unavailable`, `stale`,
`degraded`, `error`, and `ready`. Provider loss keeps UI and recoverable data
mounted. Switching runtime node clears previous-node private data before loading
new data.

Required adversarial cases include:

- loopback/origin/channel spoof and token replay;
- account/workspace/node/resource/generation crossover;
- path traversal, symlink/parent swap, special files, newline/option injection;
- shell/argv/env and bootstrap/teardown injection;
- OSC/title/link/clipboard/paste and oversized fragmented protocol input;
- duplicate/out-of-order/gapped events and ambiguous prompt delivery;
- dirty/unpushed/external/protected cleanup and crash at every transition;
- PID/PGID/port reuse and unrelated process replacement;
- browser SSRF/rebinding/redirect, profile crossover, stale takeover;
- cookie partial failure and secret logging;
- malicious PR/check/issue and plugin/theme manifests;
- disk full, permission loss, watcher overflow, runtime disconnect/revoke,
  Core incompatibility/crash loop, sleep/wake, app update/rollback.

## Consolidated limits registry

Distributed subsystem text remains normative; this table is the implementer's
single lookup. A lower upstream M10/M11 limit wins. Limit exhaustion returns
partial metadata plus `limit_exceeded` or the more specific typed error; it
never truncates silently or allocates an unbounded fallback.

| Surface                | M12 initial limit                                                                                                                                                                                                                                                                                          |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| center layout          | 8 leaves, depth 8, ratio 0.1–0.9                                                                                                                                                                                                                                                                           |
| command                | 256 KiB control body; 60-second expiry; 30-second clock skew                                                                                                                                                                                                                                               |
| nonce/idempotency      | ≥128-bit nonce; key 1–128 printable ASCII; completed mutation 24 hours–7 days                                                                                                                                                                                                                              |
| event                  | 256 KiB JSON; depth 32; string 64 KiB; 1,000 frames/s (constant, not enforced yet); page 500/default 100; 1,000/session, 5,000/scope                                                                                                                                                                       |
| hook/OSC               | authenticated hook frame 8 KiB; OSC payload 2 KiB (constants, not enforced yet)                                                                                                                                                                                                                            |
| terminal               | 1 MiB read window and 1 MiB input queue; screen and scrollback live in Herdr Core, which keeps up to its 4 MiB ring of unsent output for a paused viewer ("Output")                                                                                                                                        |
| terminal liveness      | 15-second heartbeat; unhealthy at 45 seconds; reconnect 250 ms exponential to 30 seconds                                                                                                                                                                                                                   |
| scanner                | depth 16; 100,000 entries; 10,000 packages; 2 MiB/manifest; 10 seconds; concurrency 8                                                                                                                                                                                                                      |
| watcher/status         | 500 ms coalesce into one invalidation naming at most 64 changed directories, else `all` (the lane runs no git beyond bounded ignore answers); degraded fingerprint no faster than 60 seconds                                                                                                               |
| include copy           | 1,000 regular files; 100 MiB total; 16 MiB/file                                                                                                                                                                                                                                                            |
| bootstrap/teardown     | 15 minutes/step; 10 MiB output; one owned process group                                                                                                                                                                                                                                                    |
| project actions        | manifest 64 KiB, 32 actions; non-dev runs 15 min default/60 max and 10 MiB output; dev runs no default timeout (24 h max) and a 64 KiB output tail; 8 runs per host; 20 runs per worktree and 8 approved digests per action kept                                                                           |
| files                  | directory page 500; inline read/write 256 KiB on the control path; bulk via `file-bytes-v1` stream (64 MiB, 64 KiB frames, 1 MiB read credit); editable 8 MiB; preview 64 MiB; 30-second operation; tree plans: depth 64, 5,000 items, 256 MiB copy volume, 10-minute plan TTL                             |
| editor/diff            | reduced tokenization after 10,000 lines or 5 MiB; 10,000 hunks/20 MiB rendered diff before metadata fallback                                                                                                                                                                                               |
| search                 | 10,000 matches; 1,000 matched files; 50 MiB scan-result budget; 1 MiB emitted; 30 seconds                                                                                                                                                                                                                  |
| git child              | 60 seconds and 10 MiB output unless an operation-specific lower limit applies (a whole status or index listing: 128 MiB); a timed-out, cancelled, or over-budget child gets `SIGTERM`, then `SIGKILL` after 1 s, and is reaped (5 s grace) before the run rejects                                          |
| harness discovery      | 1 MiB input; 1,000 models/commands; 64 KiB/record; 10 seconds                                                                                                                                                                                                                                              |
| workspace memory       | entry 2,000 characters; 200 entries and 20 pending proposals per workspace; launch preamble 16 KiB of whole entries, overflow reported as `memory_truncated`                                                                                                                                               |
| cookie import          | 10,000 cookies; 16 MiB serialized; atomic transaction                                                                                                                                                                                                                                                      |
| screencast             | 30 FPS default/60 max (60 at ≤1.6M device px); 4096×4096; 8 MiB/frame; one in-flight plus newest; 240 inputs/s                                                                                                                                                                                             |
| computer-use frames    | same bounded publication and input caps as screencast; consent record ≤60 seconds and single-use                                                                                                                                                                                                           |
| screenshot/annotation  | 25 MiB/item; 1 GiB/workspace; 30 days unless user pins it                                                                                                                                                                                                                                                  |
| metrics                | 2 s active, 10 s visible idle, 60 s hidden; concurrency 4/node; 5-second/1 MiB child limits; 720 points and 24 hours                                                                                                                                                                                       |
| usage refresh          | provider backoff plus 60-second manual-refresh floor                                                                                                                                                                                                                                                       |
| cleanup lock/lease     | lock acquire 30 s; heartbeat 5 s/stale consideration 30 s; lease heartbeat 15 s/suspect 45 s                                                                                                                                                                                                               |
| device workspace scope | verified membership cached 24 hours per credential digest; 256 cached memberships (`IDENTITY_LIMITS`)                                                                                                                                                                                                      |
| managed clone          | 10 minutes per network git child; SSH connect 30 s in batch mode; kill escalation 1 s `SIGTERM` then 5 s reap grace after `SIGKILL`; 4 GiB on disk (500 ms size watchdog, 1,000,000 entries per sample); 2 clones in flight per node, 1 per project id; remote URL 2,048 chars; default base ref 256 chars |

Screenshot references include lane/profile provenance, origin, viewport, and redaction state. The bounded encoded bytes remain retrievable by reference until expiry; metadata-only capture records are not valid evidence.

## Performance and retention budgets

These are release gates on reference hardware unless an owner-approved measured
ADR waiver changes them:

- Agent/Virtual initial graphs contain no Dev/xterm/CodeMirror/browser code;
- cached Dev shell useful paint within 200 ms after chunk load;
- terminal local input-to-paint p95 ≤16 ms under ordinary output and no source
  byte loss under the burst fixture;
- common interactions target <16 ms; no fixture interaction task >50 ms;
- 1,000 project/session rows and 100,000 files are virtualized;
- 10,000-line file and 10,000-hunk diff use worker/bounded fallback;
- hidden Dev has no steady subprocess or per-row polling storm;
- explicit caps apply to terminal, events, browser frames, screenshots,
  checkpoints, metrics, and usage caches;
- 24-hour multi-session soak has bounded descriptors, listeners, processes,
  memory, disk, and network queues.

## Compatibility, migrations, and waivers

- Wire, durable-record, layout, appearance, Core protocol, hook, and checkpoint formats
  each carry an independent integer version. A decoder accepts only versions it
  names; new optional fields require backward tests, while removed/renamed or
  semantic fields require a new version and migration.
- Migrations are idempotent, journaled, tested from every released version, and
  retain the original record until the migrated replacement commits. Failure
  returns `corrupt_state`/`unsupported_version` plus export/reset remediation;
  it never silently rewrites or deletes the input.
- Core compatibility is the pinned release: the app checks the exact version,
  protocol generation and required methods on every connect. A Core outside
  the pin is refused as `incompatible`; terminals it holds are untouched. No
  PID/port adoption fallback exists.
- Runtime-node or credential rotation invalidates channels/tokens but not durable
  user data. Reconnect reauthorizes and resynchronizes by cursor/generation.
- A limit, performance, or platform waiver requires an owner-accepted issue and
  same-commit ADR/spec/plan update naming measurement, affected platform,
  expiry, fallback UX, and follow-up. Authorization, tenant isolation, lossless
  cleanup, credential/profile boundaries, provenance, and Warp/OpenGrok rules
  are not waivable.

## Test contract

Deterministic CI fixtures MUST include fake PTY, disposable git remotes and
worktrees, fake RuntimeConnection, native/ACP/hook/transcript harness corpus,
browser/CDP/device/cookie fixtures, GitHub pagination/rate/mutation fixtures,
metrics/PID/port-reuse fixtures, and corrupt/disk-full persistence.

Required layers:

1. decoder/property tests for IDs, envelopes, versions, paths, state machines;
2. pure reducer tests for layout, status, event precedence, plans;
3. host unit tests with injected filesystem/process/network clocks;
4. disposable-repo and real-Core integration tests;
5. packaged macOS tests for M10 channel authorization, real Herdr Core terminals, CEF/CDP,
   Core start, reconnect and update;
6. Playwright owner journey across 320/768/1280/1920 px and 80/100/200% zoom;
7. WCAG 2.2 AA keyboard, screen-reader, focus, separator, reduced-motion and
   reduced-transparency checks;
8. performance commands and a 24-hour soak with retained results;
9. provenance/package scans described in the donor audit.

Named evidence commands (root `package.json`; each exits nonzero on failure
and prints a retained summary under git-ignored `artifacts/dev-runtime/`):
`test:packaged` (the packaged macOS evidence lane, below),
`test:security:dev-runtime` (shell-channel/browser/vault/terminal-input
suites), `test:performance:dev-runtime`, `test:soak:dev-runtime`, and
`test:bundle:dev-view` (lazy-chunk boundary). The visual lane
(`test:e2e:visual` plus the `Workspace visual lane` workflow) renders every
document of `apps/web/e2e/conventional-workspace.spec.ts` without CSS
transitions (`apps/web/e2e/helpers/visual.ts`) so captures are always the
settled frame; baseline regeneration stays a single owner-run pass on the
final merged tree.

`test:packaged` is the packaged macOS evidence lane: it builds the
Electrobun `.app` (including the **bundled pinned Herdr Core**, staged by the
packaging lane at `Contents/Resources/app/herdr-core/` from the checksum-
verified release archive), then runs the packaged proof suite against the
real bundled layout and retains one JSON artifact per proof under
git-ignored `artifacts/packaged/`:

1. **Terminals on the bundled Core** (`packaged-terminal-smoke`): the bundled
   binary passes the app's provenance and compatibility checks and runs a
   real terminal through the production backend; the terminal survives the
   app connection dropping and is re-found by its own scope only, repaints
   its earlier output on reattach, and — when its program is killed — is
   replaced by a fresh shell under a new generation. Startup, create, first
   paint, input-to-output and recovery times are retained as evidence.
2. **Worktree digest containment** (`packaged-worktree-smoke`): worktree
   creation through the production registrar over the M10 gate, dependency-
   template promotion and per-file CoW materialization into a registrar-
   created worktree, post-promotion digest-tamper refusal
   (`identity_mismatch`, nothing cloned), and envelope generation fencing
   (`stale_generation`). Host-side modules run on the packaged lane; running
   them inside the packaged app process arrives with the production
   composition root and stays named work, not packaged evidence.
3. **Browser/devices matrix** (`packaged-browser-matrix`): organized by the
   host's engine era — what its Bun reports for `Bun.WebView` — so every row
   passes on both host classes and the proof never leaves a lane crashed.
   Era-agnostic rows: lane registration through the M10 gate with per-kind
   profile identities; the human_embedded lane's typed
   `capability_unavailable` (the packaged CEF handle is unexposed); an
   SSRF-target navigation refused by the provider's admission gate before any
   engine involvement; the SSRF regression matrix on the per-hop admission
   gate (loopback, metadata, and both textual IPv4-mapped-IPv6 forms); the
   typed capability matrix; and real host device inventory through the gate.
   Engine-available rows (conditional on `Bun.WebView` existing): lane
   provisioning and admitted navigation against the proof's own loopback
   Adea-owned service, admitHop-gated redirect chains (admitted per hop, and
   refused mid-flight onto an unowned loopback port), screenshot publication
   with provider-admitted provenance, frame publication through a real minted
   `browser-frames-v1` grant attached before the view exists, and crash →
   typed recovery (an admitted-but-dead owned port yields `crash_loop` and the
   same lane recovers to ready by navigating again). The engine-seam row
   (runs on both eras, last) proves through `attachBrowserEngine(undefined)`
   that an admitted navigation without an attached engine is refused with
   typed `capability_unavailable` — the engine-less era contract — never
   faked.

The `bun test` wrappers in `apps/desktop/tests/` for the worktree and browser
proofs shell out to the same scripts and skip loudly when the bundle has not been built; the packaged
lane is the enforcement point. Run packaged test files one at a time in
fresh worktrees.

The fixture terminal renderer and its synthetic connect/observation callbacks
are development-only (`import.meta.env.DEV`). Both production client builds omit
that renderer. Local Vite journeys may load it lazily to test reconnect, keyboard
search and stable pane identity; those tests do not attach a native PTY. The web
production module gate rejects emitted fixture-terminal code.

No issue closes on fixture-only production integration. Unsupported platform
states remain deterministic fixtures, but the local packaged macOS path must
pass before M12 release. M12 also requires authorized fake
RuntimeConnection/revocation/scope-isolation fixtures against the shared remote
adapter. Production remote RuntimeConnection certification is explicitly owned
by M14 and is not a hidden M12 acceptance criterion.

Real-process lane contract (packaged macOS smokes): `bun test` executes every
test file on one shared process thread, so a synchronous stall in any file
silences the whole runner at apparent zero CPU — the last printed file header
(often the real-PTY smoke) is not evidence of where a run is stuck. Every
real-process lane therefore owns its own truth: deadline-based readiness
polls (never fixed attempt counts sized for an idle machine), a per-test
budget with headroom over the sum of its inner bounds, drained child pipes,
and teardown that escalates SIGTERM to SIGKILL on observed exit so no
evidence lane can leak a Core orphan or hang the shared runner. Fixture
helpers that shell out synchronously (`git` in the worktree fixtures) pass an
explicit spawn timeout for the same reason.

## Spec changes

Post-baseline contract changes are recorded here so issue mirrors and audits
can distinguish intentional spec evolution from drift:

- **2026-12-18: Portable handoffs are budgeted in bytes and do not nest
  (adea#399, control-plane#215).** The handoff budget and every section's
  cost are UTF-8 bytes, and the history fills only what the header, the new
  prompt and the widest list of what was left out leave of the 64 KiB
  `initialPrompt` bound, so CJK history into a large-context target and a long
  new prompt are no longer refused; only a new prompt that cannot fit is.
  One-line harness commands fill no objective or instruction slot, slash
  commands in carried text are quoted with a word joiner, the objective and
  instructions are not repeated in the recent turns, clipping keeps surrogate
  pairs whole, and an earlier handoff prompt in the history is unwrapped to
  its objective and request (left out: `inherited_handoff`). Adapted from T3
  Code (see `NOTICE`). Pinned by
  `packages/dev-view/tests/chat-portable-handoff.test.ts`.
- **2026-12-18 — The person typing owns a terminal; a session is named for
  the harness it was launched as; Compare starts the model its picker shows;
  launch, input ownership and foreground lines in the app log (adea#402,
  adea#404).** A write stream displaced by another pane's writer takes the
  terminal back when a chunk it carries is the person's input (anything but
  the terminal's own reports: focus in/out, cursor-position, status, device
  attribute, mode and window reports, OSC and DCS answers), so a pop-out whose
  stream outlived its window no longer keeps the main window's paste and Chat
  from the program. A prompt delivery or browser takeover holding the terminal
  is never cut into. A session's pane header and tab are named for its live
  run's harness (the run's `agentProfile.displayName`) when nothing its
  terminal runs names one, so a Claude Code session on the stream-json lane
  reads Claude Code, not Terminal. Compare starts each candidate with the
  model its picker shows, read back from the picker at Start. The host writes
  to the app log (`logs/shell.log`): `dev harness: launch … lane= … model=`
  for every harness launch, `dev harness: claude stream-json start … args=`
  with Claude's flags (the inline MCP config elided), `dev terminal: input
  owner claimed|reclaimed|taken back`, `input claim refused`, `typed input
  dropped`, `input stream closed … released|did not hold the terminal`,
  `dev terminal: foreground … program=`, and `desktop shell: pop-out window …
  closed; ended N stream(s), revoked M channel(s)`. Pinned by
  `apps/desktop/tests/compare-candidate-model.test.ts`,
  `apps/desktop/tests/terminal-channel.test.ts`,
  `packages/dev-view/tests/chat-comparison-dialog.test.tsx` and
  `packages/dev-view/tests/session-tab-structured-harness.test.tsx`.
- **2026-12-18 — A displaced terminal writer keeps its stream; a closed
  pop-out's streams end; Sleep and the agent's name follow the session; Compare
  follows its candidates (adea#394, adea#399, adea#402, adea#404).** A write
  stream whose input another owner holds drops its chunks before the PTY and
  stays open, instead of being ended: a pane writes on its own while another
  owns the terminal (a focus report, an answer to a cursor query), and the
  client takes a `stale_generation` close as final, so after a pop-out window
  closed the main window's terminal and Chat could not type until a reload.
  Closing a pop-out window ends the streams its pages attached before its
  channels are revoked. A session row's or tab's menu reads the session list
  again while it says nothing was asked in the session, since the host records
  the first prompt (`hasActivity`) without telling the page. A terminal pane
  names the host's harness while its shell is still at the prompt the harness
  was typed at, whatever Core names in front. Compare's dialogs open over a
  chat that reads its agent's screen, and an open comparison reads its
  candidates again every 3 s while one is starting, working or waiting for
  approval. Pinned by `apps/desktop/tests/terminal-channel.test.ts`,
  `apps/desktop/tests/shell-channel.test.ts`,
  `packages/dev-view/tests/sidebar-sleep-menu.test.tsx`,
  `packages/dev-view/tests/terminal-pane-foreground-agent.test.tsx`,
  `packages/dev-view/tests/chat-agent-actions.test.tsx` and
  `packages/dev-view/tests/chat-comparison-dialog.test.tsx`.
- **2026-12-18 — Sleep follows the agent, woken chats keep their history,
  a displaced terminal writer recovers (adea#394, adea#395).** A session row's
  or tab's menu reads the harness runs again when it opens, so Sleep follows the
  agent's turn as it is now rather than the run list read when the session list
  last changed. A conversation a terminal launch reopens (wake, Continue in CLI,
  a native resume) records the harness log's earlier turns, at most its last
  4 MiB, as the new generation's native history: they move no run state and
  reach no turn hook. A terminal write stream whose input ownership was taken by
  a writer that has since let go (a closed pop-out window, a typed prompt or
  review note) owns the terminal again on its next input instead of being ended;
  one displaced by a live writer stays inert. Send review says how every attempt
  ended, bounds each queue command at 15 s and never returns silently. Pinned by
  `apps/desktop/tests/terminal-channel.test.ts`,
  `apps/desktop/tests/harness-native-transcript.test.ts`,
  `packages/dev-view/tests/sidebar-sleep-menu.test.tsx`,
  `packages/dev-view/tests/source-control-review-pane.test.tsx`,
  `packages/dev-view/tests/source-control-review-notes.test.ts` and
  `packages/workspace-nav/tests/unit/nav-leaf-tree-live.test.tsx`.
- **2026-12-18 — Handoffs reach terminal harnesses; candidates ask for
  approval (adea#399, adea#402).** A terminal launch's `initialPrompt` is
  passed on the harness's command line where its CLI takes one (`turn.user_input`
  transport `launch_argv`); Claude Code's structured lane holds tool approvals
  for the person (`--permission-prompt-tool stdio`) instead of refusing them;
  the handoff carries each turn's reply, never its stop reason. Pinned by
  `apps/desktop/tests/dev-runtime-harness-pty-spawn.test.ts`,
  `apps/desktop/tests/claude-stream-driver.test.ts`,
  `packages/dev-view/tests/chat-portable-handoff.test.ts` and
  `packages/dev-view/tests/chat-agent-actions.test.tsx`.
- **2026-12-15 — Switch agent, Fork from turn and Compare agents (adea#399,
  adea#402).** Dev view chat composes existing operations into a reviewed
  native resume or bounded portable context handoff, a fork from a finished
  turn, and 2–3 candidate comparisons in isolated worktrees at one exact
  commit, journaled on the device ("Switch agent, Fork from turn and Compare
  agents"). No operation, host state or wire contract changes. Pinned by
  `packages/dev-view/tests/chat-portable-handoff.test.ts`,
  `packages/dev-view/tests/chat-agent-switch.test.ts`,
  `packages/dev-view/tests/chat-comparison.test.ts` and
  `packages/dev-view/tests/chat-agent-actions.test.tsx`.
- **2026-12-15 — Session sleep and session groups (adea#394, adea#397).**
  `dev.session.sleep` and `dev.session.wake` let an idle terminal agent's
  terminal be ended and its conversation reopened on open, with the host
  rechecking the exact generation, run id and run version in the same tick as
  the commit; `RuntimeSession.sleep` records it. `dev.sessionGroup.list`,
  `put` and `delete` keep person-made groups of sessions across projects and
  paired machines in the authority record (`sessionGroups`). See "Session sleep
  and wake" and "Session groups". Pinned by
  `apps/desktop/tests/session-sleep.test.ts`,
  `apps/desktop/tests/session-groups.test.ts`,
  `packages/dev-view/tests/sleep-planner.test.ts` and
  `packages/dev-view/tests/session-groups-model.test.ts`.
- **2026-11-18 — Harnesses install with their own installers; no managed Pi.**
  `dev.harness.managedPiStatus` and `dev.harness.managedPiInstall` are removed
  with the bundled, pinned Pi CLI and its packaged manifest component. Pi is an
  ordinary user install like Claude Code and Codex. `dev.harness.install` and
  `dev.harness.installStatus` run a harness's own official installer and report
  it until discovery finds it ("Harness installs"). The root default is the
  person's own enabled Pi, and the no-harness remediation is
  `dev.harness.install`. Pinned by
  `apps/desktop/tests/dev-runtime-harness-launch.test.ts` and
  `packages/types/tests/harness-catalog.test.ts`.
- **2026-11-01 — SSH machines.** Seven `dev.machine.*` operations (`list`,
  `scanHostKeys`, `trustHostKey`, `add`, `reconnect`, `rename`, `remove`) let a
  runtime node reach ssh machines through Herdr Core. Nine more
  (`roots`, `rootAdd`, `rootRemove`, `fileList`, `fileRead`, `fileWrite`,
  `gitStatus`, `gitDiff`, `terminalCreate`) reach remote files, git and
  terminals only under person-approved roots. Host keys are approved by
  a person and stored in an Adea-owned known_hosts; Core's ssh is strict and
  never prompts; installing Core on a machine is an explicit flag. See "SSH
  machines".
- **2026-11-01 — Terminals run on Herdr Core.** Herdr Core (pinned release,
  bundled in the app) is the sole terminal backend. The Bun PTY adapter, the
  detached terminal sidecar and its socket protocol and adoption, the memory
  ring, durable checkpoints and retention, the shell-integration wrapper, and
  the sidecar boot plan were removed with no compatibility layer; git history
  is the recovery path. "Terminal protocol" is rewritten as the Core contract
  (see "Terminal backend: Herdr Core"): terminals are bound to Adea scope by
  Core labels and re-found after an app restart by their own scope only;
  generation changes when Core gives a terminal a different program; reads
  start from Core's first paint and cannot resume from a cursor; credentials
  reach harnesses through an owner-only pipe because Core persists a
  terminal's `env`. `dev.terminal.checkpoint` and `dev.terminal.historyDelete`
  were removed from the contract. Entries below that mention the sidecar, the ring, or
  checkpoints describe the system as it was when they were written.
- **2026-10-31 — Agent view and the Dev session surface.** Chat view is
  Agent view: its sidebar and Virtual's list only conversations (Octy first)
  and their right sidebar is the conversation's Threads. Projects, worktrees
  and the developer utilities live in Dev only. Dev opens each session as a
  terminal or a chat (Settings › Agents › Session UI, flipped per session from
  the toolbar). The desktop first-run Chat entry, the Dev sidebar's global
  sections and the shared archive footer are removed.
- **2026-10-06 — shared workspace sidebar in the Dev view (ADR 0011, PR 10b).**
  `DevSidebarShell`/`DevSidebarNavigation` are replaced by the shared
  `WorkspaceNav` (`dev` adapter): cloud projects joined with local bindings by
  id, checkout and worktree leaves from `dev.worktree.list`, observed leaf
  status, batched visible-row diff counts, desktop run counts on collapsed
  workspaces, and the worktree/project menus above. The landmark is
  "Workspace navigation". No Dev Runtime operation changed. See "Shared
  workspace sidebar (ADR 0011)".
- **2026-10-06 — workspace connections (ADR 0012).** Added
  `dev.connections.get`/`setGitHosting`/`setHarnessAccount` and
  `dev.harness.accountProfiles.list`/`create`/`delete` (total operations
  221, from 215), the `WorkspaceConnections`/`HarnessAccountProfile` DTOs, the `null`
  literal in the body grammar, the per-scope binding partition and the
  device-wide profile store with its reverse index, credential resolution for
  git/gh/glab children and harness launches, the sidecar launch-credential
  allowlist (protocol 1.1), and Workspace settings › Connections. New
  "Workspace connections" section.

- **2026-10-06 — remote-only projects (ADR 0011, PR 15).** `dev.project.clone`
  gains a mode: its body becomes `{ projectId, mode?: 'checkout' | 'managed',
  remote: RedactedRemoteInput, credentialRefId?, destinationBookmarkId?,
  defaultBaseRef?: string(1..256) }`. `checkout` (the default) is #1061's
  authorized-destination working copy, unchanged for existing callers except
  that `destinationBookmarkId` is now required by the mode rather than the
  grammar; `managed` places a bare clone under the owner-only app-data
  managed root with no primary record. `Repo` gains the optional
  `layout: 'bare_managed'` fact, and `ProjectRepoBinding` becomes a union
  whose managed arm carries `layout` and no `rootBookmarkId`. Both modes
  share one hardened transport policy: production refuses `file://` and
  local remotes (a test-only `allowLocalCloneRemotes` composition flag admits
  fixtures), every network child runs batch-mode SSH with no prompts, and
  cleanup waits for the reaped git child. Bare repositories stay refused
  except a proven managed clone; see "Clone sources (`dev.project.clone`)"
  and "Remote-only projects (managed bare clone)". The operation total is
  unchanged (215).
- **2026-10-05 — workspace accordion in Chat and Virtual (ADR 0011, PR 10).**
  The Chat/Virtual contextual sidebar becomes the shared `@adea-ai/workspace-nav`
  accordion (`WorkspaceNavSidebar`); the rail's workspace switcher is removed
  and its header is a static mark; the active workspace's accent overrides the
  appearance accent while active. No Dev Runtime operation changed; the Dev
  sidebar shell is replaced in a later change.
- **2026-10-06 — project groups removed; v2 project bindings (ADR 0011).**
  Removed `dev.group.list`/`reorder`/`create`/`update`/`delete` and
  `dev.project.reorder`, the `Group`/`GroupMutableFields` DTOs, and the
  `group` resource kind; added `dev.project.unbind` (total operations 215, from 220).
  `dev.project.create`/`import`/`clone` take the client-supplied cloud
  `projectId` instead of `name`/`groupIds`, `ProjectMutableFields` drops
  `name`/`groupIds`, and `Project` carries no name or groups. The register's
  authority record is schema v2 (`ProjectBinding` keyed by the cloud project
  id) in `authority-v2-<sha256(scope)>.sqlite3`; v1 files are left unread on
  disk with no migration (owner decision). The client projection is flat and
  names come from the host (`projectNames`). The clone-URL import kind binds
  its clone to the body's `projectId` through the same import path, labels
  the minted bookmark with the repository name, and re-checks the id after
  the clone completes. See "Durable project/session authority (desktop
  host)".

- **2026-10-06 — source control search in the title slot.** The Source
  control view portals its pull-request search into the top bar's title slot,
  center aligned in place of the plain workspace-name title; the sync state
  and sync control stay in the leading actions group, and hosts without a
  title mount (the test harness) keep the search in the toolbar group. The
  title-slot paragraph above moves with the behavior.

- **2026-10-05 — ADR 0012: workspace memory.** Launch step 7 now compiles
  the session workspace's active memory entries into a bounded (16 KiB) preamble
  delivered ahead of the initial prompt over the same ordered channel, with a
  typed `memory_truncated` run diagnostic (`HarnessRun.diagnostics`) and host
  fact on overflow. Added `dev.memory.propose` (total operations 217) and its
  `dev.memory.propose` capability for pending agent proposals, the
  `MemoryProposalReceipt` reply, and the "Workspace memory preamble" section.
  Pinned by `apps/desktop/tests/workspace-memory-launch.test.ts`,
  `apps/desktop/tests/workspace-memory-store.test.ts`, and
  `packages/types/tests/dev-runtime-harness.test.ts`.

- **2026-10-03 — source control app: GitLab.** Added the 29-operation
  `dev.gitlab.*` mirror of the source control contract (total operations 215) with `dev.gitlab.read`/`dev.gitlab.write`, the `glab`-backed host
  provider, and `gl:<path>!<iid>` review request ids (provider literals now
  `github | gitlab`). New "GitLab provider (source control app)" section; the
  client section gained per-provider routing, accounts and capabilities.
  Pinned by `apps/desktop/tests/dev-runtime-gitlab-provider.test.ts`,
  `packages/types/tests/dev-runtime-github.test.ts`, and the opt-in
  `apps/desktop/tests/live/gitlab-collaboration-live-read.ts`.

- **2026-10-03 — source control app: pull request collaboration.** Added 20
  `dev.github` operations (total operations 186): the inbox and detail read
  models, timeline, commits, changed files, check logs, label/assignee/branch
  pickers, compare, comments, thread reply and resolution, reviewer/assignee/
  label edits, review submission bound to the head SHA, re-running failed
  jobs, and the `autoMerge` and server-side `syncBranch` plan/commit pairs.
  `checks` gained an optional `sha` and `GitHubCheck.title`; `mergePlan`
  gained `deleteBranch` with `GitHubPullRequest.headBranchDeleted`; and the
  `updatePlan` patch gained `state` plus two-way draft conversion. New
  "Pull request collaboration (source control app)" section. Pinned by
  `apps/desktop/tests/dev-runtime-github-collaboration.test.ts` and
  `packages/types/tests/dev-runtime-github.test.ts`; the opt-in, read-only
  `apps/desktop/tests/live/github-collaboration-live-read.ts` runs every read
  against a real repository through the production `gh` transport.

- **2026-09-22 — #424: on-device usage adapters and provable cleanup facts.**
  The `usage` surface stopped being truthful-empty where the runtime can prove
  a number: on-device adapters serve harness session counts and wall-clock
  durations from the registrar's durable run history and terminal
  durable-history bytes from the sealed checkpoint segments (source
  `harness_protocol`, confidence `measured`, declared 60-second freshness,
  bounded reads — no shell, no network, no spawning). Provider-billed usage
  has no reviewed endpoint and stays a typed `capability_unavailable` row;
  file-stream bytes stay typed-unavailable until a durable transfer journal
  exists. Cleanup facts became provable-or-absent: the worktree facts seam
  joins durable records to live read-only observations — `pr_merged` (with
  source) from the GitHub provider's durable merge journal verified against
  the remote ref, `active_owned_resources` from the composed owned-resource
  census observed asynchronously, plus git clean/pushed, leases, and
  `archived_seconds` — and the cleanup-policy authority awaits either facts
  shape, failing closed on unknown worktrees and unobservable facts. Pinned by
  `apps/desktop/tests/dev-runtime-resources.test.ts`.
- **2026-09-22 — M10 #33 vault metadata migration.** Credential references now
  migrate from the retained `dev-runtime/vault/credentials.json` envelope into
  the reviewed WAL/full-sync `credentials.sqlite3` store. Strict metadata
  decoding refuses secret-shaped fields, scope-invalid records, duplicate IDs,
  and malformed versions before persistence; migration rollback, restart
  recovery, SQLite loss, corrupt-payload retention, and the downgrade-visible
  revocation tombstone are pinned by `apps/desktop/tests/dev-runtime-vault.test.ts`.
  The Bun.secrets and legacy OS-keychain key adapter remains unchanged.
- **2026-09-21 — #185: live supervision events under a crash-storm bound,
  and the managed Pi as a truthful-absence manifest component.** Two
  follow-ups to the packaged supervision wiring. (1) The supervision
  engine's exit/unhealthy observations now surface as a LIVE typed shell
  event (`supervision.componentEvent`, the same bus path
  `git.statusInvalidated` rides): crash (`exit`, `expected: false`),
  restart (`start` with `start`/`restart`/`auto-restart` cause), operator
  and upgrade stops, unresponsive recycles (`unhealthy`), unadoptable
  persisted launches, and `crash_loop` verdicts are observable without
  polling ("Local stack supervision"). Payloads are engine-authored and
  secret-free; the live surface is bounded per component and kind (5 per
  sliding 60 seconds) — events beyond the cap are coalesced into a
  `suppressed` counter carried by the kind's next emitted event, while the
  durable journal and audit ring record everything unbounded. The numbers
  align with the 5-failures/10-minutes restart policy, so an engine-native
  crash storm is never coalesced and anything faster than the policy cannot
  flood the stream. The composition attaches the engine's sink to the shell
  event bus after every recomposition, before the boot steps run. (2) The
  managed Pi registers as a packaged manifest component: the manifest schema
  gains an additive `installKind` (`bundled` — bundle-relative label, strict
  boot-time resolution, unchanged for existing components; `managed-data-dir`
  — data-dir-relative label under the owner-only data root, resolved with
  truthful-absence semantics), the managed Pi entry carries the driver's
  build-time pin (pinned version + archive digest, process health probe,
  phase 1, no adoption protocol, optional), and before the first ensure the
  component is truthfully absent — typed absence, `spawn_failed` starts that
  never burn the crash-loop budget, and drift surfaced as a digest mismatch
  the driver heals ("The managed Pi installation lifecycle"). The ownership
  boundary is unchanged: the driver installs, the engine observes/starts per
  policy and never installs. Pinned by
  `apps/desktop/tests/supervision-supervisor.test.ts` (emission + bound),
  `apps/desktop/tests/supervision-manifest.test.ts` (install-kind decode),
  `apps/desktop/tests/dev-runtime-managed-pi.test.ts` (registration,
  truthful absence, digest-match and drift resolutions, containment), and
  the packaged supervision smoke's proofs 5–6.

- **2026-09-21 — M12: in-process command dispatch (`dispatchLocal`) and
  renderer push consumption of git status invalidations.** Two closures of the
  watcher slice's handoffs, with no new registry operations (the 163 stand) and
  no wire or limits change. (1) The channel authority gained an in-process
  dispatch seam, `authority.dispatchLocal` ("Command envelope and
  authorization"): trusted shell code dispatches a fully-formed `DevCommand`
  through the same terminal steps the socket path runs — the exact
  `decodeDevCommand` structural decoder, the freshness/expiry window, scope
  admission via `authorizeCommand` (no channel identity on this lane),
  capability derivation, registered-provider invocation, and the shared
  `DevReply`/audit/refusal machinery — gated by a module-private
  `INTERNAL_DISPATCH_MARKER` whose absence or mismatch throws
  `channel_unauthenticated` before the command is examined (fail closed). The
  marker replaces only the proofs an internal caller satisfies structurally —
  trusted origin, channel credential/identity proof, and replay — because the
  envelope is authored in-process and holds no client-supplied bytes; resource
  binding and the generation fence stay with the provider exactly as for an
  external caller, and the lane's audit records carry no channel fields, making
  internal dispatches distinguishable in the audit trail. The git watcher
  lane's `readStatus` seam now dispatches the registered `dev.git.status`
  provider through this seam instead of calling the handler directly (the
  one-place upgrade the registrar's comment promised); watcher refreshes leave
  channel-less `command_accepted` audit records, and a lost race still
  resolves to an honestly empty cache. (2) The desktop `DevRuntimeService`
  gained an optional `events()` subscription surface ("Watcher-driven status
  invalidation"): typed, capability-checked (subscribe only on a granted
  `dev.git.read` snapshot — fail closed), generation-fenced delivery of
  `git.statusInvalidated` over the gateway's existing signed event stream via
  the bridge's existing `listen` seam (the frozen bridge contract is not
  widened). SSE payloads are structurally validated before delivery — a
  malformed frame is dropped, never trusted. The source-control pane's status
  cache and the files pane's marker cache consume pushes through one shared
  pure predicate (`pushInvalidationDecision`): same-generation
  `tree_changed`/`degraded` invalidates and repopulates through the
  capability-checked pull, a moved generation re-resolves the context, and
  other worktrees' events plus `refreshed`/`stopped` bookkeeping are ignored.
  Push never carries status bytes: with no event surface (web non-desktop
  runtime, or a bridge predating `listen`) panes keep generation-fenced pull
  unchanged. Pinned by `apps/desktop/tests/dev-runtime-dispatch-local.test.ts`
  (the seam contract plus socket-path parity),
  `apps/desktop/tests/dev-runtime-git-watcher-dispatch.test.ts` (the watcher
  read rides the gate, audited channel-less),
  `apps/web/test/desktop-event-surface.test.ts` (the renderer surface), and
  the extended `packages/dev-view/tests/status-cache.test.ts`.

- **2026-09-21 — #399 residue: the stream inbound validator is reconciled per
  direction (write frames carry byte offsets, not counters).** The generic
  inbound validator (`createStreamInbound`) required client sequences strictly
  above the grant's `fromSequence`, which is correct for sequence-counter
  frames but wrong for the write direction, whose frames carry byte-offset
  sequences — the first `file-bytes-v1` chunk legitimately equals
  `fromSequence` (`'0'`), so every WebSocket write attach would have been
  refused on its first frame (never fired in production: nothing attached via
  WebSocket; the relay had deferred offset contiguity to the provider). The
  validator is now grant-direction-aware on sequencing: `read` grants accept
  only client credit (`ack`) exactly as before — byte-for-byte unchanged —
  while `write` grants enforce byte-offset contiguity on byte-bearing `input`
  frames (first chunk exactly at `fromSequence`, every later chunk exactly at
  the running offset end = previous offset + bytes length; gaps, replays, and
  overlaps all close typed `incompatible`) and keep strictly increasing event
  sequences on byte-less `gesture`/`resize` frames that never fall behind
  bytes already consumed. Direction, generation fencing, and frame-bound
  checks are unchanged. The shell-side stream relay applies the shared
  discipline verbatim again (the write-direction deferral is gone); its relay
  legs (JSON/base64, ≤ 64 KiB frames, ≤ 128 KiB decode bound) are unchanged,
  and the provider's byte-exact atomic-write guarantees stand on top. Gateway
  consumers audited under the new write rule: the full-duplex WebSocket path
  has no production write attach today (file streams ride the relay; the
  terminal pane renders a placeholder; `browser-frames-v1`/`device-frames-v1`
  registers an unavailable stream), the `desktop-frames-v1` computer-use write
  path re-derives admission provider-side and now additionally requires
  byte-offset sequences from any future client, and read-direction behavior
  is identical. Pinned by the extended `shell-channel.test.ts` validator
  cases (first chunk at `fromSequence` passes; gapped, replayed, and
  overlapping offsets close typed) and the new `file-stream-relay.test.ts`
  offset-discipline case. No wire, registry, or limits change (the 163
  operations stand).

- **2026-09-21 — #31: the managed Pi installation lifecycle is real (zero
  manual Pi installation).** The managed Pi driver's archive resolution is no
  longer a test-only seam: the production chain is "installed at the pin →
  bundled archive (packaged app dir) → data-dir cache → one bounded fetch of
  a build-time pinned URL" ("The managed Pi installation lifecycle"). The URL
  embeds the exact pinned version (never a "latest" lookup) and is published
  together with the version and archive digest; downloads are hard-capped,
  deadline-bounded, and cached only after digest verification. The failure
  matrix is typed end to end (`capability_unavailable`, `unavailable`,
  `remote_unavailable`, `timeout`, `limit_exceeded`, `corrupt_state`,
  `incompatible`), including version drift: a `ready` record cache-hits only
  when the on-disk manifest still declares the pin, a drifted installation
  heals by reinstall, and a failed heal revokes the ready claim with a typed
  `incompatible` naming the drift. The fetch path carries a Bun
  runtime-version guard (adea#490) refusing older/unknown runtimes while
  local sources still install. Ensures are single-flight, and the composition
  gained an explicit `managedPiAutoInstall` opt-in boot warm (fire-and-forget,
  never run for scripted drivers) plus a `managedPiArchiveResolver` override
  for the default driver. No new registry operations (163 stand); the
  ownership boundary is unchanged — the driver installs/launches nothing but
  the pinned runtime and owns no decision-layer behavior. Pinned by
  `apps/desktop/tests/dev-runtime-managed-pi.test.ts`.
- **2026-09-21 — #185/#396 residues: boot reconcile adoption, the shell
  terminal lane's packaged sidecar, and the below-ring bridge replay.** The
  packaged shell entry now reconciles at boot ("Local stack supervision"):
  after the composition holds the engine, the durable launch journal is
  reconciled — a sidecar launch persisted by a previous app run is adopted
  through the full ownership re-proof (PID start identity + executable
  identity + observable group; never clobbering a launch the engine owns)
  or journaled as an unadoptable expected exit; a boot without an engine
  reconciles nothing, and the boot step reports outcomes from durable facts
  only (the engine's adoption audit joined against the journal), never
  throwing. The shell's terminal lane adopts its sidecar through one typed
  seam ("Sidecar adoption"): a packaged boot's spawn belongs to the
  supervision engine (the packaged adapter command — bundled Bun runtime +
  bundled entry — so the journal records it) and the adoption verdict is
  the engine's `evaluateAdoption`; a dev run keeps the dev fallback
  (source-tree entry); a packaged boot never falls back to a dev spawn.
  The packaged manifest's sidecar registration protocol is corrected to the
  wire constant `adea-terminal-sidecar` (it declared a name the sidecar
  never registers with, which would make the engine's name-and-major
  verdict refuse the real endpoint protocol); the supervision smoke's dev
  manifest is corrected the same way. The packaged terminal replay lane now
  proves the below-ring durable-bridge replay end to end ("`test:packaged`",
  terminal replay): a sinceSeq-0 attach beyond the 4 MiB ring is served by
  the durable bridge plus the whole live ring exactly once in order and
  byte-faithful, and a seeded, bounded retention-GC eviction
  (`evictOldestSealedSegments`) turns the same attach into the
  deterministic resync anchor on every retry with zero data frames — never
  a partial replay; the former "known transport boundary / documented
  handoff" note is closed. Supervision smoke timing: the smoke's engine
  construction now injects the clock and probe delay explicitly (the
  #185 timer-flake policy — grace windows measured on the injected clock in
  bounded probe ticks, never the engine's `setTimeout` default). No
  supervision state-machine semantics changed; no new registry operations.
  "Local stack supervision", "Sidecar adoption", and the packaged-lane
  terminal-replay item updated; pinned by
  `apps/desktop/tests/supervision-boot-reconcile.test.ts` and the extended
  `packaged-terminal-smoke` checks.
- **2026-09-21 — M12: the watcher-driven status invalidation lane is
  constructed in production, and the Dev View caches follow its honesty
  contract.** The git registrar now composes the previously unconstructed
  watcher module: one bounded watcher per ready worktree, reconciled on the
  git dispatch path against the live worktree record (created on the first
  ready sighting, `refence`d when the live generation moves, stopped and
  discarded when the record disappears or stops being ready — lifetime bound
  to the worktree's live/generation state, no polling, no second lifecycle
  authority). Production seams are the module defaults: recursive `fs.watch`
  through the deprecation-safe handle factory and the `setTimeout` coalesce
  scheduler, with one refresh gate (4) shared by a host's watchers; a
  platform that cannot watch degrades exactly once to the typed
  `mode: 'degraded'` snapshot and never refuses a command. The injected
  `readStatus` dispatches the REGISTERED `dev.git.status` provider with a
  full command envelope pinned to the live generation — the public path,
  never a private shortcut — so every admission proof re-runs as for an
  external caller and a lost race resolves to an honestly empty cache.
  Tree-moving mutations invalidate through the manual lane. Watcher events
  publish on the shell event bus as `git.statusInvalidated` (secret-free;
  the gateway's authenticated SSE stream carries them). Renderer-side, the
  source-control pane's status cache and the files pane's marker cache
  become generation-fenced client caches: invalidation and failed refreshes
  turn them UNDEFINED — never stale-fresh — a moved worktree generation
  refences them, and only a successful capability-checked dispatch
  repopulates them. No wire, registry, or limits change (the 163 operations
  and the watcher/status limits row stand). Pinned by the extended
  `apps/desktop/tests/git-status-watcher.test.ts` and the new
  `packages/dev-view/tests/status-cache.test.ts`.
- **2026-09-21 — #399 residue: the desktop client attach for `file-bytes-v1`.**
  `DevRuntimeService.streams()` is now production-bound on the desktop: the
  injected bridge signs stream-attach proofs inside its closure (the channel
  secret never leaves it), and a shell-side stream relay composed in the shell
  entry consumes the grant through the authority's real `attachStream`,
  applies the gateway's inbound frame discipline, and drives the real
  `file-bytes-v1` provider byte-halves over an in-memory session on the page's
  own channel — no second WebSocket exists (the bootstrap is consumed once per
  page, handshakes mint new channels, and grants are caller-channel-bound).
  Frames ride the signed event/invoke paths (base64 within the frame bound,
  strict send-order delivery); stream-backed open/save activate only when the
  bridge seam binds, and refused binds surface typed
  `capability_unavailable`. Residual (reconciled later the same day, see the
  wire-validator entry): the generic inbound validator's strictly-increasing
  client-sequence rule conflicted with the write
  direction's byte-offset sequences (first chunk equals `fromSequence`); the
  relay kept the validator's direction/generation/frame-bound checks and
  deferred offset contiguity to the provider until the validator was
  reconciled.
  No new registry operations (the 163 from the hunk-staging delta stand).
- **2026-09-21 — #399/#396 residues: checkpoint retention/GC and
  watcher-driven status invalidation.** Terminal durable history is now
  bounded by an explicit GC policy enforced at durable-write time
  ("Checkpoint retention and GC"): the spec's 256 MiB/session and
  2 GiB/workspace byte budgets plus a new named 4,096 sealed
  segments/session count cap; eviction is strictly oldest-sealed-first with
  the newest surviving segment kept, so the sealed chain stays contiguous
  from its oldest survivor forward and any pruned span resolves through the
  unchanged deterministic-resync anchor — never a partial replay. A live
  replay window is protected: the sidecar reserves the bridge span from
  `sinceSeq` for the duration of a durable bridge replay, a reserved
  segment (and everything newer) is never evicted, and a fully protected
  scope stays over budget truthfully. Deletion is atomic per segment
  (containment re-proof, same-directory tombstone rename, unlink; crashed
  tombstones are swept); quarantined bytes are never GC'd. The scope pass
  evicts the oldest eligible session whole after retention protection
  (active writer and live floors ineligible). Alongside it, the git status lane
  gained its watcher-driven invalidation contract ("Watcher-driven status
  invalidation"): one bounded recursive watcher per ready worktree root
  (deprecation-safe handle factory, one-time degrade to a ≤60-second
  demand-driven stat fingerprint), 250 ms burst coalescing into one
  invalidation and at most one refresh, refresh concurrency 4 through a
  shared gate with per-watcher in-flight dedupe, and generation-fenced
  cache/events/in-flight reads — the git provider is untouched (status
  flows through an injected `readStatus` seam). Limits registry terminal
  row updated with the sealed-segment cap; the watcher/status row is now
  implemented for this lane.
- **2026-09-21 — #399 residues: hunk-level staging and files-pane quick-open.**
  Added `dev.git.hunkStagingPlan`/`dev.git.hunkStagingCommit` (total operations
  163). The plan carries structured `DiffHunk` selections (≤ 200) and a
  `stage`/`unstage` direction; the provider never trusts client patch text —
  it re-runs the authoritative diff over the exact `git apply --cached`
  pre-image, locates every selected hunk by path plus `@@` header quadruple,
  and slices git's own output verbatim into the plan's patch (missing hunks
  are `stale_version`). The commit re-proves the worktree generation and the
  index fingerprint (`stale_generation`/`stale_version`), then applies the
  stored patch offline via fixed argv (`git apply --cached [--reverse]
  --whitespace=nowarn`) with the patch on stdin; application failure is typed
  `invalid_state`, commits are single-use and reply with the re-read
  `GitStatus`. The source-control pane grows per-hunk stage/unstage buttons on
  its diff view (client-side splitting is the tested pure `splitFileHunks`
  model), additive to file-level stage/unstage. The files pane grows
  quick-open: a keyboard-first picker (Ctrl/Cmd+P or toolbar) over the paths
  loaded into the tree, fuzzy-ranked with bounded results (20), opening files
  through the existing identity-pinned open path. Fuzzy-over-loaded-paths is
  the accepted v1; a prebuilt whole-worktree index is an explicitly deferred
  future slice. Registry regenerated (163).
- **2026-09-21 — the shipped shell loads the packaged component manifest
  (#185 one-supervisor wiring).** The last #185 code gap: the production
  shell entry (`apps/desktop/shell/src/bun/index.ts`) never fed the
  composition root's `componentManifest` seam, so the shipped shell kept
  truthful-empty resource listings and never constructed the supervision
  engine. The entry now loads the manifest at boot — it locates the `.app`
  it runs from (`Contents/Resources/app` → bundle root) and resolves the
  component manifest through the packaging lane's strict install-location
  resolution (`loadPackagedManifestForEntry` in
  `apps/desktop/shell/scripts/packaged-install.ts`), the same resolution the
  packaged supervision smoke's proof 0 exercises. A repo dev run (no bundle)
  and a found bundle whose resolution or strict decode fails (missing or
  non-artifact install entries) load nothing: the shell logs the typed
  reason and boots the truthful no-supervision composition — truthful-empty
  listings, `capability_unavailable` stops — never fabricated state. The
  packaged supervision smoke's proof 0 now also asserts the entry loader
  resolves the same components and digests as the lane's own resolution, so
  the install-location proofs exercise the real composition path. No
  supervision state-machine semantics changed; no new registry operations.
  "Local stack supervision", "Host provider policy (M12 #424)", and the
  packaged-lane note updated; pinned by the three #185 wiring tests in
  `apps/desktop/tests/dev-runtime-composition.test.ts`.- **2026-09-20 — #399 residue: `file-bytes-v1` bulk stream, overwrite rename
  plan/commit, and recursive delete/copy plans.** Added six
  `dev.files.*Plan`/`*Commit` operations — `renameOverwrite` (pins BOTH the
  moving source and the colliding destination identity; the one sanctioned
  clobber), `deleteTree` (bounded dry-run enumeration: depth ≤ 64, ≤ 5,000
  items, per-item mtime/size facts, symlink/special-file refusal, explicit
  confirmation id), and `copyTree` (same enumeration plus a 256 MiB volume
  budget; destination must be free) — with `FileTreeMutationResult` as the
  commit reply DTO and `MutationPlan` as the plan reply. Plans expire after
  10 minutes, commits verify the plan digest and are single-use, and every
  commit re-proves the enumerated tree against the live lstat before
  touching anything (`plan_stale`/`file_changed` on drift). The desktop
  shell's files registrar additionally landed the `file-bytes-v1` gateway
  attach: `readStream`/`writeStream` mint single-use 60 s grants bound to the
  channel identity, the `workspace_root` resource generation, and the CAS
  file identity; attached reads pump 64 KiB `data` frames at byte-offset
  sequences with ≤ 1 MiB unacknowledged credit; attached writes accumulate
  generation-stamped chunks in an owner-only same-directory temp file and
  rename atomically only after length, digest, and identity re-proof —
  any mismatch discards the temp and reports `file_changed`. Bulk writes are
  byte-exact (`lf`/`crlf` policies are refused there with `invalid_state`);
  without a composed gateway the two stream operations stay
  typed-unavailable. Registry regenerated (total operations 161).
- **2026-09-20 — #400 deferred residues closed: the ACP lane prompt handoff
  and the harness-in-PTY spawn path.** The two residues the merged launch
  slice explicitly deferred. (1) The ACP lane's silent deferral becomes a
  typed handoff: `lane.deliverPrompt` (host-internal lane seam, no new
  operation; total operations unchanged at 155) receives the run/session-bound
  prompt, is generation-fenced and session-bound like every lane mutation,
  and either delivers through the lane's structured transport or refuses
  typed (`identity_mismatch`/`invalid_state`/`stale_generation`/`not_found`,
  or `capability_unavailable` for a driver without a delivery seam). An
  accepted handoff records one host `turn.user_input` provenance event
  (transport `acp`, connection identity, byte count, process identity);
  refusals record `capability.degraded`; both dedupe on `host:prompt:<runId>`;
  the host never touches the PTY input stream while a lane is live and never
  fabricates a harness turn event over the lane's tier. "Initial prompt
  delivery" updated; pinned by `dev-runtime-harness-prompt.test.ts` and the
  lane-level fence test in `dev-runtime-harness.test.ts`. (2) The
  harness-in-PTY spawn path: `dev.session.launchHarness` and
  `dev.session.launchDefault` accept an optional `attachTerminal` body flag,
  and the launch spawns the host-resolved installation executable (argv[0]
  alone) as the PTY child of a NEW session-bound terminal through the
  terminal runtime's `terminal.create` spawn patterns — BEFORE the run record
  and `run.starting` exist, so a failed spawn refuses typed `spawn_failed`
  with no fabricated run and an absent terminal runtime refuses
  `capability_unavailable`. The run DTO carries `terminalId`/
  `terminalGeneration` (additive, strict decoder updated; registry artifact
  regenerated), `run.starting` records transport `pty_process`, and later
  status derives ONLY from sidecar-OBSERVED terminations: first notice
  naming the bound terminal consumed, foreign terminals/generations inert,
  0 → completed, non-zero → failed, null (signalled) → disconnected (a
  signal is never an exit status), illegal edges demote to `disconnected`
  preserving the observed code, terminal states never overwritten, cancel
  signals nothing. New "Harness-in-PTY spawn (attachTerminal)" section; the
  Agents pane surfaces the binding additively ("in terminal" badge). Pinned
  by `dev-runtime-harness-pty-spawn.test.ts` (real in-process sidecar over
  the fake PTY plus a register-level rig with scripted exit subscription and
  injected clock).
- **2026-09-20 — repository registry providers and project archive/update
  (#398 follow-up).** The previously typed-unavailable `dev.repo.adopt`/
  `authorize`/`inspect`/`refresh` and `dev.project.update`/`archive`
  operations gained reachable production providers (total operations
  unchanged). The project/session register serves `dev.project.update` /
  `dev.project.archive`: mutable-field patches with group-membership
  consistency, archived-project freeze, and an archive flip that refuses
  while any session on the project is live; both bind the `project` resource
  at the record's version and publish `dev.project.updated`. A new durable
  repository registry (`dev-runtime/repos/registry.json`) serves the repo
  family over the import-minted `Project.repos` bindings: adopt re-proves
  kind/identity/containment under the authorized bookmark and records the
  canonical remote and default ref from local git config only; authorize
  binds a vault credential reference whose host must equal the remote's
  proven host; inspect computes read-only facts network-free; refresh probes
  the remote offline-safe (`git ls-remote origin HEAD`) and degrades the
  durable record to `stale`/`unavailable` typed truth. Strict
  `Repo`/`RepoInspection` decoders (plus the `dev.repo.list` page) installed;
  `dev.project.list`/`dev.project.get` reply decoders remain an explicit
  handoff for the project-registry slice. No acceptance criteria changed.

- **2026-09-20 — packaged macOS evidence lane (M12 packaged-evidence wave,
  #396/#397/#422/#185 re-closure evidence).** `test:packaged` now builds the
  bundled terminal sidecar component into the `.app`
  (`Contents/Resources/app/dev-runtime-sidecar/`) and runs the packaged proof
  suite against the real bundled layout, retaining one artifact per proof
  under `artifacts/packaged/`: install-location resolution with real artifact
  digests feeding the component manifest, the supervision proofs on the
  bundled layout, terminal durable-checkpoint replay across a host restart,
  worktree template materialization + digest-tamper refusal through the
  production registrar, and the browser/devices packaged matrix without a
  real engine (typed capability states; the engine lane stays named
  out-of-scope). Records the sidecar transport finding: Bun unix socket
  writes drop past the send buffer and the sidecar duplex never checks
  writability, so below-ring durable-bridge replay is blocked until the
  transport drains (`packaged-transport-defect-probe` retains the
  reproduction). No supervision or replay state-machine semantics changed.

- **2026-09-20 — #400 launch residues: initial prompt delivery, runtime-events
  e2e proof, pane mounts, and reset pinning.** `dev.session.launchHarness` and
  `dev.session.launchDefault` accept an optional bounded `initialPrompt`
  (1–64 KiB; total operations unchanged) delivered per launch step 7: guarded
  PTY input for PTY-backed launches (the terminal input authority's
  `prompt_delivery` single-writer takeover, per-chunk re-admission, one
  bounded submit, exactly-once per run via the idempotent-launch early return
  plus `host:prompt:<runId>` dedupe), explicit deferral to the ACP lane
  adapter while a live ACP lane owns the session, and canonical
  provenance-only `turn.user_input` (`workspace_private`) or
  `capability.degraded` events — never prompt content in the event log, never
  a launch failure from a delivery failure. New "Initial prompt delivery"
  section. The Agents pane mounts the harness status surface and the History
  pane the run-history rows (lazy-chunked, per "Runtime activity"). The
  reset-to-defaults contract (scope-wide vs per-project reset, version-0
  re-addressing, discovery/runs untouched) is documented and pinned.
- **2026-09-19 — supervised computer-use lanes (#472, planning slice).**
  Added the `dev.computeruse` operation family (`capabilities`, `lanes`,
  `laneCreate`, `laneClose`, `consent`, `attach`, `input`, `takeover`,
  `release`; total operations 148) and the `desktop-frames-v1` stream
  protocol, with the new "Computer use lanes" section: session-scoped lanes
  whose grants die with the runtime session, an authority gate that
  re-derives every admission from provider-owned state (scope binding,
  generation fencing, automation owner, issuance-backed single-use ≤60 s
  consent records tied to the #471 permission substrate, fresh-permission
  re-checks), a kill switch that revokes input authority immediately, stale
  input inert by generation, screencast-inherited frame/input bounds
  (15 FPS default for screen frames, 60 max, 4096×4096, 8 MiB, 240 inputs/s), and honest capability probing
  — capture and accessibility-tree reading are typed
  `capability_unavailable` until the deferred native capture helper and an
  authorized AX bridge exist. Threat-model additions TM-015–TM-017
  (privileged-surface typing, secret capture, grant escalation) land with
  this slice.
- **2026-09-19 — M10 #33/#34 substrate-gap closure: spawn environment
  allowlist, executed rollback, and pinned failure-injection evidence.** The
  "Local stack supervision" rules gain two bullets: a supervised component
  child's environment starts from a positive allowlist of host keys plus the
  packaging lane's declared additions (the shell's whole environment is never
  inherited; argv arrays are handed to the OS verbatim), and an update
  rollback is executed against the real install layout — the failed artifact
  quarantined with raw bytes retained, the explicit staged previous install
  restored only after it proves complete, an implicit rollback refused, and
  component data locations never touched. No supervision state-machine
  semantics changed. The paragraph is now also pinned by the
  environment-contract, failure-injection (gateway loss, duplicate remote
  command replay, host sleep/wake clock jump, supervision ledger expiry),
  vault key-role-confusion, shell/argv/OSC injection adversarial, and
  executed-rollback test files.
- **2026-09-19 — Dev View product completion, preferences trust, and App
  Library activation trust (#395/#425).** Added the "Durable project/session
  authority (desktop host)" section: the shell register is the canonical,
  durably persisted project/session/archive authority with transactional
  `ArchiveRecord` commits, scope/generation/version enforcement, and a
  one-time retained seed from the legacy projection; client selection now
  enforces scope, generation, revocation, freshness, and archive state with
  deterministic, self-converging `devProject`/`devSession` deep links and
  accessible pointer+keyboard reordering. Specified the appearance/rail
  storage recovery-envelope contract (unread originals survive later valid
  writes) and the compiled trusted first-party entry registry with ordered
  fail-closed activation reasons (`untrusted-entry`, `integrity-failure`,
  `plan-unverified`, `stale`). No registry operations were added or changed.
- **2026-09-19 — project registry providers, monorepo scan, and contextual
  sidebar wiring (#398).** The previously typed-unavailable
  `dev.group.create`/`update`/`delete`, `dev.project.import`/`create`, and
  `dev.project.scan` operations gained reachable production providers.
  Import/create are served by the durable project/session register (snapshot
  writes keep project and group membership consistent; import resolves the
  authorized root bookmark fail-closed and refuses duplicates with
  `identity_mismatch`); scan is a companion provider whose canonical root
  comes only from the bookmark recheck, with fingerprint-keyed caching,
  fingerprint-bound cursors (`stale_version` on a moved scan), and partial
  results carrying `budget_exhausted`/`cancelled` diagnostics. Group
  `update`/`delete` require the `group` envelope resource binding; `delete`
  additionally requires an empty group and a `confirmationId`. Additive
  `Project.repos` bindings record the authoritative
  `repoId`/`rootBookmarkId`/`canonicalRoot` triple. Fixed the shared request
  decoder's field splitting so `<=`-bounded array types (`string[]<=32`) may
  precede another body field without being mis-parsed as a generic; this was
  a latent defect for mid-body bounded arrays and changes no documented
  shapes. Success replies for the six operations now decode through strict
  provider-owned decoders.
- **2026-09-19 — control-plane composition and fail-closed approvals
  (remediation gate).** Hardened the host control plane without changing the
  operation registry:
  - **Authenticated identity binding.** The Dev Runtime scope is never
    injected as a renderer global. The shell binds
    `(account, workspace, runtime node)` once per authentication over the
    signed legacy channel (`desktop_identity_bind`, `desktop_identity_scope`,
    `desktop_identity_unbind`), verifying the presented desktop session
    against the cloud (`GET /api/workspaces` proves liveness and workspace
    membership) and the runtime-node pairing read model (node must be paired).
    The gate refuses a command whose scope differs from the verified binding
    **before** capability derivation and dispatch, re-proves node eligibility
    on every privileged operation (no TTL cache: a revoked node fails the
    next command), and revokes every channel on rebind, workspace switch, or
    unbind — reconnects must complete a fresh trusted handshake.
  - **Owner approvals are issuance-backed.** `createOwnerApprovalVerifier`
    records an authoritative issuance (owner prompt/setting) and consumption
    requires that exact record: scope-bound, action-bound, expiry-checked,
    single-use, maximum 10-minute window. `approvalVerifier` is a required
    constructor parameter of the vault, root-bookmark, and project-grant
    authorities; a missing verifier fails construction, so a caller-supplied
    non-empty string is never owner consent.
  - **Keychain failure taxonomy.** The vault key store classifies every
    `security` CLI outcome (`item_not_found`, `keychain_locked`,
    `access_denied`, `no_writable_keychain`, `malformed_output`,
    `process_failure`, `timeout`, `unavailable_executable`). Only item-not-found permits first-time key
    generation; every other outcome fails closed without generating or
    overwriting a key. `no_writable_keychain` means the process has no keychain
    of its own: no default keychain, or the System keychain as the default, as
    for a LaunchDaemon or CI runner outside a login session. If CLI stderr
    contains conflicting signals, locked, denied or a missing keychain takes
    precedence over item-not-found; a mixed diagnostic never permits first-time generation. Lookups re-validate base64 strictly.
  - **Production registration matrix.** The composition root
    (`apps/desktop/shell/src/dev-runtime/index.ts`) registers every provider
    with a reachable implementation — capability snapshot, project/session
    projection (including canonical `dev.session.create` with worktree-proof
    validation and `dev.session.transferInput` generation fencing), browser
    and device lanes, the worktree service (registrar at
    `worktrees/register.ts`), terminal (when the sidecar adopts), and the
    grant authorities — and fills every remaining registry operation with a
    typed-unavailable provider that names the missing host adapter. The
    composition bootstraps with a restored binding or recomposes on rebind.
  - **Launch bootstrap document gate.** The one-time launch bootstrap is
    injected only into document loads that present trusted browser fetch
    metadata (`Sec-Fetch-Dest: document` with a trusted `Sec-Fetch-Site`);
    header-less local processes receive HTML without the credential, so the
    launch capability cannot be retrieved by omitting Origin/Sec-Fetch
    headers and cannot be reused without passing the trusted-origin gate.
    Pinned by `apps/desktop/tests/dev-runtime-composition.test.ts` (boots the
    actual registration graph and enumerates the operation/provider matrix),
    `apps/desktop/tests/dev-runtime-approvals.test.ts`, and
    `apps/desktop/tests/dev-runtime-vault-keychain.test.ts`.
- **2026-09-19 — host-correctness tightening (#396/#397/#185).** Terminal:
  attach below the memory ring now replays a contiguous durable checkpoint
  bridge exactly once, in order, before live delivery, and a genuinely
  unavailable span resyncs at the deterministically derived oldest covered
  sequence (spec "Output and replay" updated); the sidecar durably captures
  every ring chunk even for terminals adopted into a fresh process.
  Supervision: exits are observed, never assumed — stop/restart wait for
  observed termination with bounded SIGTERM→SIGKILL escalation and
  `stop_unconfirmed` retains the launch record and blocks replacement;
  the ownership proof now includes executable identity and observable
  process group; readiness derives health at decision time (spec "Local
  stack supervision" updated). Worktrees: template materialization
  recomputes the promoted content digest from disk immediately before the
  first clone (stat fingerprints are a pre-check only, per the existing
  "content-digest-verified at materialization" rule), and include-copy
  application re-proves structural containment per item. No new registry
  operations; no limit changes.

- **2026-09-18 — worktree lifecycle implementation detail (#397).** Added the
  worktree-name retirement registry (fixed pool, permanent retirement,
  watermark compaction) and the per-project dependency-template cache
  (digest-validated, approved immutable promotion, one build per project,
  CoW materialization with identity reproofs) to the Worktree lifecycle
  section. Both follow the CoW-first materialization rule: per-file
  `copyFile` clones, never stream loops and never bulk directory clones.
- **2026-09-17 — foundation-gap resolution.** Defined the authoritative typed
  Dev provider projection and canonical Dev↔Chat `RuntimeSession` invariants;
  made layout preferences explicitly session-scoped; introduced the V2 utility
  envelope with independent left/right slots and V1 migration requirements;
  required leaf-only focus restoration; clarified that unbounded file offsets,
  lengths, and byte counts use `uint64-string`; and moved production remote-node
  certification to M14 while retaining remote-ready fake-node fixtures in M12.

- **2026-09-18 — local stack supervision substrate (M10 #185).** Added the
  "Local stack supervision" section: the desktop shell is the single
  supervisor for the bundled local stack, specified as the component-manifest
  model (strict decode, compatibility gate, sequential startup order,
  explicit rollback targets, optional-component baseline) plus the
  supervision rules (launch-record identity with pre-signal recheck,
  5-in-10-minutes crash-loop verdict that survives restarts, probe health
  defaults, idempotent starts, adopt/drain_upgrade/sidecar_incompatible
  handshake, owner-only quarantined records, bounded secret-free audit).
  This transcribes the supervision authority M12 consumes; it adds no Dev
  Runtime registry operations and changes no acceptance criteria.

- **2026-09-18 — browser and device lanes implementation (#422).** Landed the
  lane host adapters and UI behind the existing registry (no new operations):
  browser lanes derive an immutable profile identity from
  `(account, workspace, runtime node, session, kind)`, so human and
  task-owned lanes can never share a profile; takeover and release are the
  only generation-incrementing ownership transfers and input granted under an
  old generation is inert; screencast publication keeps one in-flight plus
  the newest complete frame under credit backpressure with the spec's
  30/60 FPS, 4096×4096, 8 MiB, and 240 inputs/s limits enforced; navigation
  revalidates scheme, credentials, and every resolved address on each hop and
  admits loopback only for a proven Adea-owned service (loopback ports 80/443
  are never owned); cookie import starts from the sources the client may
  read (`dev.browser.cookieSources` — one typed entry per detected browser
  profile, carrying its availability rather than that being inferred) and is
  then a previewed plan/commit transaction — digest-bound, scoped to the
  imported registrable families, excluding
  non-transplantable origins (google.com) unless explicitly overridden, and
  fully rolled back on any failure or cancellation with values never logged;
  the port inventory scans loopback listeners only (no LAN probe), marks
  Adea-owned services from launch metadata, keeps vanished ports stale, and
  associates a confirmed listener with the ready task-owned browser lane for
  the same runtime session when one exists. Unknown, unconfirmed, and stale
  rows never receive a new preview association and remain non-actionable;
  device inventory is capability-gated `xcrun simctl`/`adb` with fixed argv
  templates bound to verified inventory IDs, and stops only an Adea-launched,
  still-identity-matching process (user-booted devices detach, never shut
  down). `dev.browser.attach`/`input`/`screenshot` and
  `dev.device.attach`/`input`/`screenshot` replies are typed
  `capability_unavailable` at the provider layer until the channel-identity
  grant-minting seam and the #400 agent-event attachment land; agent-event attachment remains explicitly unavailable for #422 closure.

- **2026-09-27 — responsive inventory and scoped device sessions.**
  `dev.device.list` includes the process-free responsive row at generation 1
  with the reserved host ID `adea:responsive`, even without simulator tooling.
  Kind filtering and limits apply to that row exactly as they do to verified
  host inventory. Host items using the reserved ID fail closed with
  `identity_mismatch` on list and start; an Android AVD actually named
  `responsive` remains an Android inventory row and starts through the Android
  launch path. The pane selects the responsive row by its `kind`, not its
  opaque ID. Responsive start binds the advertised inventory generation and
  refuses a stale one. `dev.device.sessions` returns only records matching the
  command's account, workspace and runtime node, in addition to its
  session/kind filters. The signed-channel list → resource-bound start → scoped
  sessions → stop path is pinned by
  `apps/desktop/tests/dev-runtime-browser-registrar.test.ts`; provider and
  registry collision regressions are pinned by
  `dev-runtime-devices-engine.test.ts` and `dev-runtime-devices.test.ts`.
  Host inventory IDs are opaque: start never guesses a platform from an ID's
  spelling. It resolves the requested ID to exactly one row in the combined
  verified inventory and derives the launch path from that row's matching
  `kind` and `platform`; a duplicate host ID makes list and start fail closed
  with `identity_mismatch`. The caller-provided expected inventory generation
  is still checked before a session is planned.
  This does not establish a responsive pixel stream or make the pane's local
  preset/rotation controls a host viewport operation.

- **2026-10-06 — `dev.project.clone` is implemented (was typed-unavailable).**
  The clone-URL import kind (#666) now has its shell provider: the remote
  arrives redacted into parts, the URL is rebuilt from trusted components
  (the scheme is assembled from parts so the boot-boundary gate's URL scan
  never misreads the builder as a served endpoint), and a bounded shallow
  clone (`--depth 1`, the registry's 60s git-child window) lands inside an
  **authorized destination bookmark** before the one shared import path —
  the same atomic snapshot write `dev.project.import` uses — binds it.
  Credential-backed private remotes refuse typed `unavailable` until the
  vault wiring ships; an unknown destination refuses before any clone runs;
  a failed clone child refuses `spawn_failed` without touching the record.
  GitHub-as-source stays a restatement for #666: an authenticated GitHub API
  - token story is an owner product decision (BYOK, no forced sign-in), not
    a missing implementation.

- **2026-09-26 — contracted operations with no host adapter, recorded.**
  `dev.worktree.cleanupJobs` is declared in the normative registry but no
  shell provider registers it, so the registrar answers with typed
  `capability_unavailable` ("no host adapter is available for this
  operation") and its declared reply type — `Page<CleanupJobRecord>` — never
  arrives. This is recorded rather than left implicit because the
  JSON↔generated-types check cannot see it: the operation is pinned by name
  in `scripts/checks/dev-view-boundary.test.ts`, which fails if a SECOND operation
  becomes unimplemented, and requires each unimplemented operation to be
  documented here as typed-unavailable. (`dev.project.clone` was on this
  list until 2026-10-06; it is implemented now, above.)
  `dev.worktree.cleanupJobs` stays refused until the trash sweeper's
  persisted continuation backlog (`worktrees/trash.ts`) is exposed as a
  paged read.

- **2026-09-16 — contract completeness audit fixes.** Added the missing
  operations the M12 issue bodies already require: `dev.group.*`
  (create/update/delete/list/reorder) for #398; `dev.session.archive` and
  `dev.session.unarchive` producing `ArchiveRecord` for #395; `dev.browser.input`,
  `dev.browser.lanes`, and `dev.browser.profilePolicies` for #422;
  `dev.github.pullRequests` for #423; `dev.terminal.list`,
  `dev.terminal.shellProfiles`, `dev.device.sessions`, and
  `dev.worktree.cleanupJobs` for disconnect/restart rediscovery;
  `dev.project.bookmarks` and `dev.repo.credentialRefs` defining the
  authorized-root and vault-reference seams; and `dev.files.readStream`/
  `dev.files.writeStream` plus the `file-bytes-v1` protocol for bulk file
  transfer. Corrected `dev.github.updatePlan.expectedVersion` from `string` to
  `integer`, added `Group.colorToken` and `RuntimeSession.displayName`, defined
  the `GroupMutableFields`, `RootBookmark`, `CredentialRef`, `ShellProfile`,
  `ProfilePolicy`, and `CleanupJobRecord` DTOs, capped inline file content at
  the 256 KiB control limit, and promoted the terminal UX requirements
  (styled default profile with system-terminal opt-out, bottom editor with
  raw-mode escape, authenticated prompt blocks, deferred link sharing, and the
  AGPL clean-room boundary) from #396. The registry held 133 operations at the time of this entry (2026-09-16). Issue bodies for
  #394/#397/#400/#424 were corrected to the pinned Muxy revision
  `5c5be8697c57a2fe70cda97fdbaf7c912e2e31b6`; #394 remains closed.
  `RuntimeSession.terminalId` is documented as the primary terminal only —
  `dev.terminal.list` enumerates a session's split-leaf terminals — and
  `dev.appearance`/`dev.appLibrary` are clarified as capability-snapshot-only
  grants with `dev.capability.snapshot` as their sole consumer.

- **2026-10-03 — #624: the computer-use lane publishes real screen frames
  behind a typed screen-recording gate.** The `screen_recording` permission
  row stopped being structurally unprobeable: a fixed-argv JXA
  `CGPreflightScreenCaptureAccess` preflight (non-prompting, macOS 10.15+)
  measures the responsible process's Screen Recording grant with the same
  attribution and probe-honesty rules as the accessibility probe — `true`
  proves granted, `false` reports the fail-closed `denied` state (the
  preflight cannot separate an unanswered prompt from a refusal), and a probe
  that cannot answer stays `capability_unavailable`. The computer-use
  capture row mirrors the preflight exactly instead of the blanket
  deferred-helper `unavailable`, and the read direction of
  `desktop-frames-v1` publishes live frames: attach requires a fresh granted
  answer (refusals close typed, never a fabricated frame), capture runs the
  macOS `screencapture` host tool behind fixed argv with engine-owned temp
  paths, frames are bounds-checked (4096×4096, 8 MiB; over-bounds is a typed
  `limit_exceeded` — downscaling is not available in this lane), classified
  `restricted_local` with honest `redacted: false` provenance before egress,
  and delivered through the shared screencast pacer. Observation requires a
  live consent record without consuming it
  (`gate.verifyObservation`), revocation paths stop attached streams
  synchronously, and a moved screen-recording state stops frames at the
  first boundary after the consent freshness window. AX-tree reading stays
  typed-unavailable (deliberately out of scope for #624). The shared
  screencast pacer gained a delivery-ordering fix (a direct flush drops the
  pending throttled frame instead of letting its stale timer invert the
  wire order). No wire, registry, or limits change (the 163 operations
  stand). Pinned by `apps/desktop/tests/shell-permissions.test.ts`,
  `apps/desktop/tests/dev-runtime-computeruse.test.ts` (frame pipeline,
  fences, throttle, revocation timing), and the screencast ordering stress
  test in `apps/desktop/tests/dev-runtime-browser.test.ts`; packaged
  real-TCC frame evidence stays an owner-side step (#542's lane).

## What pins this

As implementation lands, each row MUST be replaced or augmented with exact test
files in the same commit:

- session sleep and groups (adea#394, adea#397):
  `apps/desktop/tests/session-sleep.test.ts` (every host refusal and the
  idle floor), `apps/desktop/tests/session-groups.test.ts` (create, rename,
  dedupe, limits, stale versions, delete, ordering),
  `packages/dev-view/tests/sleep-planner.test.ts` (shown, busy, alongside,
  approval-waiting, unresumable and recent sessions are never proposed; the
  batch bound) and `packages/dev-view/tests/session-groups-model.test.ts`
  (members across projects and machines, unavailable members counted not
  named, combined status, reorder);
- `apps/desktop/tests/dev-runtime-roots.test.ts` — the root-bookmark
  authority: `authorize` mints a `RootBookmark` from an absolute host path
  with a host-recorded single-use issuance (kind observed from `.git`,
  canonicalized path, idempotent re-authorization), refuses missing or
  non-directory paths before any ledger write, and `dev.project.authorizeRoot`
  serves the add-project surface through the scope-bound channel;
- `scripts/checks/docs-boundary.test.ts` — this spec is routed and links resolve;
- clone modes: `apps/desktop/tests/project-registry.test.ts` (#1061's
  checkout clone with the `file://` fixture behind the test flag; the shared
  hardened argv; stderr-typed `remote_unavailable`/`auth_required`; bare exit
  `spawn_failed`; mode/field mixing refusals; managed without its authority
  `unavailable`; a production register refusing `file://`; a stopped clone's
  partial checkout reported `cleanup_partial` and kept);
- remote-only projects: `apps/desktop/tests/managed-clone.test.ts` (clone
  from a local `file://` bare origin into the owner-only managed root with
  the `bare_managed` record and binding and no primary record; managed
  worktree create/list/cleanup under `managed-worktrees/<repoId>` with the
  include-copy skip; unbind refusing while a worktree is live, then
  quarantining and deleting the clone; a replaced clone refusing unbind;
  unsafe remotes, credential host mismatch, bound project ids, a resource
  binding, transport/size/time/base-ref failures leaving nothing behind;
  production refusing `file://` and the shell entry never opting in; the
  batch-mode SSH environment with host-key `remote_unavailable` and prompt
  `auth_required`; an unconfirmed child exit quarantining without deleting
  as `cleanup_partial`; the runner reaping a killed child;
  user bare repositories, forged out-of-root records, planted names, `..`
  spellings, widened or symlinked roots, and symlinked clones refusing),
  `apps/desktop/tests/dev-runtime-composition.test.ts` (the provider is
  composed; the production composition refuses `file://`; capability and resource deny tests over the real channel; the
  `dev.repo.list` layout fact; no primary worktree),
  `packages/types/tests/dev-runtime.test.ts` (the clone body, the managed
  `ProjectRepoBinding` arm, and the `Repo` layout fact),
  `apps/web/test/session-state-projection.test.ts` (the projection's
  `source`), and `scripts/checks/dev-view-boundary.test.ts` (clone is no longer in
  the typed-unavailable allowlist);
- ADR 0011 production worktrees: `apps/desktop/tests/worktree-service.test.ts`
  (one primary record per registered git repository with the inspected
  branch, refreshed by the fingerprint-gated pass; no folder primary; typed
  primary refusals for archive/cleanup/merge-back/rename; rename under the
  expected version; diff summary counts against the base or HEAD),
  `apps/desktop/tests/repo-registry.test.ts` (one registry shared by
  `dev.repo.*` and the worktree service; adopt and later proofs reconcile
  exactly one primary), `apps/desktop/tests/dev-runtime-composition.test.ts`
  (the composition wires one service; `dev.session.create` binds to the
  primary; rename/diffSummary success, refusal, and deny-by-default
  capability/resource tests), `packages/types/tests/dev-runtime.test.ts` (the
  strict `Worktree`/`WorktreeDiffSummary` DTOs and request bodies), and
  `packages/dev-view/tests/leaf-activity.test.ts` (leaf activity from run
  states);
- ADR 0011 counts-only cross-workspace status:
  `apps/desktop/tests/dev-runtime-workspace-summary.test.ts` (per-workspace
  counts across same-account/node scopes with another account and another
  node excluded; terminal and `unknown` runs excluded; running vs
  needs-input classification; the active scope's archived and unresolvable
  sessions excluded; deny-by-default capability, extra-body-key, resource,
  and foreign-scope refusals; an audit record with the operation only; no
  other authority partition opened or created; a scope's run-registry write
  preserving other scopes' runs), `packages/types/tests/dev-runtime.test.ts`
  (the strict `WorkspaceRunSummary` reply decoder and empty request body),
  and `apps/web/test/desktop-workspace-summary.test.ts` (the fail-closed
  `workspaceSummaries()` client helper);
- `apps/desktop/tests/dev-runtime-connections.test.ts` — Workspace
  connections: git hosting CRUD with version conflicts and vault validation
  (unknown/foreign refs `not_found`, host mismatch `identity_mismatch`, SSH
  keys `incompatible`), cross-workspace isolation (a binding in A is never
  visible or resolved in B, which reports `device_default`), resolution audit,
  fail-closed resolution of a revoked binding, a tampered partition refused
  `corrupt_state`, profile reuse across workspaces with delete refused while
  any workspace binds it, foreign-scope and unknown-key denial for all six
  operations, the git/gh/glab env builders, and real `git credential fill`
  proof that the inline helper answers only the bound host and overrides a
  device helper;
- `apps/desktop/tests/dev-runtime-connections-launch.test.ts` — through the
  full composition and the real Herdr Core: a bound account refuses the
  terminal launch before any key is read or process starts, an unbound
  workspace launches `device_default` with no credential env, a revoked bound
  account refuses the launch, `gh` receives `GH_TOKEN` only after a binding, and the channel
  refuses forged capabilities and foreign scopes for every connection
  operation;
- `apps/web/test/desktop-workspace-connections.test.ts` and
  `packages/workspace-ui/tests/unit/connections-model.test.ts` — the client
  bridge (registry-exact bodies on the runtime scope, strict decode failing
  closed, typed refusals verbatim, unavailable without a bound runtime) and
  the settings view model (device-default first, usable refs only, an
  unusable bound ref rendered disabled);
- M10 channel/desktop boundary tests — no loopback or browsed-page privilege;
- `packages/types` contract/property tests — envelope and state decoders;
  `packages/types/tests/dev-runtime.test.ts` pins the `RootBookmark` and
  `CredentialRef` grant DTOs and the success page decoders for
  `dev.project.bookmarks` and `dev.repo.credentialRefs` (M10 #34), and the
  `Repo`/`RepoInspection` registry DTOs with the reply-decoder matrix for
  `dev.repo.adopt`/`authorize`/`inspect`/`refresh`/`list` and
  `dev.project.update`/`archive` (#398 follow-up);
- `packages/types/tests/dev-runtime-computeruse.test.ts` — #472 wire
  contract: every `dev.computeruse.*` request body and success reply decodes,
  authority fields are rejected, stale generations and forged consent ids
  fail closed at the decoder layer;
- `apps/desktop/tests/dev-runtime-computeruse.test.ts` — #472 lane
  lifecycle and authority gate: session-scoped lanes with immutable
  generation fencing on takeover/release/close, kill-switch immediacy,
  stale-generation input inertness, consent records that are issuance-backed,
  scope/generation-bound, single-use, ≤60 s, and refusal when the #471
  permission state is not granted or not fresh, bounded desktop-frame
  publication (one in-flight plus newest, 240 inputs/s), fixed-argv host
  tooling templates with scripted runners (no real capture or input in CI),
  typed-unavailable classification for AX-tree reading, and the #624
  desktop-frames read stream: the capture row mirroring the screen-recording
  preflight, typed attach refusals when capture is not proven (never a
  fabricated frame, the capture source never invoked), classification-before-
  egress provenance (`restricted_local`, `redacted: false`), screencast
  throttling with grant-bound credit and ack-driven resume, over-bounds
  refusal, and synchronous frame stops on takeover/kill-switch/session
  teardown plus digest-move stops after the consent freshness window;
- `apps/desktop/tests/shell-channel.test.ts` — the M10 channel/desktop
  boundary: no loopback or browsed-page privilege (trusted-origin gate,
  bootstrap handshake, proof/replay/expiry refusals, single-use grants,
  full-duplex attach, secret-free audit);
- `packages/types/tests/dev-runtime-browser-device.test.ts` — #422 wire
  contract: every `dev.browser.*`/`dev.device.*` request body and success
  reply decodes, lane crossover and stale generations fail closed, and
  gesture/viewport/cookie limits bind on the stream;
- `apps/desktop/tests/dev-runtime-browser.test.ts` — lane/profile identity
  separation, takeover generation fencing, screencast bounded publication and
  stale-input inertness, cookie import scope/atomic rollback/secret-free
  results, loopback-only port inventory with stale handling, screenshot
  provenance and limits;
- `apps/desktop/tests/dev-runtime-browser-providers.test.ts` — provider
  preconditions behind the M10 gate: scope identity, generation binding, SSRF
  refusals recorded as policy diagnostics, and typed-unavailable engine
  seams;
- `apps/desktop/tests/dev-runtime-devices.test.ts` — simctl/adb inventory
  parsing fixtures, fixed argv templates, gesture pixel clamping, and
  launch-identity stop rules including adopt-never-kill.
- `packages/types` contract/property tests
  (`packages/types/tests/dev-runtime.test.ts`) — envelope, channel, stream,
  and state decoders;
- `packages/dev-view` unit/component tests — layout/status/accessibility;
  `packages/dev-view/tests/selection.test.ts` pins selection enforcement
  (scope, generation, revocation, freshness, archive recovery);
  `packages/dev-view/tests/dev-nav-model.test.ts` pins the cloud project
  list, binding/worktree joins and session leaves in the shared navigation tree;
  `packages/dev-view/tests/archive-shelf-model.test.ts`
  pins the restore flow, the destructive-delete confirmation gate, and the
  explicit `dev.session.delete` handoff;
  `apps/desktop/tests/project-session-register.test.ts` pins the durable
  project/session authority: restart survival without fixtures, transactional
  archive records, scope/generation/version rejection, fail-closed corruption
  (including a v2 record carrying groups or project names), create/import
  binding of client-supplied cloud project ids with duplicate refusal,
  `dev.project.unbind` success and live-session refusal without touching
  files, and v1 authority files left byte-identical and unread.
  `apps/web/test/session-state-projection.test.ts` pins the flat projection
  (every binding kept in register order, no invented names);
  `apps/desktop/tests/host-store.test.ts` pins
  the shared SQLite boundary's WAL/full-sync setup, scope isolation, format
  guard, corruption retention, restart recovery, and interrupted migration
  retry, native-state refusal after SQLite loss, and stale-source refusal after
  SQLite loss;
  `apps/desktop/tests/repo-registry.test.ts`
  pins the repository registry (#398 follow-up): adopt-time
  containment/identity proof with durable restart, unknown/stale/foreign-scope
  refusals, out-of-root containment refusal before any write, read-only
  inspect facts with dirty detection and stale-generation fencing,
  host-matched credential authorization, offline-safe refresh (`stale` /
  `unavailable` typed truth, version kept when nothing moved), and remote
  redaction;
  the stored bytes, the storage-level recovery envelope round-trips, the
  legacy-key order, and the pre-paint script are pinned by the appearance tests
  in `adea-ai/app-framework`, which owns those modules;
  `packages/workspace-ui/tests/unit/app-library.test.ts`
  pins the compiled trusted entry registry and every activation rejection;
  `apps/web/e2e/dev-view.spec.ts` and `apps/web/e2e/appearance.spec.ts` pin the
  deep-link recovery, flat project list (no reorder affordance), shelf,
  zoom/reduced-motion, and CSP-safe journeys;
- macOS permissions (#471): `apps/desktop/tests/shell-permissions.test.ts`
  pins the probe outcome matrix (including the #624 screen-recording
  preflight: `true`→granted, `false`→fail-closed denied, unanswerable→
  `capability_unavailable`), fixed-argv discipline, settings deep-link
  table, and the `desktop_permissions_*` bridge commands;
  `packages/dev-view/tests/permissions-model.test.ts` pins presentation,
  action affordances, live-region announcements, and honest degradation;
  `packages/types/tests/desktop-permissions.test.ts` pins the DTO universes
  and the permission-id guard;
- computer use (#472): `packages/dev-view/tests/computeruse-model.test.ts`
  pins the pane model — capability rows rendered from the injected service
  port only, consent/takeover/release affordances gated on lane state,
  capture/AX-tree unavailable guidance naming the missing piece, and no
  fixture capability states;
- desktop Dev Runtime unit/integration tests — filesystem, worktree, terminal,
  process, browser, provider, cleanup;
  `apps/desktop/tests/terminal-channel.test.ts`,
  `apps/desktop/tests/terminal-input-authority.test.ts`,
  `apps/desktop/tests/terminal-stream-relay.test.ts`,
  `apps/desktop/tests/external-terminals.test.ts` and
  `apps/desktop/shell/src/herdr-core/core.test.ts` pin the Terminal protocol,
  Herdr Core transport, and input authority sections;
  `packages/dev-view/tests/terminal-transport.test.ts` and
  `packages/dev-view/tests/terminal-renderer-editor.test.ts` pin the client
  transport, renderer fallback policy, command blocks, and bottom editor;
  `apps/desktop/tests/dev-runtime-roots.test.ts`,
  `apps/desktop/tests/dev-runtime-vault.test.ts`, and
  `apps/desktop/tests/dev-runtime-grants.test.ts` pin the M10 #34
  authorized-root containment/identity rechecks, vault enrollment/resolution,
  and project grant binding;
- `apps/desktop/tests/dev-runtime-approvals.test.ts` pins the fail-closed
  owner-approval verifier (mandatory construction, issuance-bound single-use
  consumption, replay/expiry/wrong-scope/forgery refusals);
- `apps/desktop/tests/dev-runtime-vault-keychain.test.ts` pins the keychain
  failure taxonomy (only item-not-found permits first-time generation);
- `apps/desktop/tests/dev-runtime-vault-bun-secrets.test.ts` pins the
  application-level Bun.secrets migration, runtime-version fallback, exact
  key read-back, locked/denied/unavailable refusals, legacy-key retention, and
  key-mismatch fail-closed behavior, including sealed-vault access after a
  runtime downgrade;
- `apps/desktop/tests/vault-backend-selection.test.ts` pins the production
  Darwin default, explicit Bun.secrets injection, and unchanged non-Darwin
  backend selection;
- `apps/desktop/tests/dev-runtime-vault.test.ts` also pins the credential
  metadata migration, retained legacy source, restart/rollback recovery,
  SQLite loss refusal, scope filtering, corruption retention, downgrade-visible
  revocation tombstones, and the absence of plaintext or key material from
  SQLite;
- `scripts/dev-runtime/test-m10-33-packaged-vault.ts` bundles
  `apps/desktop/shell/scripts/packaged-vault-smoke.ts` and executes the real
  adapter with the Bun runtime from a macOS app bundle. Its disposable
  Keychain journey proves legacy-slot retention across upgrade/downgrade and
  records redacted denied/locked/mismatched-store refusals with parent and
  child cleanup;
- `apps/desktop/tests/dev-runtime-composition.test.ts` boots the actual shell
  registration graph and pins the operation/provider matrix, the
  scope-before-dispatch gate ordering, revocation and refused-rebind
  behavior, and the typed-unavailable host capability results;
- `apps/desktop/tests/dev-runtime-harness-launch.test.ts` pins the #400
  launch orchestration: the clean-desktop Pi root default, user
  preference authority (version fencing, default exclusivity, disabled-never-
  auto-launched), typed refusals for unlaunchable explicit defaults, the
  launchDefault resolution order with the install remediation gap, and the
  observed `dev.harness.runStatus` machine (legal edges, illegal edges,
  terminal refusals, generation/scope fencing, canonical event emission), plus
  the durable run-status notification observer on the composed host publish
  path;
- `apps/desktop/tests/harness-notifications.test.ts` pins wrapped
  `dev.harness.updated` observation, focus suppression, baseline advancement,
  disposal, and value-free native request handling; Chat/Dev source precedence,
  serialization, and transport failure handling are pinned by
  `apps/web/test/desktop-chat-presentation.test.ts`;
- `apps/desktop/tests/dev-runtime-harness-status.test.ts` pins the pure
  transition table edge-by-edge, idempotent same-state replays, typed
  refusal codes, event-kind mapping, and the bounded run-history store
  (terminal-first eviction that never drops a live run, the 50-entry
  transition journal, scope isolation) on injected clocks;
- `apps/desktop/tests/dev-runtime-harness-events.test.ts` pins the canonical
  event log (per-generation sequencing, dedupe vs `idempotency_conflict`,
  bounded retention, bounded reads, scope isolation, live subscriptions),
  the `dev.session.events` grant path (caller-identity binding, single-use
  attach with channel-secret proof, foreign-channel refusal), and the
  runtime-events-v1 handler (bounded newest-frame replay, live push,
  stale-generation close, read-only discipline);
  `apps/desktop/tests/harness-events-channel.test.ts` proves the full
  websocket attach end-to-end over a real channel gateway (grant mint →
  signed attach → `opened` → bounded CBOR replay → live push → ack →
  single-use attach replay refusal → generation-fenced `stale_generation`
  close);
- `packages/types/tests/dev-runtime-assistant.test.ts` and
  `apps/desktop/tests/dev-runtime-assistant-events.test.ts` pin #1386 identity,
  explicit final supersession, per-message delta order, canonical retries,
  tuple isolation, uint64 exhaustion, and retained final fences across restart;
  the #1386 case in `apps/desktop/tests/dev-runtime-harness-events.test.ts`
  proves resync can replay a final with its original identity after excluding
  its deltas, followed by a replay-end heartbeat and run-isolated live events;
- `packages/types/tests/dev-runtime-attachments.test.ts`,
  `apps/desktop/tests/dev-runtime-chat-attachments.test.ts` and
  `apps/desktop/tests/dev-runtime-chat-attachments-channel.test.ts` pin #1392
  bounded metadata/bytes, strict host-owned transcript references, signed
  admission, no egress, encryption, scope/generation fences, interruption,
  idempotency, open/remove ordering, quotas and ambiguous recovery;
  composition and workspace-local-data tests exercise the production provider
  and authenticated native purge integrations;
- `apps/desktop/tests/dev-runtime-harness-prompt.test.ts` pins the
  launch→prompt-delivery residues: exactly-once fenced delivery into the
  session PTY through the `prompt_delivery` input authority (with provenance
  events and no prompt content), typed non-delivery without a live terminal,
  ACP-lane deferral, and single-writer fencing (a superseded user writer is
  rejected before the PTY);
- `packages/types/tests/dev-runtime-harness.test.ts` pins the #400 wire
  contract: every new request body and success reply (preferences, run
  status, launchDefault, the events stream grant) decodes strictly and
  credential-shaped or malformed extras fail closed;
- `packages/dev-view/tests/harness-status-model.test.ts` and
  `packages/dev-view/tests/run-history-model.test.ts` pin the Agents/History
  pane presentation models: truthful status labels (unknown stays unknown),
  terminal-fallback surfacing, installation display distinctions, bounded
  newest-first history rows, injected-clock elapsed times, and
  redaction-by-construction;
- `apps/desktop/tests/project-scan.test.ts` pins the monorepo scanner's
  prune-first discovery, workspace declaration parsing, symlink refusal,
  ignore handling (including the negation diagnostic), malformed-manifest
  diagnostics, package/entry/time budgets, cancellation, and fingerprints;
- `apps/desktop/tests/project-registry.test.ts` pins the project registry
  providers: import root resolution and cloud project id binding, duplicate
  refusal, restart persistence, scan cache/cursor/partial semantics, and the
  strict reply decoders; `apps/desktop/tests/dev-runtime-composition.test.ts`
  pins `dev.project.unbind` capability and resource-binding refusal through
  the authenticated channel;
- `packages/dev-view/tests/scan-preview-model.test.ts` pins the sidebar's
  scan preview/duplicate/notice/import-plan presentation model;
- web/desktop Playwright owner journey;
- named Dev Runtime performance and soak commands
  (`test:performance:dev-runtime`, `test:soak:dev-runtime`) and the packaged,
  security, and bundle lanes (`test:packaged`, `test:security:dev-runtime`,
  `test:bundle:dev-view`), each writing its summary under
  `artifacts/dev-runtime/`;
- package/provenance denylist tests.

Until those files exist, the matching implementation issue remains open; prose
alone is not evidence of implemented behavior.

### Shared utility action controls

Utility icon actions use the shared `ActionButton` with accessible names and explanatory
tooltips. Resources refresh stays disabled until the runtime is ready and explains the
connection requirement in its tooltip. File rename and copy use shared ghost icon
actions; pending tree copy uses the same confirmation label in its tooltip and accessible
name. Labelled delete and overwrite confirmations use the shared destructive button
variant. These presentation controls retain the existing runtime fences and plan/commit
authority; a tooltip or visual variant does not authorize an operation.

Browser lane selection uses published `ListRowControl` buttons in a labelled group. The selected lane has the shared selected treatment and `aria-current`; keyboard activation uses native button semantics. Lane state and ownership remain domain descriptions, and choosing a lane preserves the existing inspection invalidation and scoped target/diagnostic refresh behavior.

Utility pane resize controls use the published `PixelResizeHandle`, including its
shared grip, full-height pointer target, cancellation handling, and keyboard
controls. Adea retains only the utility width steps and saved preferences.
Host CSS restyles the presented grip on Dev surfaces into a tall, skinny,
translucent rung (icon dropped, hover wash softened) without touching the hit
target, drag semantics, or keyboard controls.

### Transcript history and retained call contracts

Transcript history preserves current host admission for versioned tool/subagent calls
and source-verified visible summaries, including their permitted restricted-local
classification. Their complete validated canonical records remain available to
the owning host validators; the history reader still omits restricted/credential
payloads before disclosure. The history decoder validates an empty withheld
private payload as a strict envelope, without promoting it to a typed call or
summary fact; nonempty private history payloads remain refused. Other legacy restricted/credential appends retain
the existing history slice's empty-payload projection. No history read upgrades
legacy rows or bypasses call/summary provenance checks.

### Replay checkpoint and authoritative history floor (#1396)

A `checkpoint_required` stream frame identifies the beginning of the bounded replay window. Its `checkpointSequence` is the maximum of the requested cursor, the newest 500-event window start and the actual retained floor; it does not independently prove retention loss. The client must not promote this cursor to `retainedFloorSequence`. Only a validated history page's `retainedFromSequence` supplies that floor. With events 1–600 retained and a fresh attach from 0, replay starts at 101, and Load older remains available to retrieve 1–100 through the authenticated history operation. A real pruned floor stops further reads after its authoritative page is accepted; replay resync does not replace an already verified history floor.

Chat composes authenticated backward-history decoding over the shared live event stream. The History utility pane uses the live stream core directly; its live-only view does not load the transcript history decoder. The canonical history decoder is exposed through the focused `@adea-ai/types/dev-runtime-history` entry so that unrelated aggregate reply decoders keep their deferred terminal boundary. Full history-page validation and all bundle guards remain unchanged.

### Ambiguous physical checkpoint restore fence (#1390)

The restore audit distinguishes a proved pre-dispatch refusal (`not_dispatched`) from an invoked adapter (`dispatching`). Once invocation is possible, a timeout, malformed or missing receipt, journal failure, or restart leaves the request durably pending; it must not publish a terminal failed outcome or permit another restore. Legacy failed outcomes without a pre-dispatch witness also remain fenced. No interrupted request is redispatched. Restore also acquires the existing cross-process, per-session physical input claim before adapter invocation. An unsettled follow-up delivery refuses restore before dispatch without advancing the generation. While restore holds that claim, no follow-up can enter its transport. A restore timeout retains the claim until the actual adapter promise settles; a valid late receipt retains the original generation and atomic-commit checks. Acquiring the claim reads no sealed queue payload or credential material.

While any restore for a session lacks either an atomic confirmed session commit or a witnessed pre-dispatch failure, the host fences input transfer, harness launches, ACP prompt delivery and every terminal input chunk, including already-open writer streams. Cancellation/read paths remain available. A valid receipt from an already-running adapter can reconcile after the command deadline only if its original session/run/installation/version binding still matches. It advances the generation exactly once through the existing atomic restore-commit witness. Takeover, invalid evidence or a failed confirmation write keeps the durable fence. A process restart cannot invent physical reconciliation; without an observed receipt or separately proved rollback the session remains unavailable for further input. Production still has no composed restore adapter, and no public bypass or blind retry is added.

Terminal write grants also bind the canonical runtime-session generation at minting. Attachment consumes the host-held generation binding, and every chunk compares it with the current session generation as well as the independent terminal generation and InputFence. A silent pre-restore writer and an unused pre-restore grant therefore remain stale after a successful normal or late restore; they never regain access when the pending predicate clears. A fresh authorized `dev.terminal.input` grant is required to resume. Expired unattached generation bindings are pruned, with a bounded 1,024 pending-grant map per terminal registration. Prompt delivery likewise captures the canonical session generation and checks it per chunk. Read streams retain their existing semantics.

### Follow-up physical transport and publication witnesses (#1393)

A command timeout or AbortSignal only ends the wait for a structured delivery; it does not prove that a transport stopped writing. The queue retains its existing cross-process delivery claim until the underlying transport promise actually settles. Stop invalidates the session generation and aborts the queue before awaiting ACP close. The signal reaches the lane driver, and an already-aborted handoff is refused before driver invocation. A driver that ignores cancellation keeps the claim: subsequent sends, including a new-generation peer, and workspace purge remain fenced until actual settlement. No timed-out or stopped send later reports accepted, and no deadline or stale heartbeat alone reclaims a live transport.

The sealed queue authenticates an outbox publication witness: prepared, attempted, or delivered. An attempted witness is persisted before append to the separate canonical event log; a delivered witness is persisted before clearing the outbox. A retained exact host queue fact can reconcile an attempted witness without republishing. If an attempted fact has been evicted, recovery refuses `recovery_required` rather than assigning the same queue version a new sequence. A delivered witness can safely clear after complete event eviction without append. Legacy pending outboxes have unknown publication status and require the same retained proof. Authentication covers the witness inside the existing sealed state; no credential/key lifecycle changes are introduced.

Stop captures the original ACP connection ID and generation before its first queue-cleanup await. It closes only that captured binding afterward; a replacement connection becoming ready during cleanup is never selected by the old Stop. The blocked-cleanup registration regression verifies the original connection closes while the replacement remains ready.

Follow-up publication witnesses inspect only retained evidence in the exact runtime session and generation. They search every retained page through a captured upper sequence, preserving full scope/source/kind/classification/payload identity checks. Quarantined usage in another session or an older generation cannot block a healthy queue. Quarantine remains enforced within the selected generation; attempted publication without retained proof still refuses `recovery_required` after eviction.

The contextual utility host and pane command helper share one lazy output chunk. Its explicit nonrecursive grouping preserves eager context, terminal decoder, editor, and startup boundaries under the existing production graph and byte guards. Queue identifier validation and all safe-integer, receipt-count, provenance, and replay checks remain canonical.

### Concurrent offline workspace selection

Workspace selections are generation-fenced in both the renderer and shell. A late
membership result cannot overwrite a newer workspace or explicit device-local
selection, clear its membership cache, or trigger a stale local fallback. Before
binding Dev preferences, the renderer re-reads and matches all three selected
scope fields, including guest scopes. Offline Home explicitly selects the shell's
device-local guest identity without consulting cloud credentials, and uses the
returned workspace ID for content authorization and Home. A paired cloud identity
is not presented as local Home. Superseded opens cannot commit Home UI state.

### Installed skills

`dev.skills.installed` serves Plugins › Skills: the skills installed on this machine, as an
`InstalledSkillsSnapshot` (`packages/types/src/dev-runtime-skills.ts`). It is a local read with no
account behind it, so the tab works signed out. `apps/desktop/shell/src/dev-runtime/skills/scan.ts`
walks a fixed list of harness skills folders under the home directory (`~/.agents/skills`,
`~/.claude/skills`, installed and synced Claude Code plugins, `~/.codex/skills`,
`~/.pi/agent/skills`, OpenCode, Cursor and the others listed there) to a fixed depth, following
links, and treats a folder holding a `SKILL.md` as one skill. Only the first 8 KiB of that file is
read, for the frontmatter `name` and `description`; skill content is never returned or run. A
folder reached through several links is one row whose `source` names each harness. The reply is
capped at 2,000 skills and the scan is reused for 30 seconds.

### Skills manager: inventory, search and preview

The skills manager builds on the MIT `skills` package (vercel-labs/skills), pinned to exactly 1.9.0
in `apps/desktop/package.json`. `apps/desktop/shell/src/dev-runtime/skills/upstream.ts` is the only
module that imports it (`scripts/checks/skills-upstream-boundary.test.ts`): it loads the package on the
first skills operation, refuses any other version, and forces telemetry off on every call without
touching the process environment, which every spawned harness inherits. Only the public API is
used. `update` and `check` exist only in the package's CLI, which needs Node, so ADEA never runs
it. The Bun compatibility record is the skills upstream runtime record.

All of these are local reads under `dev.harness.read` with no account behind them. Contracts live in
`packages/types/src/dev-runtime-skills.ts`.

- `dev.skills.inventory { projectRoot?, scopes, refresh? }` returns a `SkillInventorySnapshot`.
  `skills/paths.ts` maps each harness to the folders it reads. Pi reads `~/.pi/agent/skills` and
  `~/.agents/skills`, plus `.pi/skills` and `.agents/skills` in the project. Codex reads
  `$CODEX_HOME/skills` (default `~/.codex/skills`), `~/.agents/skills` and project `.agents/skills`.
  Claude Code reads `$CLAUDE_CONFIG_DIR/skills` (default `~/.claude/skills`) and project
  `.claude/skills`. Other harnesses, from the earlier scan list and the upstream agent table, are
  listed read-only as `other:<label>`. Project rules apply to the project folder and each ancestor up
  to the git root (a `.git` folder, or a `.git` file in a worktree). `skills/inventory.ts` follows
  links, keeps one entry per real path with every harness that sees it, and hashes each folder the
  way the upstream lock does (`skills/digest.ts`). It reads `skills-lock.json` in each project
  folder and the global lock (`$XDG_STATE_HOME/skills/.skill-lock.json`, else
  `~/.agents/.skill-lock.json`), which may record a git tree id instead of a folder hash. An entry
  is `tracked` with `provenance` only when a recorded digest equals the bytes on disk. A different
  digest is `modified`, a lock entry with nothing on disk is `missing`, a folder without a readable
  `name` and `description` or over the read budget is `invalid`, and same-name copies with
  different bytes are kept apart, name each other in `conflictsWith`, and are `conflicting` unless
  the lock vouches for them. Presence keeps four facts apart: on disk, managed by ADEA (its
  manifest names that folder), visible to which harnesses, and `loadedInSession`, which turns
  `reload-required` when a skill changed or appeared after the first inventory of this run. Locks
  are never rewritten. A malformed lock, an unreadable folder or a broken link is a warning. The
  scan is bounded per directory, per skill and in total. A result is reused for 30 seconds per
  project and scopes; `refresh` reads again.
- `dev.skills.search { query, limit?, operationId? }` runs the replaceable `SkillSearchProvider`.
  Today that is the anonymous skills.sh keyword search (`GET /api/search`): 8 second timeout,
  redirects refused, 256 KiB reply cap, at most 20 results, a 5 minute cache, and on 429 nothing is
  sent until `Retry-After` (or a doubling backoff capped at 60 seconds) passes. Labels are cut to
  plain text without control, bidi or markup characters; the only URL a hit carries is built on
  skills.sh. Installs are popularity, never trust or license.
- `dev.skills.preview { source, ref?, operationId? }` accepts an https GitHub or GitLab URL, an
  `owner/repo[/path]` shorthand or an absolute local path. A Git source is pinned to a commit
  (`git ls-remote` resolves the default branch when no ref is given) and fetched with the
  machine's own Git credentials. Its skills are copied into a private staging folder, never a
  harness folder, and reported with digest, file count, scripts and license (`restrictive` for
  AGPL, non-commercial and similar terms). Previews expire after 10 minutes and their folders are
  removed. A failed search never blocks a preview.
- `dev.skills.cancel { operationId }` aborts a search or preview started with that id.
- Errors map to channel codes with the skills code in `remediation.action` (`rate-limited`
  carries `retryAfterMs`), and messages are redacted of URL credentials and tokens.

### Skills manager: plan, apply and recovery

`dev.skills.plan` and `dev.skills.apply` (`dev.harness.manage`) change skill folders, and only
through a plan the person has seen. `skills/register.ts` registers them when the runtime has a data
folder; `skills/lifecycle.ts` implements both.

- `dev.skills.plan { action, previewId?, skills?, entryIds?, harnesses, skillScope, projectRoot?,
  onConflict?, operationId? }` writes nothing in a harness folder. `install` and `update` stage the
  previewed skills with the upstream installer in strict mode (copy, no upstream lock, duplicate
  names and symlinks refused) into a private staging folder, then `skills/stage.ts` re-reads every
  staged file: links, special files, unsafe names, more than 512 files or 8 MiB, or a missing or
  mismatched `SKILL.md` refuse the plan with `unsafe-path`, and the staged digest must equal the
  preview's. `skills/targets.ts` resolves where the folder lands: Pi and Codex together share
  `.agents/skills`; Pi alone uses `~/.pi/agent/skills` (`.pi/skills` in a project); Codex alone
  uses `$CODEX_HOME/skills` (`.agents/skills` in a project, which Pi also reads); Claude Code gets
  a link in `$CLAUDE_CONFIG_DIR/skills` (`.claude/skills`). The plan lists every folder, link and
  lock file it will create, replace or remove, the harnesses that will see the change
  (`alsoVisibleTo`) and the ones to restart (`reloadRequired`).
- Conflicts are never resolved silently. A folder ADEA did not install is `external` and has no
  choice: ADEA does not touch it. A managed folder whose digest no longer matches ADEA's record is
  `modified`, with `keep-local`, `replace` or (on update) `side-by-side`, which installs the new
  version beside it as `<name>-<commit7>`; the plan is blocked until `onConflict` names one. Update
  and removal only act on skills ADEA's manifest owns and never widen the harnesses a skill was
  installed for; removal can narrow them, and keeps a shared folder another link still uses.
- `dev.skills.apply { planId, operationId? }` re-checks every target and lock file against the
  plan first (`stale-plan` when anything moved) and runs one apply at a time. Each step is
  journaled to `<data>/dev-runtime/skills/journal/<planId>.jsonl` before it happens: new folders
  are written beside the target and renamed into place, replaced ones are kept as
  `.adea-old-<id>` until the commit. ADEA's ownership manifest
  (`<data>/dev-runtime/skills/managed.json`) is written, then the upstream lock files
  (`skills-lock.json` v2 in the project, `.skill-lock.json` v3 globally) under their `.lock`
  mutex, keeping every other entry. Any failure or cancel rolls every step back and
  the receipt says `rolled-back`; a rollback only removes a folder whose digest is the one it
  wrote. A rollback that cannot finish keeps only the steps still to undo in the journal. A `.lock`
  older than 5 seconds was left by a process that died, and is taken over as upstream does. On start the runtime replays any journal left by a crash: it finishes a committed apply
  or rolls back one that was not. Plans and staging folders expire after 10 minutes.
- `adopt` takes `entryIds` of skills ADEA did not install and records each in the manifest as it
  is: its folder, the digest on disk and, when a lock entry vouches for those bytes, the lock's
  source; otherwise the folder itself is the source. It writes nothing in a harness folder, so the
  plan lists only the manifest file and asks for no restart. The harnesses must be ones that read
  the folder now. A managed or invalid folder is a conflict with no choice. Apply checks the digest
  again first (`stale-plan` when the bytes changed). From then on the skill is managed: update and
  removal work as for an install, and removal keeps the folder while a link ADEA did not make
  still points at it.
- Inventory entries owned by the manifest carry `managedHarnesses`, the harnesses an update keeps.

Plugins › Skills (`packages/workspace-ui/src/skills-pane.tsx`) always shows the tab. Over
`createSkillsClient` (`@adea-ai/dev-view/skills-client`) it offers Installed and Browse for the
Global or a Project scope; without a desktop runtime it says ADEA must be open on the computer.
`dev.skills.installed` stays for callers of the earlier read. An external skill's detail offers
Adopt, which opens the same plan dialog.

### GitButler: one checkout, a branch per session

`dev.gitbutler.status`, `dev.gitbutler.install`, `dev.gitbutler.cancelInstall`,
`dev.gitbutler.setPreferences` and `dev.gitbutler.openApp` serve Settings › Source control, the
consent card shown when the first git repository is added, and the Dev sidebar. Every reply is a
`GitButlerState` (`packages/types/src/dev-runtime-gitbutler.ts`).

- **GitButler's metrics, asked once (#319).** `but` sends usage metrics to `eu.i.posthog.com`
  unless they are off in GitButler, and no variable turns them off. With a supported GitButler
  installed, `GitButlerState.metrics` is `pending` until the person answers the notice in
  Settings › Source control: `dev.gitbutler.setPreferences { metrics: 'off' }` runs
  `but config metrics disable` and records `off` only when it succeeded; `{ metrics: 'kept' }`
  records the answer and runs nothing. The answer is kept in `<data>/gitbutler/state.json`.

- **The user's own GitButler, never bundled.** GitButler's `but` CLI is FSL-1.1-MIT licensed, so
  Adea never ships it. `apps/desktop/shell/src/gitbutler/detect.ts` looks on `PATH`, then
  `~/.local/bin/but`, the Homebrew prefixes, `/Applications/GitButler.app/Contents/MacOS/gitbutler-tauri`,
  `/usr/bin/but` and the Flathub launcher `<data>/tools/gitbutler/bin/but`, runs `but --version`, and records the channel: `adea` (installed by Adea,
  per `<data>/tools/gitbutler/adea-install.json`), `app`, `brew` or `system`. Versions below
  `compat.json`'s minimum report `supported: false` and are not driven.
- **Consent-gated install.** `dev.gitbutler.install` only runs after the user clicks Install. It
  reads `https://app.gitbutler.com/installers/info/<os>/<arch>`, accepts installer URLs only on
  `app.gitbutler.com` and `releases.gitbutler.com` over https (no redirects), checks the byte size
  against the reply, verifies the download with `codesign --verify --strict`, and runs GitButler's
  official `but-installer` with no TTY, `GITBUTLER_NONINTERACTIVE=1` and
  `GITBUTLER_VERSION=<tested>` under a 5-minute timeout. Progress is polled through `status`
  (every 700 ms while the window is visible; failed reads back off exponentially to 15 s and the
  poll stops after 10 in a row, until a card tracks the install again); `cancelInstall` aborts it. Adea never installs through Homebrew, never runs a global
  `but agent setup`, and never edits dotfiles. On Linux (aarch64, x86_64) GitButler publishes no
  checksum for `but-installer` (#253), so Install uses GitButler's verified Flathub app
  (`com.gitbutler.gitbutler`) instead. It finds `flatpak` (PATH, then `/usr/bin`, `/usr/local/bin`;
  `flatpak --version` must answer), and without it fails with `gitbutler_flatpak_missing` and a
  pointer to flatpak.org/setup. It then runs
  `flatpak remote-add --user --if-not-exists flathub https://dl.flathub.org/repo/flathub.flatpakrepo`
  and `flatpak install --user --noninteractive --or-update flathub com.gitbutler.gitbutler`
  (Flatpak verifies the download; 15-minute timeout), and writes the launcher
  `<data>/tools/gitbutler/bin/but` (`exec <flatpak> run --command=but com.gitbutler.gitbutler "$@"`),
  which detection also checks. The state reports `installSource: 'flathub'` so the consent card
  names Flathub. Flathub ships GitButler's current release, so the version is not pinned; detection
  still refuses one below the minimum. Windows is not supported. Consent
  (`pending`/`skipped`/`accepted`) persists in `<data>/gitbutler/state.json`.
- **The Worktrees switch.** The `worktrees` desktop preference (`auto`/`on`/`off`, Settings ›
  Source control) is read from `desktop-state/preferences.json`. `auto` is OFF when a supported GitButler
  is installed and ON otherwise. On Windows GitButler is `unavailable`, so `auto` is ON (Worktree);
  an explicit `off` (Local) is kept there too, and `worktreesLocked` is always false. `worktreeCopyEnv` (default on) copies `.env` and `.env.local` into new worktrees in
  addition to `.worktreeinclude`, approving those two secret-like files by the setting itself.
- **GitButler mode** (worktrees OFF, a supported GitButler installed). Sessions run in the main
  checkout. On a session's first prompt the host creates a GitButler branch (`but branch new`,
  `adea/<slug of the session title or first prompt>`) and prefixes the prompt once with a rule:
  stay on that branch; never run `git commit`, `checkout`, `switch`, `merge`, `rebase`, `stash` or
  `worktree`. The branch is kept in `<data>/gitbutler/sessions.json`, so a session resumed after a
  restart stays on it while GitButler still has it. GitButler 0.23.2 no longer ships the `but claude pre-tool`/`post-tool`/`stop` hooks,
  so Adea does their job from the structured updates it already reads for every harness (Claude's
  stream driver and ACP drivers alike): tool-call file locations are claimed by the session that
  made them, and on `prompt_response` the session's claimed files that are still uncommitted are
  committed to its branch with `but commit -b <branch> -m … -- <paths>`. A claimed file that already
  had changes when the turn started commits only the turn's own hunks (its text at turn start against
  its text at turn end, replayed on `HEAD`; `gitbutler/agent-hunks.ts`): the file is written that way
  for the commit and put back, so the person's lines stay uncommitted. A hunk over lines the person
  also changed, a file `HEAD` lacks, a link, or a text that cannot be compared (over 1 MiB, binary, past the
  first 256 changed files) leaves the file uncommitted, as does a file `but` refuses because it
  builds on another branch's lines; the rest of the turn is committed. Files a turn changed
  without a tool location are assigned only when no other session in that checkout was mid-turn
  and no other session claimed them. `but` mutations are serialized per checkout. In this mode
  `dev.git.commit`, `dev.worktree.create` and `dev.worktree.mergeCommit` refuse `invalid_state`:
  GitButler owns commits and branches there.
- **A prompt typed into an Agent TUI** (#344 Q06) never passes through the structured lane. For a
  harness whose own session log the host follows (Claude Code, Pi; `native-transcript.ts`), the
  log's user message creates the session's branch and starts a turn, its tool calls claim paths,
  and its turn end commits, through the same coordinator (`gitbutler/terminal-turns.ts`). The
  branch rule is not prefixed there: ADEA never rewrites what the person types into a TUI. A TUI
  without a readable log (Codex, OpenCode and the rest) still makes no branch, and Sandbox sessions
  never do.
- **Strict CLI contract.** `cli.ts` spawns `but` argv-only (no shell) with `--json` first and paths
  after `--`, validates branch names and repo-relative paths before spawning, and decodes replies
  strictly against the 0.23.2 shapes in `apps/desktop/shell/src/gitbutler/fixtures`. A drifted
  shape is `but_bad_json`; other failures are `but_not_found`, `but_failed`, `but_timeout`,
  `but_not_a_repo` and `but_invalid_argument`.

### Execution prerequisites: Git, GitButler and Docker Sandboxes (#330)

`dev.prerequisites.status`, `dev.prerequisites.install`, `dev.prerequisites.cancel` and
`dev.prerequisites.defer` report and set up what the execution modes need on the machine that runs
the sessions. Every reply is a `HostPrerequisiteReport`
(`packages/types/src/dev-runtime-prerequisites.ts`): the answering machine's platform, CPU and OS
version, one `PrerequisiteStatus` per prerequisite and one readiness per mode. The host side is
`apps/desktop/shell/src/prerequisites/` (service, one provider per prerequisite, `compat.json` for
versions and installer ids); the controller side is `@adea-ai/dev-view/prerequisites`.

- **States.** `missing` (not installed or older than the minimum, `reason: 'outdated'`),
  `unsupported` (OS, version, CPU or virtualization), `action_required` (a permission, a sign-in, an
  OS installer to finish, or an elevated command), `ready` and `failed` (the last check or install
  failed). `install.available` says whether ADEA can install it there; `install.command` is a step
  ADEA shows for the person to copy and never runs (root package installs, group changes,
  `sbx login`).
- **Modes.** Local requires nothing and recommends Git and GitButler; Worktree requires Git;
  Sandbox requires Docker Sandboxes and recommends Git. A mode is `ready` only when every required
  prerequisite is `ready`; otherwise the worst required state wins (`unsupported`, `installing`,
  `failed`, `deferred`, `needs_setup`). A required prerequisite missing from a report counts as
  missing.
- **On the execution machine.** Probes and installers run where the shell runs. A controller sends
  the same operations with a paired or account machine's scope; the peer route
  (`PEER_DEV_OPERATIONS`) admits `status` at the read tier and the rest at the operate tier, runs
  them in that machine's own scope, and audits them there (`dev.machine.manage`).
- **Approved installs only.** `install` requires `approved: true`, sent only from the person's
  click, starts the job and answers at once; status follows it. Each prerequisite has its own job,
  so jobs run in parallel and one failing never stops another. Jobs report a phase, a percentage
  when known and the installer's last line, can be cancelled, and can be retried after a failure.
  A finished job always probes again: detection alone decides `ready`. An installer that exits 0
  but leaves nothing to find is `failed`; one that hands over to an OS dialog (Apple's Command Line
  Tools) is `action_required` / `finish_install` until a recheck finds the tool. `install` refuses
  with `capability_unavailable` where ADEA cannot install (unsupported, or a manual step).
- **Recheck and Not now.** Probes are cached for 30 seconds; `status { refresh: true }` probes
  again. `defer` records Not now per machine in `<data>/desktop-state/prerequisites.json`; it never
  makes a mode ready, and an install clears it. GitButler's own consent, metrics and Worktrees
  preferences are untouched.
- **Git.** Minimum 2.23.0 (`git restore`). macOS: Apple's Command Line Tools through
  `xcode-select --install`; `/usr/bin/git` is never run before `xcode-select -p` succeeds, and a
  Homebrew Git wins over it. Windows: `winget install --id Git.Git --exact --source winget --silent`.
  Linux: the distribution's command (`apt`, `dnf`, `pacman`, `zypper`), shown, never run.
- **GitButler.** Through the GitButler host above: its detection, minimum, consent-gated official
  installer (macOS) or Flathub app (Linux), progress and cancel. Windows is `unsupported`.
- **Docker Sandboxes (`sbx`).** Minimum 0.55.0 (`compat.json`); an older `sbx` is `missing` /
  `outdated`. Docker supports macOS 14 or later on Apple silicon (Homebrew: `brew trust
  docker/tap`, `brew install docker/tap/sbx`, analytics off), Windows 11 on x64 with the Windows
  Hypervisor Platform feature (`winget install --id Docker.sbx`, current user; turning the feature
  on is an elevated command ADEA shows) and Ubuntu 24.04 or later on x64/arm64 (Docker's apt
  repository and `apt install docker-sbx`, shown, never run). An Intel Mac, macOS before 14,
  Windows before 11 or on Arm, and Linux without `/dev/kvm` are `unsupported`; Linux with
  `/dev/kvm` but no read/write access to it is `action_required` with the `kvm` group command.
  Other Linux distributions are never `unsupported` for their distribution alone: Docker
  publishes no package there, but its own binary runs wherever KVM works, so an installed `sbx`
  is checked like anywhere else and a missing one is `missing` (Arch and distributions built on
  it get the community AUR `docker-sbx` command, others Docker's install page). Docker Desktop
  and Docker Engine are not needed; a Docker sign-in is. Readiness is `sbx version` then `sbx ls
  --json --no-input`: a sign-in refusal is `action_required` / `sign_in` (`sbx login`), a
  hypervisor or KVM refusal is `action_required` / `permission`, and anything else is `failed`.
  On Windows the sign-in lives in Windows Credential Manager, which `sbx` reads only from the
  person's interactive desktop session: an `sbx` started over SSH reads as signed out there. A
  Docker Sandboxes daemon restart or upgrade stops every sandbox, detached ones included, and
  their guest processes; ADEA reports each such session as stopped with Restart, never as
  running.

### Execution support matrix (adea#336)

Which execution mode runs where, as the shipped providers and prerequisite checks decide it. The
release-gate record of what has been qualified on each platform, and what is still waiting for a
device run, is [the Dev view execution qualification](../evidence/dev-view-execution-qualification.md).

| Mode     | This computer: macOS          | This computer: Windows 11    | This computer: Linux                                                                    | SSH or paired machine                 |
| -------- | ----------------------------- | ---------------------------- | --------------------------------------------------------------------------------------- | ------------------------------------- |
| Local    | Yes, GitButler recommended    | Yes, without GitButler       | Yes, GitButler recommended                                                              | Yes, in the machine's approved roots  |
| Worktree | Yes (needs Git 2.23.0+)       | Yes (needs Git 2.23.0+)      | Yes (needs Git 2.23.0+)                                                                 | No: worktrees run on this computer    |
| Sandbox  | Apple silicon, macOS 14+ only | x64 with Hypervisor Platform | `/dev/kvm`; Ubuntu 24.04+ supported by Docker, other distributions with Docker's binary | No: the provider serves this computer |

- Sandbox always needs `sbx` 0.55.0 or later and a Docker sign-in on the machine that runs it.
- Local and Worktree run without GitButler everywhere; GitButler has no Windows integration.
- The legacy Worktrees switch never migrates to Sandbox, and no mode ever falls back to another
  mode or machine.
