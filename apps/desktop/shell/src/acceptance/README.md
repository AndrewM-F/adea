# Installed acceptance worker: source checkpoint

The production shell entry and release configuration remain unchanged. A
separate proposed acceptance configuration names a generated Worker bootstrap.
The entry generator pins the exact shell source SHA-256, injects a fresh
in-memory auth port and an unavailable vault port, and writes both generated
entries exclusively. A source change invalidates the digest and requires a new
review of the substitutions. The bootstrap waits for the native readiness
acknowledgement (lease verified, CEF absent; ABI 2) before dynamically importing
the shell Worker; static shell imports therefore do
not execute before that barrier.

The proposed acceptance-only native patch
(`patches/electrobun-2.0.5-acceptance-native.patch`) applies to Electrobun
v2.0.5, commit `d06abc9edf0b4e55116129cabbfe17bf89e11791`, the version the
shell pins. It was ported from the 2.0.1 patch hunk by hunk with the same
guards; 2.0.5's new `appdata://` protocol is refused as well, both when a view
asks for it and if its reader is reached. Since the 2026-11-25 renderer change it runs
only on a macOS bundle without CEF: the event loop refuses a bundle with CEF,
`initializeCEF` is a hard stop, and there is no CEF root to select. It only
allows one native WKWebView backed by a nonpersistent store; the native check
happens before scheduling navigation and the Worker later checks the view ID
and native acknowledgement. The WK store is ephemeral: this cannot establish persistence
across app restarts. A source-only runner lease creates an exclusive private root, holds a file lock
and passes parent/root/lease descriptors (a binding that still carries the
retired CEF descriptor is refused); the native patch checks those inherited
descriptors before its hard stop. Local filesystem tests cover lost
locks, a competing holder, collisions, changed modes, replaced entries,
symlinks and any entry in the root besides the lease file. Lock checks establish an instantaneous
observation, not uninterrupted ownership across a probe-to-relock race. The
runner validates inherited descriptor identities, forwards them as descriptors
3–5, and hashes the installed library against a supplied build digest before
starting a child. The supplied digest alone is not build provenance. The
source-only `run_with_native_lease` helper creates the lease, passes it to a
cooperative runner and waits for that runner before closing its own descriptors.
It preserves the root on success and failure. The runner must wait for its own
children, which must retain the lease descriptor while using the root. The
separate `scripts/installed-app/installed_app_native_runner.py` entry calls this helper and
the existing guarded acceptance entry. It strips caller-supplied acceptance
bindings, including the library digest, then supplies only the digest from a
receipt checked against a separately supplied receipt hash and source head.
The receipt verifies selected packaged paths and bytes before child creation.
This reviewed-artifact boundary does not authenticate the compile observation
or prove the loaded image. The admission gate remains closed.

These checks cannot prevent a same-UID actor from replacing the root pathname
after validation; no native component opens a path under it, because the WK
store is in memory only. On the 2.0.1 launcher, a
synthetic Zig 0.16.0 spawn preserved four descriptors (the retired layout that also
carried a CEF root). In a private fixture the exact packaged
launcher and Bun bytes, with the packaged Bun-mode metadata, forwarded all four
descriptors into a substitute Bun parent and Worker. The native-only layout passes
three, and has not been rerun through that fixture. The fixture contained no
native wrapper, app code or real Electrobun `main.js`, and uses bounded
process-group cleanup. It does not prove native startup or the real packaged
Worker's behavior. The patch has an unconditional native hard stop before any
view exists. No acceptance app can be launched from this checkpoint.

The cleanup sends a group kill and refuses to report success if it cannot
confirm that the group disappeared. On normal and handled exceptional exits the
fixture preserves a cleanup observation with its own process, session and group
identities and the kill, wait and liveness outcomes, including OS errors. A timeout control verified termination
while its parent was alive. A separate orphaned-descendant control encountered
`EPERM` on the group-liveness check after the parent had exited; its termination
could not be confirmed. The fixture does not claim that case passed.

This is **not yet runnable native acceptance**. Root must review the recorded
pinned compile inputs and output alongside the exact receipt and artifact; the
local observation is not a signed compiler attestation, but it can be evaluated
within the cooperative reviewed-artifact boundary. Verifying the full packaged
launcher and Worker descriptor chain and the same loaded native library, and
native behavioural qualification remain unresolved. Candidate ABI, process ID
and image-path checks exist but have only synthetic controls; a matching path
is not proof of the packaged binary digest.
A pathname, SDK option echo, synthetic acknowledgement, or source patch is not
native isolation proof. The launcher creates a Bun Worker before entering the
native main-thread event loop, so a Worker-only guard cannot protect native
writes that occur before it observes an acknowledgement.

