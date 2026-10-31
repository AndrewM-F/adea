# First isolated native canary: review checklist

This is a proposed, **not admitted**, bounded guest-only canary for #536. It
does not qualify the signed stable release, authenticated journeys, persistent
storage, or the broader Chat certification. The acceptance-only native patch
still aborts before CEF, and `SUPPORTED_ISOLATION_CONTRACTS` remains empty.
Root must personally review the complete exact candidate and explicitly admit
the particular bounded run before either hold changes or an app is started.

The target boundary is a cooperative runner protecting against accidental
shared/default/stale/symlink paths and another cooperative owner. It is not a
guarantee against a malicious same-UID or privileged actor replacing a CEF
pathname after verification and before CEF or a helper opens it.

## Reviewable proposed delta

1. Add a **separate direct canary entry**, rather than admitting the existing
   installed-app journey. `runAdmittedNativeEntry` currently copies an app,
   calls `lsregister`, and later uses LaunchServices and process-name cleanup.
   It does not meet this canary's no-registration and owned-process boundary.
   The canary must execute only a reviewed disposable package's launcher by
   its exact path, never call `lsregister`, `open`, or broad `pkill`, and must
   separately account for any OS registration side effect of native startup.
2. Before spawning, verify a separately reviewed receipt hash and exact source
   head using `installed_app_package_receipt.py`; verify its selected package
   bytes and propagate only its checked native digest. Root reviews the recorded
   pinned source, patch, compiler/dependencies and library output alongside
   the exact artifact. A local compile observation can support that review; it
   is not a signed compiler attestation, and the current receipt does not
   inventory the full bundle or make copied dependencies hermetic.
3. Create a fresh private canonical parent and lease, retain all four held
   descriptors and the flock through the entire owned child lifecycle, and
   forward those descriptors to the exact launcher. Verify the native wrapper's
   descriptor, inode, ownership, mode, empty-root and lock checks **before the
   first CEF write**. Keep failures closed; the present native hard stop after
   these checks must not be removed until this complete delta and the specific
   artifact are reviewed. The native patch must continue refusing default CEF
   paths, cache migration, CEF views and any unacknowledged WK default store.
4. Bind the actual native image used by ElectrobunCore to the reviewed packaged
   library **before CEF initialization**. The current Worker-side `dlopen`,
   ABI/PID/`dladdr` path and post-initialization acknowledgement are useful
   checks but do not prove that the core used those exact loaded bytes before
   the first write. A reviewed core/native handshake and a test that rejects a
   distinct loaded image are still needed. A pathname or SDK option echo alone
   is not sufficient.
5. Use the acceptance entry's fresh memory auth and unavailable vault ports
   before any production credential resolver. Construct an explicit allowlisted
   child environment with an owned HOME and data directory; do not inherit
   provider credentials, cloud settings or production endpoints. Prove the
   actual client build target and owned loopback stub/port before use, including
   fail-closed behavior if the intended listener is unavailable or occupied.
   Loopback configuration alone does not prove that native WebKit or CEF made
   no other network connections. Establish and review an effective no-external-
   egress observation/control for the run without changing system security
   settings or contacting an existing service.
   The local `sandbox-exec` manual marks that command deprecated. Inheritance
   by direct children alone does not establish a policy for WebKit's separate
   networking process. A supported design must demonstrate that the actual
   WebKit network process and CEF helpers are covered, with negative egress
   controls in a separately admitted run. No such control is established here.
