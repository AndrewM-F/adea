# Spec: Adea Server, the `adea` CLI

Adea Server is the `adea` command: the headless install of Adea, beside Adea Desktop (the app). It
runs Adea on a machine without a desktop session: a server, a VM, a cloud dev
box or a spare Mac. It runs that machine's durable Pi agent headless and pairs the machine with
the person's Adea account. Web and mobile then drive it as remote controls through the end-to-end
encrypted relay, exactly as they drive a desktop machine. Tracking issue: #1721 (M27).

Read this page before touching `apps/desktop/shell/src/cli/**`, the return-link panel in
`apps/web/src/components/desktop-auth-complete.tsx`, or the CLI's packaging.

**Changelog discipline:** a change to the behaviour described here lands in the same commit as the
update to this page (see `../../CONTRIBUTING.md`).

## What it reuses

The CLI is a second composition of the desktop shell's own modules, not a second implementation.
It lives at `apps/desktop/shell/src/cli/` and imports:

| Concern                                    | Module                                                                  |
| ------------------------------------------ | ----------------------------------------------------------------------- |
| Pairing, Pi host, relay, keyring approvals | `pi-device/index.ts` (`createPiDeviceManager`, `resolvePiHostBundle`)   |
| Pinned pi-host bundle and its launch       | `pi-device/host.ts` (through the manager), `pi-device/pi-host-pin.json` |
| PKCE sign-in and the session broker        | `@adea-ai/auth/desktop`                                                 |
| Workspace membership                       | `dev-runtime/channel/identity.ts` (`createCloudIdentityVerifier`)       |
| macOS keychain                             | `dev-runtime/vault.ts` (`createSystemVaultKeyStore`)                    |
| Cloud origin and the build target record   | `apps/desktop/scripts/cloud-config.ts`                                  |

The Pi host itself is the Control Plane's `apps/local-control-plane` pi-host bundle, pinned by
digest. The CLI never edits or forks it.

## Command surface

| Command                                                 | Does                                                                                                                                                                                                                                          |
| ------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `adea login`                                            | Sign in by pasting the return link (see below).                                                                                                                                                                                               |
| `adea login --begin` / `--finish`                       | Sign-in in two runs, for setup over SSH (see below).                                                                                                                                                                                          |
| `adea logout`                                           | Ends the session with the cloud and forgets it locally.                                                                                                                                                                                       |
| `adea workspace list`                                   | Lists the workspaces the account belongs to (`GET /api/workspaces`).                                                                                                                                                                          |
| `adea workspace use <id>`                               | Chooses the workspace this machine serves, only if the listing includes it.                                                                                                                                                                   |
| `adea serve [--port <n>] [--name <label>]`              | Runs this machine's Pi agent until SIGINT or SIGTERM.                                                                                                                                                                                         |
| `adea serve --listen[=lan\|all]`                        | Enables direct pairing for a device-local Pi host or an enabled headless Dev Runtime (see "Direct pairing").                                                                                                                                  |
| `adea pair`                                             | Shows a one-time code a running `adea serve --listen` issued.                                                                                                                                                                                 |
| `adea status [--json]`                                  | Sign-in, workspace, serve state, waiting sessions, headless-unavailable list.                                                                                                                                                                 |
| `adea run "<prompt>" [--model <sel>]`                   | Local check: runs one turn on this machine's Pi agent (see "Local turn check").                                                                                                                                                               |
| `adea model list` / `adea model use <model>`            | Shows the models Octy can run on here, and picks one (see "Models").                                                                                                                                                                          |
| `adea sync on <chats\|artifacts>... [--yes]\|off [...]` | Turns encrypted cloud sync on or off for Octy chats and artifacts (see "Cloud sync").                                                                                                                                                         |
| `adea sessions`                                         | Lists relay sessions waiting for approval, and the approved ones.                                                                                                                                                                             |
| `adea sessions approve\|deny <code>`                    | Answers one waiting session by its exact code.                                                                                                                                                                                                |
| `adea sessions revoke <code>`                           | Revokes one approved session or machine key at once (see below).                                                                                                                                                                              |
| `adea provider list\|add\|rotate\|setup\|revoke`        | Manages this machine's Pi provider keys, read without echo (see below).                                                                                                                                                                       |
| `adea roam [on\|off]`                                   | Shows, or chooses, whether Pi Roam chats run here (see "Pi Roam").                                                                                                                                                                            |
| `adea roam key list\|add\|remove`                       | Manages the provider keys of those chats, read without echo (see "Pi Roam").                                                                                                                                                                  |
| `adea roam model list\|use <provider>/<model>`          | Lists the models those keys offer, and chooses the one new chats start with (see "Pi Roam").                                                                                                                                                  |
| `adea service install [--port] [--name] [--listen]`     | Keeps `adea serve` running as this user (see below).                                                                                                                                                                                          |
| `adea service start\|stop\|restart`                     | Controls the installed service.                                                                                                                                                                                                               |
| `adea service logs [--lines <n>]`                       | Prints serve's last lines from the journal or the service log.                                                                                                                                                                                |
| `adea service uninstall`                                | Stops the service and removes its unit.                                                                                                                                                                                                       |
| `adea update [--check] [--channel <c>]`                 | Installs the newest signed release on its channel (see below).                                                                                                                                                                                |
| `adea dev <subcommand>`                                 | Controls a running local Adea (Dev) instance over its owner-only UDS (`context`, `status`, `pull`, `restart`, `logs`, `focus`, `screenshot`, `shell`, `runtime`, `terminal`, `ui`, `mcp`); also exposed globally via `~/.local/bin/adea-dev`. |
| `adea --version`                                        | The release version (the desktop package version).                                                                                                                                                                                            |

`--secret-store keychain|file` (or `ADEA_SECRET_STORE`) applies to every command. State lives in
`ADEA_DATA_DIR`, otherwise `~/.local/share/adea-cli` (or `$XDG_DATA_HOME/adea-cli`) on Linux,
`~/Library/Application Support/Adea CLI` on macOS and `%LOCALAPPDATA%\Adea CLI` on Windows. It is
separate from the desktop app's data directory.