The focused source tests perform no native build, app launch, OS keychain
operation or browser-profile access. The installed-app acceptance guard remains
closed. Full installed Chat/Dev, persistent-restart, accessibility, performance
and soak acceptance remain open. The [Chat certification evidence map](../../../../../docs/guides/chat-certification-evidence-map.md)
tracks each #536 row and the executable work still needed.
The [first native canary review checklist](https://adea.dev/docs/reference/adea/)
identifies the separate no-LaunchServices operation and its unresolved source
gates; it does not authorize or provide a runnable native command.

The patch also stops Electrobun's CEF render-process hooks (macOS, Linux and
Windows helpers, and the Linux wrapper's unused handler) installing
`__electrobunEventBridge`, `__electrobunHostBridge`/`__electrobunBunBridge` and
`__electrobunInternalBridge` in subframes (#1834): a cross-origin iframe such as
the hosted Agent Sim must not reach the internal RPC. The installed-app proof is
`scripts/installed-app/installed_app_frame_bridge_probe.py` (Mac batch step 09), which needs
the bridges in the main frame and none in a cross-origin child frame.

A read-only precondition for a future owned source build is:

```sh
node apps/desktop/shell/scripts/check-acceptance-native-source.mjs <clean-pinned-electrobun-checkout>
```

It verifies the exact commit, clean checkout, all seven input hashes and whether the
zero-context patch applies. It then applies the patch to scratch copies of the four
CEF bridge hooks and fails unless each `OnContextCreated` returns early on
`!frame->IsMain()` before it installs any bridge, and unless no other native
source installs a bridge global. The patch uses zero context to avoid modifying
upstream whitespace; it must never be applied without these exact-source checks.
The command does not apply the patch, fetch dependencies, compile or package a
native library. The full pinned build uses upstream's CEF, Zig and macOS SDK
dependencies; a compile-only check succeeded with the pinned source and official
dependencies (that compile-only check was on 2.0.1 and has not been repeated
for 2.0.5). Electrobun 2.0.5 pins CEF `156.0.7+g47dbc1d+chromium-156.0.8078.17`.
The official CEF index lists SHA-1 `038a6ce70a814181f6a507d40155c81e80b328e3`
for its macOS arm64 minimal archive; a download on 2026-10-31 matched that
checksum and has SHA-256
`d9a4e98dfde499bfecc49ec2290395fbfffc3923fed5f967bb95c6e05e03e903`.
The index is hosted at `https://cef-builds.spotifycdn.com/index.json`; the
archive is `https://cef-builds.spotifycdn.com/cef_binary_156.0.7+g47dbc1d+chromium-156.0.8078.17_macosarm64_minimal.tar.bz2`.
This checksum is not a signature or a modern collision-resistant attestation.
Packaging and trusted build-to-installed digest custody still need proof before
the result can be treated as executable acceptance. Hutch must explicitly pin
Electrobun 2.0.5: the current shell Hutch configuration otherwise resolves a
floating stable version, even when the Bun dependency is pinned.

`scripts/installed-app/installed_app_package_stage.py` prepares a private source archive and
devkit copy, pins the staged Hutch configuration, disables build hooks, builds
the client before the dev package and checks the packaged client, launcher and
native wrapper and Core library bytes. The compile observation must contain
`library_sha256` and `core_sha256` for the supplied `--native` and `--core`
files. The staging script pins Electrobun 2.0.5 with its bundled Bun 1.4.4. The 2.0.5
devkit manifest and build tool digests have not been observed yet, so staging,
the build and the receipt check refuse until they are recorded from the macOS
build host. For the pinned upstream build, the macOS arm64 Core command, run from
`package/src/core`, is `../../vendors/zig/zig build -Dtarget=aarch64-macos.14.0`
(add `-Doptimize=ReleaseSmall` for the upstream release channel); its output is
`zig-out/lib/libElectrobunCore.dylib`. This command has not been run as a package
qualification here. Run staging only under the shared heavy-test lease with the
exact inputs named by its command-line options. Its receipt binds the supplied
compile observation and the checked client, launcher, native wrapper and Core library and
hashes the worker; it does not inventory every bundle byte, authenticate the
observation, prove the loaded image, or grant native admission. Copied
`node_modules` may retain absolute or out-of-tree symlinks; the receipt counts
these links and does not establish hermetic dependency custody. It leaves the owned staging
directory and logs in place on success or failure.

The real filesystem lease controls can be run without an application:

```sh
PYTHONPATH=scripts/installed-app python3 -m unittest installed_app_native_lease_test -v
```

A synthetic child receives the held descriptors, checks the same directory
inodes and confirms a second independent lock cannot be acquired. Another test
verifies a synthetic child retains the flock after its parent closes its own
descriptor. This does not establish that the Electrobun launcher preserves
them. The candidate only admits a fresh root holding just the lease file;
restart reuse remains unimplemented.
