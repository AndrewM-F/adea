# Installed-app native profile isolation

The ordinary Adea shell keeps Electrobun's default browser profile. The
installed-app acceptance runner can opt into an isolated macOS profile by
providing a fresh UUID in `ADEA_INSTALLED_ACCEPTANCE_PROFILE_ID`. Acceptance
mode refuses non-macOS hosts and Darwin releases older than 23 (macOS 14).

The shell passes `persist:adea-acceptance-<uuid>` to the stock Electrobun
2.0.5 `BrowserWindow` through the framework's `constructPartitionedWindow`,
which applies it to the `BrowserView` and its native FFI create call and fails
closed unless the view reports it. The pinned macOS native wrapper
maps persistent partitions to `WKWebsiteDataStore` identifiers on macOS 14 and
newer. The acceptance-only native patch checks the partition name but always
uses one in-memory (`nonPersistentDataStore`) store, so an acceptance build
cannot prove restart persistence. CEF remains outside this contract and must not be used
for this acceptance lane.

The startup log records the renderer, SDK view ID, and partition value returned
by the SDK wrapper. This is SDK-wrapper evidence only; it does not confirm
native storage selection or prove cookie persistence or cross-profile
separation. Those require evidence from an installed run on
the exact artifact, including a cookie canary in the actual WKWebView, a
second isolated profile, and repeated-launch evidence. No path is inferred
from the UUID, and this mode does not move app data, OS credentials, or
Application Support contents.

The acceptance-only native patch is a build input only. Existing
releases, including Adea v0.104.0, do not contain it and are not qualified by
it. CEF, first-install, Chat/Dev journeys, accessibility,
performance, and the 24-hour soak remain separate acceptance gates.

Every build, not only acceptance, ships native bridges in the main frame only
(#1834). Stock Electrobun 2.0.5 creates them in every frame, so a cross-origin
iframe (the hosted Agent Sim) would reach the internal RPC. The framework's
`desktop-build-hook`, run by `apps/desktop/shell/scripts/secure-windows-build.ts`,
swaps in the main-frame-only native builds, and `release:inspect` refuses the
stock ones. Whether a built app really leaves the child frame
bare is observed by `scripts/installed-app/installed_app_frame_bridge_probe.py` on the Mac and
is not claimed until that receipt passes.

The separate acceptance-only candidate also refuses a distinct native library
at either SDK candidate location (the working directory and the `argv0`
directory) before opening its acknowledgement interface. The pinned launcher
sets the working directory to the executable directory, so the same regular
file at both candidate locations is accepted; symlinks, different candidates,
and an expected library absent from the SDK candidate locations are refused. This is a source-level
selection check, not proof of the loaded image or authorization for a native
run. The candidate's unconditional native hard stop and the installed-app
admission registry remain closed pending review and native qualification.

The proposed acceptance-only Core handshake compares its event-loop symbol
with the wrapper image loaded through Core's own handle before starting the
event loop. It compares loaded image identity and canonical pathname; it does
not hash the loaded mapping or establish compile provenance. Packaging must
bind both the patched Core and wrapper to the reviewed receipt before this
handshake can support a native run. The unconditional native stop remains.

The direct-runner prototype refuses native execution. Its explicit environment
and owned process group are not yet a teardown proof: an unverified descendant
requires retaining the lease. The separate numeric-loopback refusal listener
only controls requests sent to that listener; it does not prevent independent
CEF or WebKit network traffic. Root must assess the residual framework
traffic and the teardown evidence before any bounded admission.

The generated acceptance Worker has a separate fail-closed invoke surface:
only the inert app-version read reaches the ordinary command surface. Update
status and installation, authentication, external opens, and unrecognized
commands refuse without dispatch; this includes the client's mount-triggered
update-status request. Dev Runtime's separate command authority refuses both
initial authorization and the final provider fence. This source restriction
is not a browser or process network boundary and does not authorize launch.

The acceptance-only client responses carry a restricted content security
policy, and the native patch proposes cancellation of off-origin navigation,
downloads, subframes and popups. The policy permits inline scripts needed by
the existing bootstrap; it is not a guarantee against malicious same-origin
code or incidental framework traffic. These native checks require actual WK
validation on a separately reviewed artifact. The nonredirecting cloud proxy
accepts only the owned numeric-loopback target; it cannot control other native
or OS network activity.

The native acceptance build retains its unconditional stop, after the lease
check and before any view exists, by default. Since the 2026-11-25 renderer
change it runs only on a macOS bundle without CEF (ABI 2): a bundle with CEF
and any CEF initialization are refused, and the lease is the run root and its
lock file, with no CEF directory or descriptor.
A separately compiled canary can opt in with `ADEA_ISOLATED_CANARY_BUILD=1`,
but still refuses before any view unless the trusted runner supplies the non-secret
`ADEA_INSTALLED_CANARY_ADMITTED=1` marker and a canonical shell port. The marker
is a cooperative gate, not authentication or protection against a same-UID
adversary. The direct runner requires a separately reviewed one-use record;
neither the build flag nor runtime marker alone admits a launch.
The proposed direct runner derives the launcher from the reviewed canonical
bundle, captures bounded output, and records SDK text as unauthenticated
observation rather than native readiness proof. It signals only its own live
child under exclusive-wait assumptions; it never reports descendant teardown
as verified and keeps the fresh root permanently quarantined. Its live lease
does not survive the death of every holder, and none of these checks imply
restart persistence or qualification of the installed application.

The direct entry checks the runner's clean tracked Git revision and loaded
helper file paths and on-disk bytes, then validates a separately reviewed record
digest and tuple in a private parent. It exclusively creates and syncs a
digest-keyed consumed marker before package verification or child creation.
The marker remains on failure and refuses replay even if the identical record
is copied under another filename. The separately recorded package source head
need not equal the runner revision. These checks cannot prove already-loaded
in-memory code or prevent a same-UID path race; start a fresh runner from the
reviewed clean checkout. No record is provided by default, and ordinary
installed admission remains closed.

CEF never initializes in the acceptance binary. The CEF debugging controls stay
as defence in depth: acceptance native initialization disables CEF remote debugging before
`CefInitialize`, suppresses browser-process command-line configuration, and
removes remote-debugging port, pipe, and address switches after configured flags
are applied. These are source-level controls, not an observed runtime network
boundary; the ordinary native build retains upstream debugging behavior.