Windows has no mode bits, so there the access list is the boundary. A data directory the CLI
creates gets an owner-only list (inheritance off, full control for the current user, SYSTEM and
Administrators, inherited by everything inside it). A data directory that already exists must grant
nobody else anything: one that does (for example a folder under `C:\` that inherits
`BUILTIN\Users` read or `Authenticated Users` modify) stops every command with the `icacls`
command that makes it owner-only. The list is read as SDDL through `icacls /save`, so the check
does not depend on the display language. When Adea creates a Pi store on Windows, it assigns
ownership to the account running the host. The pinned Pi host verifies the owner and access list
before opening the store. If an existing store fails those checks, the status reports the refusal
so the operator can correct its permissions.

From a checkout, run it with `bun run --cwd apps/desktop cli -- <command>`.

Releases publish the artifact and the install scripts install it; see "Release and install"
below. `adea update` moves an installed CLI to a newer release; see "Update".

## Headless Dev Runtime

Run `adea serve --listen --dev-runtime` on the machine that should own the projects and
terminals. The same flag is available on `adea service install --listen --dev-runtime`.
`--listen=lan` and `--listen=all` have the usual direct-listener meanings. The
`--secret-store` setting applies to serve and Dev Runtime.

Two routes reach it. The direct pairing route checks every request against the direct-pair
grants. On a machine signed in to a workspace, the account relay route takes the sealed Dev
requests of the account's other machines, browsers and phones, and checks each against the
grant the operator gave that session (`adea sessions approve`). Without `--dev-runtime` a
headless machine refuses Dev requests from the relay.

Serve dispatches admitted requests in process through the same Dev Runtime and owner approval
verifier as the desktop. The server's durable device-local Dev identity and state live
under `<CLI data dir>/dev-host`. Herdr Core uses a session derived from that directory,
which keeps the server's terminals apart from the desktop's. Existing desktop-linked
servers can omit `--dev-runtime` to continue using the desktop's scope and projects.

On Unix hosts without a login runtime directory, Herdr Core normally puts its sockets
beside its session state. If the default holder path would exceed the platform's socket
limit, serve gives Core a stable, owner-only runtime directory under `/tmp`. The Core
session name and durable state directory stay the same.

Stopping serve closes its Dev connection and peer viewers. Herdr Core owns its terminal
processes, so those still running can be reattached on the next start. A host reboot or OS
login-session teardown can end those processes. Saved Dev sessions and available terminal
state can be reopened, subject to Herdr Core recovery and the platform's service lifetime.
Serve logs when Core is ready or when its binary is missing or incompatible. Desktop window
features and second-hop SSH machines are unavailable in this mode. A controlling desktop
can still add independent SSH machines directly.

## Pi Roam

`adea roam on` lets this server run Pi Roam chats that another machine starts, follows and stops.
It is off by default, is kept as `roamTurns` in `cli/config.json`, and needs
`adea serve --listen --dev-runtime`. A running serve follows a change within seconds, so nothing
has to be restarted. `cli/roam.ts` runs the desktop app's own Roam owner
(`pi-device/roam-owner.ts`) without a window, under the headless Dev Runtime's device-local
identity:

- Turning it on installs the pinned Pi Roam (about 420 MB) under `<CLI data dir>/dev-host`, starts
  it on loopback and opens the bridge the CLI ships (`lib/roam-bridge/bridge.mjs`). `adea status`
  and `adea roam` say how it stands. A start that failed is tried again after a minute, then less
  and less often, up to every half hour.
- Turning it off, or stopping serve, first stops every run and then Pi Roam. Chats and files stay.
  `adea service` waits up to a minute for that.
- A machine reaches it with sealed `peer.roam` requests, under the rules of `dev-runtime.md`: only
  a pairing with full control, or an account device the operator approved for this machine's own
  person. `adea pair --view` does not allow it. In the desktop shell, `pi-device/direct-roam.ts`
  gives such a machine the shape of the computer's own Roam. After a lost answer the state is read
  again; a message carries one request id, so it is never run twice.
- Provider keys are entered here only: `adea roam key add <provider>` reads one without echo and
  seals it under the device seed. Serve copies it into Roam's store, replaces it there after the
  next `add`, and removes it after `remove`. Another machine can neither read nor set one. These
  keys are apart from the Pi host's (`adea provider`).
- `adea roam model use <provider>/<model>` chooses the model that new chats start with, kept as
  `roamModel` in `cli/config.json`. Without one, a new chat is refused; no other model is put in
  its place. `adea roam model list` shows what the saved keys offer, as serve last read it.
- An agent that is set to run on this server also runs its turns in this Pi Roam when the desktop
  has its own `roamTurns` on. The desktop asks before the first turn of a conversation: a server
  whose Roam is off, unreachable or without a model gets that conversation in its Pi host instead,
  and a conversation keeps the engine it began on. The conversation and the record of each turn stay
  on the desktop (`roam-turns-paired/<machine id>`). Losing the link does not stop a turn; stopping
  it does.
- Chats here have no ADEA long-term memory, because this server runs no Cortana.

Without `XDG_RUNTIME_DIR`, Pi Roam needs a data directory whose socket path fits the system's limit
(108 bytes on Linux), as the default one does.

Tests: `tests/cli-roam.test.ts`, `tests/roam-turns.test.ts`, `tests/roam-owner.test.ts`, `tests/roam-peer.test.ts`.

## Sign-in without a desktop

`adea login` runs the desktop PKCE handoff ([desktop authentication](./desktop-auth.md)) with one
difference: the return link is pasted instead of delivered by the OS.

1. The CLI makes the attempt (state, nonce, S256 verifier) in memory and prints the
   `/api/auth/desktop/authorize` URL.
2. The person opens it in any browser and signs in. `/auth/desktop/complete` validates the
   callback fragment, tries the `adea://` handoff as usual, and also shows the validated
   `adea://auth/callback?code=…&nonce=…&state=…` link in a read-only field with a copy button. The
   panel warns to paste it only into a terminal the person started.
3. The pasted link goes through `consumeDesktopAuthorizationCallback`, the same check the desktop
   runs (exact target, no credentials, state and nonce match, single use, five-minute expiry).
4. The code is exchanged at `/api/auth/desktop/exchange` with the verifier only this process holds,
   presenting the desktop lane's headers (`Origin: http://127.0.0.1:4789`,
   `X-Adea-Client: desktop`). A copied link is useless to anyone without that verifier.

`adea login --begin` and `adea login --finish` split the same handoff across two runs, for Adea on
another computer that sets this machine up over SSH (where no process stays to read a pasted link).
`--begin` makes the attempt, keeps it in `<data dir>/cli/sign-in-attempt.json` (mode 0600) and
prints `{"authorizeUrl": …}`. `--finish` takes that attempt, removing the file before anything else
so it is used once, reads the return link from stdin, and completes as above. The attempt keeps its
five-minute expiry; a `--finish` with no attempt, or after it expired, fails and changes nothing.

The resulting desktop session is stored in the CLI's secret store (service `com.adea.cli`, account
`desktop-user-session`) through the shared codecs. `adea serve` checks it at start and every hour,
and refreshes it once it is 12 hours old. An offline or refused refresh keeps the current session
until it expires. The machine then reads as signed out: its Pi host keeps running for this machine
only, and nothing reaches it through the relay until `adea login`. An `adea logout` or
`adea login` that lands while a refresh is answered stands: serve reads the store itself, past its
cache, before it saves the rotated session.

## Provider keys

A VPS has no window and a key is never sent to it through Adea, so `adea provider` puts one on the
host from the machine itself (`shell/src/cli/provider.ts`). It reuses the desktop shell's own
provider-key handler (`pi-device/local-credentials.ts`): the key goes from the CLI process to the
Pi host on loopback, signed with this machine's local service key. Which host follows what
`adea serve` runs, never a fallback from one to the other:

- Serving a workspace: the cloud is asked only whether the signed-in account may manage the
  workspace (`GET .../invitations`). It needs a live CLI session and a fresh pairing
  (`update_required` is reported as "run adea update").
- Serving no workspace (the direct-only host `adea serve --listen` pairs on): the key goes to the
  device-local host's vault, the one turns on this machine run with, including those a directly
  paired desktop runs here. No account owns that host, so the operator running the CLI as the user
  that owns the data directory and secret store is its owner (as the desktop window is); nothing is
  asked of the cloud. It is used only when `cli/serve-status.json` reports that very host (its
  `hostWorkspaceId` is the device-local pairing derived from this store's seed); no seed is created.

Either way it needs a ready host (`GET /ready`). A serve that is running but not serving yet is
named with its status, not called stopped. The key is read from a
terminal with echo off, or the first line of piped standard input; it is never an argument or an
environment value and is never printed or logged. Rotation lists first to get the revision, then
sends `expectedRevision`. Only the providers the pinned host can use are accepted: the API-key catalog in
`packages/types/src/model-providers.ts` (`PI_DEVICE_CREDENTIAL_PROVIDERS`).
Tests: `tests/cli-provider.test.ts`.

## Secret storage

The machine's Pi device seed, its relay primary pins and the session all go through the desktop's
`VaultKeyStore` contract. The operator chooses the store; the CLI never moves between stores on its
own.

- `keychain` (default): macOS uses the desktop's `security` adapter. Linux uses the Secret Service
  through `secret-tool` (libsecret). A lookup that exits 1 with empty output is "absent" only when a
  search finds nothing either: a locked keyring gives the same empty lookup, and is refused with a
  request to unlock it. A missing binary, no D-Bus session or any other failure fails closed. A
  first value is written under a lock in the data directory, so two commands started together keep
  one seed. Other platforms have no keychain backend yet.
- `file`: one file per secret under `<data dir>/secrets`, named by the SHA-256 of the slot, holding
  base64, written atomically (temp file, fsync, rename). The directory must be mode 0700 and every
  file mode 0600, owned by the current user and not a symlink. Anything else is refused, never read
  and never repaired. A secret file is opened without following a link (`O_NOFOLLOW`, and
  non-blocking so a FIFO cannot hang it) and its owner and mode are checked on the open descriptor,
  so a link swapped in after a check is never read. On Windows the `secrets` folder gets an
  owner-only access list when the store creates it, and the folder and every file must grant no
  other principal than the current user, SYSTEM and Administrators; a link or junction is refused,
  and the opened file must be the file that was checked. This protects against other local users, not against root or anyone who can
  read the owner's files; use it where no credential store exists.

Every store reuses one slot's last successful read for at most 30 seconds
(`CLI_SECRET_READ_CACHE_MS`), since a keychain read spawns `security` or `secret-tool`. A set or
delete in the same process drops it at once; a write by another `adea` process (a logout while serve
runs) is seen within 30 seconds.

When the chosen store cannot answer, the command stops with a fixed message that names
`--secret-store file`. An explicit choice is remembered in `cli/config.json`, so a later service
unit uses the same store.
A `cli/config.json` that is damaged or cannot be read stops every command and is never written over,
since taking it for empty would open the other store and make this machine a new identity; a running
`adea serve` keeps the choices it last read. Choices a newer version added are kept on each write.

## Bind policy and remote access

- Without `--listen`, `adea serve` opens no listener of its own. The Pi host binds `127.0.0.1`
  only (`CONTROL_PLANE_BIND_HOST`, set by `piHostEnvironment`), on port 3210 unless `--port` says
  otherwise. Nothing binds beyond loopback. `--listen` is the one exception, and it never widens
  the Pi host: see "Direct pairing".
- The desktop shell's loopback trust (launch bootstrap, `/__adea/*` channel) is not served at all,
  so no loopback-only trust can reach a non-loopback origin.
- Browsers and phones reach the machine only through the relay. Pairing is the existing
  `local_device` runtime node registration (`pi-device/pairing.ts`); it is visible in Settings ›
  Machines and revocable there. A revoked node stays revoked. Adea refuses commands to it at
  once and closes its relay socket with code 4403. A refused or revoke-closed socket makes the
  machine ask about its pairing right away (at most once a minute), not at the hourly check, and
  `adea serve` and `adea status` then say it was revoked. Its Pi agent keeps running for this
  machine only, and its data stays in place.
- A relay session can send commands only after one of the workspace's manager devices approves its
  key (see "Manager devices" below). Every manager sees the request and the first answer wins.
  When this machine is a manager, the request is written to `cli/relay-approvals.json`
  and announced on stderr with both codes. `adea sessions approve <code>` approves it only while it
  is waiting, by recording the decision for that request in `cli/relay-decisions.json` (each file
  has one writer, so neither side can drop the other's change); no answer within two minutes
  declines it, and the browser can ask again.
  An explicit `adea sessions deny <code>` for a machine signs a denial receipt
  that the requesting desktop can verify and retry. A headless requester can ask
  again after the receipt expires.
- On a manager device, `adea sessions` also lists the approved keys, by the code the operator
  compared, which a running serve copies from the signed keyring into `cli/relay-sessions.json`.
  `adea sessions revoke <code>` records the code in `cli/relay-revocations.json` (written only by
  the CLI) and waits. Serve's next approval round, within five seconds, revokes it with
  `revokeRelaySessionKey`: the entry stays in a new signed revision marked `revokedAt`, the revision
  is published and the content key rotates, so the key reaches no machine and reads no newer
  content. Revocations and approvals run one at a time, so revisions never race. A refused
  publication stays requested and is retried. Without a running serve nothing can sign the
  revision; the command says so and exits 1.

## Manager devices

A workspace's sender keyring is anchored at its genesis machine: the first paired machine, which
signs the first revision and whose key every machine pins at pairing (`pairing.relay.primaryDeviceId`
and `primarySigningPublicKey` keep their names and values). From keyring version 2 any **manager**
device may sign: each revision carries a hash-linked chain of manager certificates, each signed by
a manager of the revision before it, so every machine verifies a revision from the pinned genesis
key, never from Adea's word. Each version 2 revision also names the digest of the revision before
it (`previousKeyringDigest`), and a key revoked in it says so (`revokedInRevision`).

Each machine keeps the **head** of the newest keyring it accepted (`<keyring>.head.json`: version,
revision, digest, last manager certificate and every revocation), written after the keyring and
kept when the keyring file is lost. A keyring is taken only when it extends that head:

- its revision is not lower, nor more than 1,000 (`MAX_KEYRING_REVISION_STEP`) ahead;
- at the same revision it is the same keyring, and one revision on it names the head's digest, so
  Adea cannot show two machines two keyrings at one revision;
- after a version 2 keyring, never a version 1 one;
- every key the head lists as revoked stays revoked, as it was;
- its manager chain still carries the head's last certificate, and any newer certificate took
  effect after the head's revision, so a manager removed since, the genesis machine included,
  cannot sign a branch. Removing the genesis machine from the managers, or revoking it, takes its
  signing power away on every machine that saw that change.

The chain keeps the newest 64 certificates (`MAX_KEYRING_MANAGER_CERTIFICATES`) under absolute
indexes; older ones are dropped. A machine that holds a head follows the compacted chain from it;
one that falls more than 64 manager changes behind must pair again.

A machine that has accepted no keyring yet takes the head Adea returns when it pairs
(`piHost.relay.keyringHead`), and its Pi host extends the head its desktop accepted
(`PI_HOST_RELAY_KEYRING_HEAD_FILE`). **Remaining trust on first use:** a brand-new machine trusts
Adea for that head, as for the genesis key itself; a lying Adea could hand it a branch the genesis
key signed after the genesis was removed. Machines that accepted a keyring are never fooled, and
revoking the genesis machine in Settings › Machines warns about this. If the genesis machine is lost
or stolen, set the workspace up again from another machine.

- Approving a machine never makes it a manager. The genesis machine asks its person once, in
  Settings › Machines, which of their other live, full-access machines manage beside it (all checked,
  one Confirm; `relay_manager_choice`, `relay_choose_managers`); otherwise only an explicit "Make
  manager" does.
- A recovery key approves a new machine of the owner's when none of their approving machines is
  online (adea#322). It is one more keyring manager, a device whose id starts with `recovery-key.`,
  whose keys come from a 32-character code a manager machine shows once in Settings › Machines
  (`relay_recovery_key_create`; a new key revokes the old one). A waiting machine types it
  (`relay_recovery_key_use`): the recovery key signs the revision that adds that machine as a device
  and manager, and wraps it the content key. It needs the code and the owner's sign-in, and is never
  listed as a machine. A waiting machine says when every approver is offline, from relay presence.
- The first second manager makes the keyring version 2, which releases before
  `KEYRING_V2_MINIMUM_SOFTWARE_VERSION` cannot read. It waits, answering `outdated` and listing the
  machines to update, until every live machine Adea lists runs that release or newer.
- Any manager can approve or deny a machine or session, revoke a key, and make another device a
  manager or stop it managing (Settings › Machines, or the desktop commands
  `relay_device_set_manager` and `relay_device_revoke`). The last manager cannot be removed, and a
  manager cannot revoke itself. While a manager asks its person about a request it reads the list
  again every 30 seconds, and takes the question back once the request is gone (answered on another
  manager, or expired); a relay that stops takes back its questions too and removes no request.
- A manager keeps a revision it signed only once Adea took it. When Adea answers 409, it reads the
  newest keyring, which must extend the one it holds and be newer, and signs its change again on
  top; a 409 that comes with an older keyring, or a branch, is refused and nothing is kept.
- Adea keeps a published keyring only when the stored one verifies and the new one extends it
  (revision, digest link, revocations, manager chain), never a lower revision nor a second keyring
  at a stored revision; two managers publishing at once are told apart by the stored revision they
  built on, and the later one re-reads and signs its change again.
- A machine waiting for approval shows its code and the paired managers by name ("Approve on any
  of: MacBook Pro, omarchy"), from `GET relay/keyring?approvers=1`.
- The genesis machine need not stay a manager, or paired: the pin never moves.

Each machine also keeps its own control grants for the keys the keyring approves
(`pi-device/account-control-gate.ts`, the same store as direct pairing, `via: account`), kept by
the signing key (`key:<senderKeyId>`). The first command a listed key with no grant here sends asks
this machine's person ("<device> wants to control this machine", with its access); until they
answer, its commands are refused with 403 `CONTROL_GRANT_PENDING`. Approved, the key gets the access
the keyring gives it; denied, a revoked grant records the answer in one write, so a crash or a full
disk never leaves a denied key with access. An approval that could not be saved is asked for again. Only a command whose signature
verifies against the keyring asks, so Adea cannot raise a prompt in another key's name. After that
the grant here decides, so a grant revoked or narrowed to view on this machine stays so whatever
the keyring says. Keys the keyring approved before this machine first ran a gate (`installedAt` in
the grant store) are carried in once, without asking; a key approved later is asked about. A prompt
left unanswered is not raised again for that key for ten minutes, and a key denied here is never
asked about again.

## Direct pairing

With `adea serve --listen`, Adea Desktop can pair with the machine over the
network. A signed-in server also needs `--dev-runtime` to accept direct Dev pairing.
Nothing changes without the listener flag, and Adea Desktop never starts a
listener on its own. In Adea Desktop, paste the `adea-pair:` line that `adea pair` prints into
Add machine (Settings › Machines, or the Agents pane): the button turns to Pair, and the machine is
listed with a link mark under SSH and direct (docs/specs/dev-runtime.md, "Directly paired
machines"). Its `peer.hello` answers carry `install: { kind: 'server', version }`, serve's own
release, which Settings › Machines › Your machines shows as an `Adea Server v<version>` chip beside
`Direct pair`.

- Scope: `--listen` binds the 100.64.0.0/10 address that `tailscale ip -4` reports, or, when that
  command is missing, the one on Tailscale's own interface (`tailscale0` or `Tailscale`). The same
  range is also carrier-grade NAT, so an address in it that Tailscale does not confirm never
  counts; on macOS, where Tailscale's interface is an unnamed `utunN`, serve stops when the command
  cannot confirm it, and two candidates stop serve rather than being guessed between.
  `--listen=lan` binds the first RFC 1918 address that is not a container bridge, VM network or
  tunnel. `--listen=all` binds every interface; its invite lists only LAN and Tailscale addresses
  (never container bridges), and serve warns when a public address is bound too. Port 3290, or a
  free one when it is busy. Serve logs the bound routes at start and records them in `cli/serve-status.json`. A
  scope with no address on the machine stops serve with exit 1.
- Direct pairing uses the device-local keyring (`pi-device/local-pairing.ts`). On a signed-in
  server with `--dev-runtime`, direct grants reach the server's device-local Dev Runtime. The
  account Pi host and its content keys remain accessible through the account relay and its separate
  grants. The server lists direct and relay sessions together for `adea sessions revoke`.
- Routes (`pi-device/direct-listener.ts`): `POST /v1/pair/hello`, `/v1/pair/share` and
  `/v1/pair/confirm` while a code is live; `GET /v1/relay/keyring`, the signed keyring (public keys
  only); `GET /v1/relay/content-keys/<session key id>`, that session's workspace content key wraps
  (`pi-device/direct-content-keys.ts`: sealed to the session and signed by the machine's primary key,
  an empty list for a key the keyring does not list as approved, and a new version after each
  revocation that the revoked key never receives); `POST /v1/relay/envelopes`, forwarded
  unchanged to the loopback Pi host, with the relay client's size and time limits; and
  `POST /v1/direct/dev`, Dev work a paired app asks of this machine (adea#315, below). Anything else is 404, a request carrying an `Origin` header (a
  web page) is 403, and a `Host` other than an advertised address is 421, so DNS rebinding cannot
  reach the routes. Pairing bodies are capped at 4 KiB and envelopes at the relay limit; every body
  must finish within 10 seconds with no gap over 2 seconds. An envelope body must also keep up
  64 KiB a second after its first second (up to its declared length). Envelope bodies being read
  are capped at 2 MiB per network (a /24, or a /64 for IPv6) and 32 MiB in all, and a body over
  those budgets is refused with 503 and `retry-after: 1`. 32 envelopes are forwarded at once, and
  an envelope takes a forward slot only once its body is read. Each address may send 20 pairing
  and 600 relay requests a minute and hold 4 requests open; Dev requests are counted apart: 900 a
  minute and 8 open per address, 16 answered at once in all, envelopes up to 256 KiB. The keyring read is
  public: it shows the workspace and principal ids, and how many sessions are paired and when.
- Code: `adea pair` asks the running serve for one through `cli/direct-pair-request.json`; serve
  answers in `cli/direct-pair-code.json` (owner-only), which `adea pair` removes as it prints it.
  The code is ten Crockford base32 symbols (50 bits), lives ten minutes, pairs one session, and
  allows five runs: each run is one online guess. It never reaches serve's log, and the file is
  removed after 20 seconds if `adea pair` did not take it; a request older than 15 seconds is
  ignored. A new `adea pair` replaces the live code. Each address holds one waiting run, and when
  all four slots are taken the oldest gives way, so hellos cannot lock the code's holder out. One
  network (a /24, or a /64) may spend two of the five runs, so a stranger on the LAN cannot spend
  them all; five bad shares from several networks do burn the code, which an attempt-limited PAKE
  cannot avoid. The log names the address of each failed attempt.
- Pairing (`packages/types/src/direct-pair.ts`) runs CPace (`packages/types/src/cpace.ts`,
  draft-irtf-cfrg-cpace-21, ristretto255 and SHA-512, with the draft's key confirmation) keyed by
  the code. The sid hashes both sides' fresh nonces. CI lists the protocol version, the session's
  signing and encryption keys and label, and the machine's workspace, device id and primary key,
  so nobody without the code can swap any of them. Adea checks the machine's tag before it sends
  its own. Only after the machine checks Adea's tag does it burn the code and sign a keyring
  revision listing the session (`pi-device/direct-keyring.ts`) as a session key of the machine's
  own person. That is owner access: besides running work, it can answer the machine's approval
  prompts, as the person's own desktop window can.
- The direct keyring is the loopback keyring's two keys plus the paired sessions, signed by the
  same primary key at revision 3 and up (`keyring-origin.ts`), kept at
  `components/pi-relay/<workspace>.direct-keyring.json`, with the highest revision signed kept
  beside it and a last good copy in `<file>.bak`, written before the file. A damaged, deleted or
  older file is restored from that copy only when the copy verifies and is not older than the
  highest revision; otherwise it is refused, never signed again from revision 3. The listener
  hands the keyring to the Pi host before forwarding, a forward that follows a revocation waits for
  the revoking revision, and while the host holds a newer revision than the file nothing is
  forwarded and serve logs it. The revision floor lives in the same data directory, so restoring
  an older backup of that directory brings back the keys it held, revoked ones included. After a
  restore, run `adea sessions` and revoke again any session that should stay gone.
- Dev work (adea#315, `pi-device/direct-dev.ts`, `packages/types/src/peer-dev.ts`): a paired app
  sends a `device_request` envelope, sealed and signed as relay sessions do, naming
  `POST /v1/dev/peer` and one listed operation, valid two minutes. Serve opens it with the
  protocol's own helpers (signature, keyring, target, replay). Replay reservations are kept in
  `components/machines/dev-replay.json` (owner-only) until they expire, so a restart forgets none,
  and at most 20,000 are held (beyond that, or when the file cannot be written, 503
  `RELAY_DEVICE_BUSY`, and the request is not remembered). An envelope issued before
  this serve started is 409 `RELAY_ENVELOPE_REPLAYED`, and one valid for longer than two minutes
  is 400 `PEER_DEV_LIFETIME`. Serve then checks the sender's control grant for every request:
  none is 403 `CONTROL_GRANT_REQUIRED`, a revoked one `CONTROL_GRANT_REVOKED` (from the very next
  request, before the keyring revision drops the key), and a `view` grant (or a content-scope key)
  is 403 `CONTROL_GRANT_VIEW_ONLY` for every `operate` operation. Listed operations: `peer.hello`
  (the machine's Dev scope and label), project, worktree, session and terminal lists and reads, and
  `peer.terminal.read` for `view`. Starting, renaming, launching, resuming, archiving, restoring or
  deleting sessions requires `full`, as does creating, resizing, signalling or writing to a
  terminal. Creating a worktree, listing file metadata, reading a file window, searching text and
  reading Git status, diffs or history from a checkout or sandbox also require `full`. File windows
  carry at most 96 KiB of bytes as base64 inside the sealed reply. Saving text requires
  `full` and carries up to 32 KiB as base64 in the sealed request. The host uses its
  existing checks for file identity and atomic replacement. When the Sandbox provider is ready,
  the peer hello advertises Sandbox sessions to full grants. The controlling desktop
  checks the server's prerequisites and waits for the session's guest before opening its terminal.
  Sandbox status and Git staging and unstaging on the owning host require
  `full`. Anything else, an unknown
  key, or a body over 64 KiB is 400 `PEER_DEV_INVALID`. One paired key holds at most six requests
  open at once, from however many addresses (429 `RATE_LIMITED`). With `--dev-runtime`, admitted
  requests go to the server-owned Dev Runtime in process. Otherwise admitted requests go to the
  Adea app on the same machine over a loopback bridge (`pi-device/peer-dev-bridge.ts`): the app listens
  on 127.0.0.1 on an OS-chosen port and writes the port, its pid and a fresh 32-byte key to
  `components/machines/dev-bridge.json` (owner-only), which it removes when it quits. The key
  never crosses the socket. Per request serve checks the pid is alive, sends a fresh nonce to
  `/v1/peer-dev/challenge`, and goes on only if the listener answers its own nonce with
  HMAC-SHA256(key, "app", both nonces); the request carries HMAC(key, "serve", app nonce, body),
  each app nonce is taken once within ten seconds, and serve seals only an answer whose
  HMAC(key, "answer", both nonces, status, body) verifies. So a process that took the port after
  the app died learns nothing and cannot answer. While the app is closed (no file, or its pid is
  gone, or the proof fails) serve answers 503 `PEER_DEV_HOST_OFFLINE`; a bad answer MAC is 502. When the
  app had the request and its answer was lost, a change is answered 502 `RELAY_OUTCOME_UNKNOWN`, since
  it may have run, and a read 503. A harness launch or probe waits up to 59 seconds for the app and
  any other request 9. The app checks
  the tier again and runs the request in its own Dev scope (docs/specs/dev-runtime.md, "Dev work
  on machines this app controls"). The answer is sealed to the sender and signed by this machine's
  device key. Serve logs each request that changes something with the grant's label and status,
  never a body.
- `adea sessions` lists the paired sessions, and `adea sessions revoke <code>` revokes one within a
  second: the entry stays in a new signed revision marked `revokedAt`, and the host refuses the
  key's next envelope. Work the host already accepted runs to its end. A revoked key is never
  listed again.
- Control grants (adea#313, docs/specs/dev-runtime.md, "Control grants"): approving a pairing also
  records a grant in `components/machines/control-grants.json`. `adea pair --view` issues a code
  whose session only reads history: its key is listed with the content scope, and the listener
  refuses its envelopes with 403 `CONTROL_GRANT_VIEW_ONLY` before they reach the host. An envelope
  whose sender has no grant, or a revoked one, is refused the same way (`CONTROL_GRANT_REQUIRED`,
  `CONTROL_GRANT_REVOKED`). The first round with grants carries every session already listed in as
  a grant with the access it had. Revoking a grant revokes the key in the next keyring revision.
- Both ways: `POST /v1/pair/reverse-offer` takes a paired session's offer to be controlled from
  here (`pi-device/direct-reverse-offer.ts`): signed by that session's key, which must be live in
  the keyring and hold a live grant, sent as one authenticated relay command (`metadata_command`,
  the protocol's HPKE seal and signature, valid five minutes) to this machine's device key, with a
  pairing code for the offering machine's own listener inside. An offer already opened is never
  asked about again (the same replay file as Dev work). It is capped like a pairing body and counts against the pairing rate. Serve answers
  202 and asks its operator: the offer waits in `adea sessions` under the offering session's code
  until `adea sessions approve|deny <code>`, two minutes at most. Approving pairs this machine to
  the offering one with that code and keeps the link sealed in `pi-device/direct-machines.json`;
  the offering machine's listener records its own grant for this machine. Four offers may wait at
  once, one per session.
- The desktop app dials only the addresses in the invite: IP literals in their usual spelling, never
  loopback, link-local or host names.
- The transport is plain HTTP. Every envelope is sealed and signed end to end, as through the
  relay, and CPace is safe over an open channel. An observer on the path sees sizes and timing,
  which is why the default is the Tailscale address, where WireGuard encrypts the path. Direct
  sessions have no content key wraps yet, so they run work but do not read synced history.

## Background service

`adea service install` runs the same `adea serve` command (with `ADEA_DATA_DIR` pinned, and `--port`
or `--name` passed through) under the platform's per-user service manager. It never runs as root.
An installed CLI is named by its stable launcher, the `adea` link in `ADEA_BIN_DIR` (or the
`bin\adea.cmd` shim on Windows) when that entry is the installer's, never by a versioned release
directory; `adea update` repoints the launcher, so the unit runs the new release at its next start.
A checkout run is named by its runtime and script.

| Platform | Unit                                                     | Started by                                            |
| -------- | -------------------------------------------------------- | ----------------------------------------------------- |
| Linux    | `~/.config/systemd/user/adea.service`                    | `systemctl --user enable --now`; `Restart=on-failure` |
| macOS    | `~/Library/LaunchAgents/dev.adea.cli.plist`              | `launchctl bootstrap gui/<uid>`; `KeepAlive`          |
| Windows  | Task Scheduler task `Adea CLI` running `cli/service.cmd` | `schtasks /Create /XML cli/service-task.xml`, `/Run`  |

Before reopening an existing Pi store, serve checks for a process holding it: with `lsof` on
macOS, and on Linux with `lsof` when it is on the service's PATH or from `/proc` when it is not,
so Linux needs no extra package. A service that cannot inspect the store logs why and retries.

The unit file is written with mode 0600 and the service runs with a 077 umask. Before writing it,
install opens the chosen secret store, so a keychain that cannot answer without a terminal stops
the install and names `--secret-store file`. A failing service manager command is reported
verbatim and the install exits non-zero. Installing over an existing unit replaces the running
service: on Linux the unit is restarted after `enable --now` (which leaves a running unit on its
old command line), on macOS the loaded agent is booted out before `bootstrap` (which refuses a
loaded label), and on Windows the running task is ended before `/Run` (a no-op while it runs).
Systemd arguments holding `%` are quoted with the `%` doubled, so no specifier is expanded.
On Windows the task is registered from a task XML (UTF-16), not `/SC ONLOGON`, which means any
user's logon and needs an administrator: its logon trigger and principal both use the current
access token's user SID from System32's `whoami.exe`. The CLI refuses installation if it cannot
read that SID. The task uses `LeastPrivilege` and has no time limit, so a standard user can install
it. It runs the script through `conhost.exe --headless`, so serve has a console and no window: a
script run bare opens a terminal window that ends serve when it is closed and adds about a second to
every start. It asks for priority 5, an ordinary process; Task Scheduler's default runs serve, its Pi
host and its terminals below normal. An installed service takes both at its next `adea service
install`. `schtasks.exe` is run by its absolute path under
`%SystemRoot%\System32`, never from PATH. `uninstall` removes the XML with the script. When
`--listen` is set on Windows, `install` also opens an inbound Windows Defender Firewall rule
(`Adea CLI Direct`) for TCP 3290 via `%SystemRoot%\System32\netsh.exe` (or prints the exact
Administrator `netsh` command when not elevated), and `uninstall` removes that rule best-effort.
On Windows, the service command first asks the current serve instance to stop through the CLI data
directory and gives it up to eight seconds. Serve closes its peer connections and Pi host, and Herdr
Core retains its terminals for the next start.

For an older or unresponsive serve, `schtasks /End` ends the task script. If serve remains running,
the CLI stops its process tree with `taskkill /T /F /PID`. That fallback can terminate terminals.
The CLI verifies the target against the fresh serve lock and the matching status. It waits up to
15 seconds after the fallback for the process to exit and the Pi host to stop answering
`GET /ready`. Otherwise it reports the remaining PID and exits non-zero. Serve itself reports only `stopped`
once it begins to stop, never the host exiting under it as "not serving yet".
A task has no console, so the script appends serve's output (stdout and stderr) to
`cli\serve.log` in the data directory, beside the script, as launchd does on macOS; install creates
it owner-only and never truncates it, and uninstall leaves it. Serve never logs a secret.
Each serve line starts with its time in ISO-8601 UTC (`2026-11-29T10:00:00.000Z adea: ...`). A
serve that taskkill ended cannot say so itself, so uninstall and reinstall append its
`stopped (ended by adea service uninstall|install)` line once it is gone; a signalled serve writes
`stopped` itself. When the Pi host names why it cannot start (for example
`PI_HOST_STORE_INSPECTION_UNAVAILABLE: unsupported_platform`), serve's line and `adea status` show
that code (`host_not_ready (<code>)`) instead of the generic "store may be damaged" guess. A store
another process holds reads `PI_HOST_STORE_HELD: in use by pid <n>`; a host that refuses to run
names its own code, such as `PI_HOST_DATA_DIRECTORY_NOT_PRIVATE` (only the code is kept, never the
message, which can name local paths). A host that dies at startup because its port is taken (a
`service.fatal` caused by `EADDRINUSE`, for example a second `adea serve` on the same machine under
another user) reads `PI_HOST_PORT_IN_USE`, and serve's line says to stop the other one or pick a
free `--port`. The reason clears once the host is ready.
`adea service install --listen[=lan|all]` puts `--listen` on the unit's `adea serve`, for a
machine paired directly. `adea service start|stop|restart` act on the installed unit (refused when
none is installed): `systemctl --user start|stop|restart`; on macOS `bootout` to stop and
`bootstrap` (tolerated while loaded) plus `kickstart` to start (`kickstart -k` restarts); on Windows
`/End` and `/Run` after asking serve to stop. `adea service logs [--lines n]`
prints the last lines (200 by default, at most 5000) from the journal (`journalctl --user -u
adea.service -o cat`) or the service's log file. Adea on another computer runs these over SSH from
a machine's page in Settings › Machines.
On Linux a user unit runs while the user is logged in;
`loginctl enable-linger <user>` keeps it running at boot, and the install says so. `uninstall`
stops and disables the unit, tolerating one that is already stopped, then removes the file.

Adea Server and Adea Desktop on the same Mac share the `com.adea.desktop.pi-device` keychain
service, so they are the same runtime node. Do not run both at once; if you must, give the CLI
another `--port`.

## Models

A provider key is only a credential. The Pi host runs Octy on a model connection registered from
it, and on the workspace's default models. After `adea provider add` or `rotate` saves a key, the
CLI sets up its models the way the desktop app's Settings › Providers does
(`packages/workspace-ui/src/provider-model-setup.ts`). It registers the key's connection, moves any
saved defaults off connections the new one replaces, gives a workspace with no lead model the
provider's starting model, and then revokes replaced connections that nothing uses. When that
cannot finish, the key stays saved and the command exits 1, naming `adea provider setup <id>`,
which runs the same setup again. Without it a headless machine had no way to make its key usable,
and every turn stopped with `PI_LEAD_MODEL_NOT_READY` (`MODEL_UNAVAILABLE`).

`adea model list` prints the ready models of the host's active connections as `provider/model`,
and marks the one Octy runs on. `adea model use <model>` makes it Octy's lead model: the other
roles keep their saved models, and a role with none follows the lead. A model that more than one
provider offers is named as `provider/model`.

These calls are the same sealed relay calls a browser makes, signed as this machine's own device
key in the session `adea run` opens, so they need `adea serve` running.
Tests: `tests/cli-model.test.ts`, `tests/cli-provider.test.ts`.

## Local turn check

`adea run "<prompt>"` checks that this machine's own Pi host can run a lead turn, for setting up a
headless machine (adea-ai/adea#258). It needs `adea serve` running. It reads the sender keyring the
host holds, verifies it along the manager chain from the genesis machine this one pinned when it
paired, and signs as this
machine's own device key, which that keyring lists. The prompt goes straight to the host on
loopback; Adea is not involved, and the turn is not recorded in the workspace. It prints the reply
and exits 0, or exits 1 with the code the host or the check stopped with.
`--model msel_<id>:<revision>` asks for a model selection already made.

How the prompt is sealed depends on the host. When it opens the workspace content keys from this
machine's wraps (`GET /v1/device` reports `features.contentKeyWraps`) and the workspace is not
this machine's own device-local one, the prompt is sealed under the workspace content key, from the
same wraps, as a browser's would be. Otherwise it is a local check, sealed with this machine's own content-key
root: it proves the host takes, runs and answers a turn, not that it can open workspace content.

## Content keys on every machine

No machine holds the workspace's content keys alone. A manager device makes each new version as a
random key, wraps it to every live key in the keyring (itself included) and publishes the wraps
through Adea; any manager reads its versions back from the wraps addressed to its own key. Every
machine running a Pi host (`adea serve` on a VPS, or a desktop, the genesis machine included) keeps
the wraps made for it in `components/pi-sync/<workspace>.wraps.json`. It fetches them when the host
starts and every membership round, and keeps only the ones a manager of the keyring it verified
signed for this machine's key (or a former manager whose entry is still live). The genesis machine
also writes in the versions it derived from its own content-key root before managers existed
(`derivedThrough` in its content-key state), so its host opens history from then too. It names
that file to its host as `PI_HOST_RELAY_CONTENT_KEY_WRAPS_FILE`. A host with the
`contentKeyWraps` feature opens them and uses only those keys (adea-ai/adea#266), and picks up a
rotation from the file without a restart. An older host ignores the variable.

## Headless-unavailable features

The browser pane, computer use, native notifications, window focus and the native updater have no
headless equivalent. `adea status` lists them as unavailable; nothing in the CLI calls them. The
CLI updates itself with `adea update` instead of the desktop's native updater.

## Serve lifecycle

`adea serve` writes `cli/serve-status.json` (pid, status, workspace, host port) on every status
change. It holds `cli/serve.lock` (created exclusively, touched every 30 seconds) and refuses to
start while another serve holds it; a lock whose pid is dead or that has not been touched for two
minutes is taken over. It reconciles every 30 seconds, so sign-in, workspace changes and pairing
retries take effect without a restart. A background step that fails is logged and retried; serve
refreshes its session at start and hourly once the session is 12 hours old. The
statuses are the Pi device's own (`idle`, `running`, `no_bundle`, `insecure_cloud`,
`credential_store_unavailable`, `relay_primary_changed`, `relay_pin_unreadable`,
`relay_pin_not_saved`, `pairing_*`) plus `starting` and
`stopped`.

A repo run has no pinned Pi host bundle and reports `no_bundle` unless `ADEA_PI_HOST_BUNDLE` and
`ADEA_PI_HOST_BUNDLE_SHA256` name one. A packaged install keeps the bundle at
`pi-host/pi-host.js` and the build target record (`adea-desktop-target.json`) beside the entry;
only a `release` record makes it a release build, which ignores the bundle override.

## Cloud sync

`adea sync on chats` and `adea sync on artifacts` (or both at once) make this machine a device-sync
client like a second desktop: `adea serve` starts the desktop's own sync engine (`pi-device/sync`),
which sends the Pi host's session history, or the files in `~/Adea/Artifacts`, only as ciphertext.
Everything is off by default. The command first says what is stored on Adea's servers and what Adea
can see, and turns it on only with `--yes`. A headless machine keeps no coding agent history, so it
has no switch for it. The choice is kept in `cli/config.json` (owner-only); a running serve picks a
change up on its next 30-second reconcile. `adea sync off [chats|artifacts]` stops sending one or
both; what was sent stays. The copy is deleted from the desktop app of a computer that manages the
workspace; a serve that finds it deleted turns sync off in `cli/config.json`. A new machine's first sync asks the workspace's manager devices to approve
it, as for a second desktop. `adea sync` and `adea status` show what is on. The folder that
`adea sync use` chose in earlier versions is no longer synced and is left as it is.

## Artifact

`bun run --cwd apps/desktop cli:build [out dir]` (`apps/desktop/scripts/cli.ts`) builds the CLI for
the platform it runs on, into `apps/desktop/dist-cli/` by default:

```
adea-<version>-<macos|linux|windows>-<arch>/
  bin/adea (bin/adea.cmd)        runs lib/adea.js on lib/bun; follows a symlink on PATH
  lib/bun (bun.exe)              the build host's pinned Bun, which the Pi host also runs on
  lib/bunfig.toml                empty: the launcher names it, so Bun reads no other config
  lib/adea.js                    the CLI, bundled for Bun
  lib/chunks/adea.*.js           its per-command modules, loaded when a command runs
  lib/pi-host/pi-host.js         the digest-pinned pi-host bundle (stage-shell.ts)
  lib/roam-bridge/bridge.mjs     the pinned Pi Roam bridge, the same file the desktop app ships
  lib/adea-desktop-target.json   the build target record
  manifest.json                  sha256 and size of every file
```

`ADEA_APP_RELEASE_VERSION` (set by the release workflow) is the version the artifact is named for
and the bundle reports from `adea --version`; without it the desktop package version is used.

It has the packaged desktop's runtime layout without CEF. The Pi host runs on `process.execPath`,
which is the bundled Bun, as it does in the desktop app. The target record uses the desktop's
rules: `ADEA_DESKTOP_RELEASE_BUILD=true` makes a `release` build on the canonical origin, and
anything else is `local` (loopback) or an explicitly allowed `hosted-dev`. A release build stops
before bundling if the pi-host pin is empty. The release matrix builds one artifact per platform
on that platform's own runner.

The same artifact stages pinned Herdr Core under `lib/herdr-core`, with its verified
companion files and stage record. The CLI manifest covers the entire directory.

## Release and install

`bun run build:release` builds the CLI after the desktop bundle into `apps/desktop/dist-cli/release`.
The framework's command artifact support (`commandArtifacts.cli` in `release-config.json`) packs it
as `adea-cli-<tag>-<platform>.tar.gz` for macOS and Linux on arm64 and x64 and Windows x64, qualifies the
exact staged archive (`--version`, `status`, a short `serve` stopped by SIGTERM, from a clean home
with the file store), and signs `cli-<channel>-<platform>.json` descriptors under the
`dev.adea.cli` identity with the desktop release key. `ADEA_INSTALL=server` (or `cli`, its old
name) makes `install.sh` and `install.ps1` install it and put `adea` on PATH ([releasing](https://adea.dev/docs/reference/adea/releasing/#terminal-install)).
On Windows, `adea.cmd` resolves the installed launcher directory for both absolute paths and
quoted names found on PATH. It passes arguments to the bundled Bun runtime and returns its exit code.

## Update

`adea update` (`shell/src/cli/update.ts`) reads the desktop release feed
(`https://adea.dev/releases/adea/`, `releaseFeed` in `release-config.json`) with the desktop
release's signed-update policy:

1. It reads `channels/<channel>.json` through the framework's release discovery, then the
   channel's descriptor `<tag>/cli-<channel>-<platform>.json`, which the pointer must list with
   its size and SHA-256. The descriptor must be signed by a key in `releaseSigningKeys` for the
   `dev.adea.cli` identity, this repository, the channel and this platform, and must name an
   archive at `<tag>/` in the same feed that the release also lists.
2. It downloads that archive and checks its size and SHA-256 against the signed values.
3. It checks the archive with the system tar (`tar.exe` on Windows, as `install.ps1` does). Every
   entry must sit under the one `adea-cli-<tag>-<platform>` root, and every entry must be a
   regular file or a directory. It unpacks the archive beside the installed releases.
4. The unpacked tree must match its own `manifest.json`: the same files, sizes and digests, and the
   signed version. `bin/adea --version` must then report that version.
5. Only then does it rename the tree into place and switch the PATH entry in one rename. On macOS
   and Linux that is the `adea` link in `ADEA_BIN_DIR` (default `~/.local/bin`). On Windows it is
   the `bin\adea.cmd` shim.

A PATH entry the installer did not make is left alone, and the command names the new launcher.
The running release keeps its files, and so do the one a live `adea serve` recorded as its `version`
in `cli/serve-status.json` and any release the installed service unit still names (a unit written
before units named the launcher); older releases are removed, as the install scripts do. While a
live serve records no version, nothing is removed. A release that cannot be moved away (Windows, still
running) stays whole for a later update and does not fail this one. An intact copy of the new release
already in place is kept, so a service running it is left undisturbed. A running background service
keeps its process until it restarts, so `adea update` asks the operator to run
`adea service install` again, which restarts it. A failed check changes nothing.

`.adea-update.lock` in the releases directory holds the updating process id: a second update stops
and names it, and a dead or 15 minutes untouched holder is replaced. Staging directories
(`.adea-update-*`, `.adea-cli-*.new`) more than an hour old, which an interrupted update leaves, are
removed at the start of the next one. An update needs free space for twice the archive before it
downloads. A channel whose pointer the feed does not have (404) is reported as having no release
yet, with exit code 1 like every other failure.

Without a choice, a build follows `stable`, except that an old `-dev.N` build follows `daily`. While
the feed has no Stable release yet, it follows `daily` instead, as the install scripts do, and
remembers nothing. A channel asked for by name is never swapped.
`--channel stable|daily` picks another channel, and the choice is remembered. There is no dev channel:
a stored `dev` choice reads as `daily`. `--check` only reports whether a newer release
exists. A checkout run can check but cannot replace itself.

## Pinned by

- `apps/desktop/tests/cli.test.ts`: file store permissions and refusals, Secret Service
  classification, no fallback between stores, the pasted-link checks and the desktop lane headers,
  session refresh through outages, operator approval and its timeout, `adea serve` composing the
  Pi device (`idle`, `no_bundle`, `insecure_cloud`, status file), workspace membership, the command parser, and the service units
  (systemd, launchd and Task Scheduler), their install and uninstall, and the store check before
  install.
- `apps/desktop/tests/cli-service.test.ts`: the reinstall stop and restart on each platform, the
  launcher link as the unit's command, and `%` quoting.
- `apps/desktop/tests/cli-artifact.test.ts`: artifact layout and manifest digests, the launcher
  run directly and through a symlink, the local target record, the release refusal without a
  Pi host, and the planned release version (with a dev suffix) in `--version`.
- `apps/desktop/tests/cli-update.test.ts`: `adea update` against a signed fixture feed release.
  It covers the switch to the new release and the pruning of older ones, an up-to-date install,
  `--check`, a key outside the policy, an archive outside the feed, a descriptor the release does
  not list, an archive that differs from its signed digest, a manifest
  mismatch, an entry outside the root, a symbolic link, a release that does not run, a foreign
  PATH entry and a checkout run.
- `apps/desktop/tests/release-config.test.ts`: the CLI asset names the install scripts download,
  its qualification policy and its separately signed descriptors.
- `scripts/install.test.ts`: `ADEA_INSTALL=server` (and `cli`) against a local release fixture.
- `apps/web/e2e/desktop-auth-complete.spec.ts`: the completion page shows the return link only for
  a validated callback.