6. Start only an owned process group with bounded startup and shutdown. Record
   launcher/Bun/native PID and image identity, all four descriptor identities,
   native phase acknowledgements, timings, output, signals, exit and group
   teardown in retained receipts. The fixture now records cleanup events, but
   its earlier orphaned-group liveness check returned `EPERM` after a kill;
   that group remains unconfirmed and was not probed again. A proposed run must
   fail, retain its lease/evidence, and report any unverified descendant rather
   than treating a timeout or a zombie as a clean exit. Linux behavior of the
   POSIX cleanup tests must also be established without weakening them.
   The runner's own in-memory lease is insufficient after its death. A future
   guardian must durably record the fresh root and pending run before allowing
   a child to spawn, retain the lease while supervising it, and quarantine an
   incomplete run across guardian restart. Quarantine must refuse reuse even
   after the advisory lock is released; it must not signal or inspect a stale
   numeric PID. A clean receipt requires independently established termination
   of the owned processes and relevant service processes. Without that proof,
   preserve the root and evidence indefinitely rather than report cleanup.
   The source-only guardian writes and syncs a permanent marker before returning
   the held lease, and restart discovery also quarantines partially created
   roots. It is not connected to the native runner. Its tests cover abrupt
   process exit, not power loss; `fsync` here is not evidence of APFS
   `F_FULLFSYNC` durability or descendant termination.
7. Verify native CEF initialization used the owned root and the actual created
   WK view uses the acknowledged nonpersistent store before normal navigation.
   Then use only non-sensitive canaries in an owned loopback origin to test
   separation within the run. Nonpersistent WK proves neither restart
   persistence nor separation across restarts; those require another reviewed
   design and separate evidence.

The proposed execution, after the missing source is implemented and the exact
artifact reviewed, is a **single bounded direct launcher canary** with an
owned root, listener and explicit receipt, followed by recorded teardown. There
is currently no command that meets all of the checks above; do not substitute
`bun run test:packaged`, the existing installed-app runner, or a synthetic
launcher fixture for that operation. No canary has been run by preparing this
checklist. The [Chat certification evidence map](chat-certification-evidence-map.md)
lists the later #536 journeys and gates.

## Guest package network inventory

This is a source inventory for the guest-only package, not a network syscall
trace or a guarantee about the operating system. The build observed at head
`7de8e3aecbbf26eec8f103d688e3a5057c233080` targets
`http://localhost:3000`; it does not target the proposed owned numeric-loopback
stub and is not admissible for the canary.

- The shell binds `127.0.0.1` and forwards `/api` to the client build's target
  in `shell/src/cloud-proxy.ts`. The target parser rejects a missing or invalid
  record, but the proxy follows redirects. A canary build must bind the exact
  numeric-loopback target to an owned refusal listener and prevent redirects
  to other origins; merely selecting a loopback hostname is insufficient.
- The desktop workspace mount invokes `desktop_update_status`. An idle update
  manager starts a check, which can fetch the release feed or GitHub. The
  acceptance credential injection does not disable it. A guest-only canary
  must disable update checks and installation before the command surface is
  exposed, with a test covering the mount-triggered status command.
- The native window initially loads the shell's loopback URL. WK navigation
  currently allows navigation by default and is not a subresource or network
  filter. Client links, scripts, assets and browser requests therefore require
  a separately reviewed restriction; a top-level navigation check alone does
  not establish their destinations.
- Dev Runtime commands can start git, browser, harness and other child
  processes. The acceptance credential injection does not disable those
  commands. The bounded guest canary must make these capabilities unavailable
  and exercise no authentication, update, external-link or Dev Runtime action.
  Dev Runtime cloud identity verification also fetches the cloud origin
  directly, bypassing the shell proxy; its target and redirect behavior need
  their own guard or the capability must be disabled before use.
- Auth and external-open commands can hand URLs to the system browser; the
  update release-page action can do the same. That recipient may already run
  outside the owned process group. The bounded command surface must refuse
  these handoffs. Memory auth and an unavailable vault replace storage ports;
  they do not themselves enforce a guest-only command surface.
- The native patch initializes CEF before the WK view and refuses CEF views;
  that does not establish that CEF initialization makes no incidental network
  requests. WebKit has a separate networking process, and OS frameworks may
  perform activity outside the application's own request paths. Source guards
  and an owned loopback listener do not prove absolute host-wide zero egress.

The smallest next candidate is a distinct acceptance command surface that
refuses update and Dev Runtime operations, a numeric-loopback client target and
non-redirecting proxy, and reviewed browser-resource restrictions, all tested
without native startup. Root can then assess whether residual framework traffic
is acceptable for a narrowly bounded run or requires an independently verified
OS-level control covering the actual helper processes. No new credentials,
system network settings or native launch are authorized by this inventory.
