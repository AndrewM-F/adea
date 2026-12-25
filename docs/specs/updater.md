# Spec: desktop updater

How the desktop shell keeps itself current: signed in-app updates on the shared
app-framework update system (`@adea-ai/app-framework`). This page is the
contract to read before touching the updater wiring in
`apps/desktop/shell/src/bun/index.ts` (the framework's `desktop-updater`),
the `desktop_update_*` command family in `apps/desktop/shell/src/commands.ts`,
`apps/desktop/release-config.json` or the desktop release workflows. The release
lane itself is described in [the releasing guide](https://adea.dev/docs/reference/adea/releasing/).

The update machinery (descriptor discovery and verification, download, staged
swap, the post-exit helper) belongs to the framework and is tested there. Adea
owns the wiring: which descriptor each channel reads, the trust root, the install
tree, and how manager states reach the version dialog.

> **Implementation note:** the desktop shell is Electrobun (Bun; the
> system webview on macOS, CEF on Windows and Linux); see
> [ADR 0006](https://adea.dev/docs/decisions/adea/adr-038-browser-lanes-and-desktop-shell/). Published
> macOS builds are ad-hoc signed only: they have no Developer ID signature and are
> not notarized. A release tag runs only the hosted GitHub route
> (`.gitlab-ci.yml`), whose build refuses to start with a macOS signing
> certificate (`scripts/release/build-hosted-desktop.sh`). The Developer ID and
> notarization steps in `scripts/release/desktop-release.sh` belong to the older
> tag jobs, which that route switches off. See
> [Install the bundle as shipped](#install-the-bundle-as-shipped) for why the
> bundle must not be re-signed.

The shell runs on stock Electrobun 2.0.5. Electrobun's `BrowserWindow` does
not forward a `partition` to its view, so installed-app acceptance constructs
the window through the framework's `constructPartitionedWindow`, which fails
closed unless the window's view reports the requested partition.

## Channels and discovery

An installation follows exactly one channel, persisted with the shell's other
file-backed state in `<dataDir>/desktop-state/update-channel.json` (the
framework's update channel store) and read per check, so a change takes effect
without a restart. The selector lives in the Version & updates dialog;
`desktop_update_channel` reads the channel and `desktop_update_channel_save`
validates and persists it.

| Channel (UI)     | Release channel | Releases                             | Descriptor               |
| ---------------- | --------------- | ------------------------------------ | ------------------------ |
| Stable (default) | stable          | the promoted daily                   | `stable-<platform>.json` |
| Pre-release      | daily           | `v<version>` Release Please releases | `daily-<platform>.json`  |

There are no dev releases. An installation that chose the retired Dev channel
moves to Pre-release (Daily) at startup (`update-channel-migration.ts` rewrites
`update-channel.json` before the updater reads it), and a stored `dev` choice in
the CLI config reads as `daily`.

`<platform>` is `macos-arm64`, `windows-x64` or `linux-x64`; any other host
reports updates as `unavailable`. Releases are published to the release feed
named by `releaseFeed` in `apps/desktop/release-config.json`
(`https://adea.dev/releases/adea/`, Cloudflare R2). Discovery reads the channel
pointer `channels/<channel>.json` (stable discovery reads
`https://adea.dev/releases/adea/channels/stable.json`), then downloads the signed
descriptor and payload from that release's `<tag>/` path under the same prefix. The shell polls from the shell process, never
the webview. The running version is the packaged app's version (the release
version stamped at build time), with an `ADEA_APP_VERSION` override for
local runs.

Releases before `v0.112.0` used dated versions (`v2026.10.30`, `v2026.10.31-dev.1524`).
Those sort above every `0.x` version, so an installed dated build never offers the
switch; reinstall once from adea.dev or `install.sh`/`install.ps1`, and updates flow
normally from there. There is no bridge in the updater.

## Trust chain

- Every channel descriptor is signed with Ed25519 by the release jobs, using the
  private key in the `DESKTOP_UPDATE_SIGNING_KEY_B64` CI variable (base64 PEM).
  The GitHub publisher (`scripts/release/github-unsigned-preview-publish.ts`)
  signs with it directly. The stable promotion job and
  `scripts/release/desktop-release.sh` decode it into `ADEA_RELEASE_SIGNING_KEY`.
  The hosted build job refuses to run with it. The trust root is
  `releaseSigningKeys` in `apps/desktop/release-config.json` (key id `adea-desktop-2026b`); the shell trusts no other key.
- A descriptor must name this app (`dev.adea.desktop`), this repository, the
  host's platform and architecture and the channel being followed, and may only
  point at that platform's configured app archive. The archive must match the
  descriptor's digest before anything is extracted, within fixed compressed and
  expanded size limits.
- The bundle is installed byte-for-byte as the archive ships it, ad-hoc
  signature included. It is never re-signed: see
  [Install the bundle as shipped](#install-the-bundle-as-shipped).
- There are no feed, asset-base or public-key overrides.

## Install and restart

`desktop_update_install` requires `approved: true` and an `expectedVersion`
matching the pending release, so a stale confirmation cannot install a different
release. Installation downloads and verifies the archive into
`<dataDir>/updates` (cleared at every start), stages the swap beside the
installed tree (the `.app` bundle on macOS, the app directory elsewhere) and
reports `installed` with `restart_required`. With `restart` not `false`, the
shell then arms the framework's post-exit helper (`Resources/app/update-helper.js`,
bundled by `electrobun.config.ts`) and quits; the helper swaps the staged tree in
after the app exits and relaunches it. On the next start the shell reports what
the helper did and cleans up after it.

A launch settles an update in progress before it reads anything else from its app tree
(`apps/desktop/shell/src/update-launch.ts`, the framework's `settlePackagedUpdateLaunch`).
While a live helper owns the swap it waits up to a minute. It recovers the launch gate a killed
helper left, verified against `Resources/app/release-config.json`. If the swap replaced the tree
this process came from, it starts the installed app and exits. On Windows a launch during the
swap exits at once instead: its own files would stop the swap, and the helper starts the app.
Whatever fails there is logged and the app still starts. The updater's log, with the cause of each
failed check or install, goes to `<dataDir>/logs/shell.log`; a packaged app's stderr is discarded.

On Windows the shell waits for the previous WebView2 profile lock to release before
creating its window. If the initial ten-second wait expires, it gives the old
process another fifty seconds. A profile still held after that interval opens
a native Retry/Cancel dialog; Retry repeats the bounded waits and Cancel exits
before any WebView2 window is created. The shell never starts a new renderer
against a profile it still detects as locked.

Before anything downloads, an install is held when the target's Pi host could not
reopen this machine's agent data (`update-pi-runtime-guard.ts`). Each host launch
records the newest Pi runtime its pin embeds (`piRuntime` in `pi-host-pin.json`) in
`<dataDir>/components/pi-host/runtime.json`; the target's runtime is read from the
`pi-host-pin.json` asset its `release.json` lists, checked against the listed size and
sha256. A release that lists none counts as Pi 1.6.0, the runtime of every release
published before. An older target is not installed: the dialog reports `failed` with
the reason while that version is on offer, and the running version and its data stay
as they are. When the feed cannot be read and the answer matters, that one install fails with a
message to check the connection, and the next attempt asks again. While the check runs, status
reports `downloading`, so the dialog keeps polling into the real download.

On Linux, another launch of the same application and channel first asks the
running window to activate when its profile answers on the local socket. A
relaunch during shutdown waits for the old process to release the launcher lock
if its activation socket has already closed.

## User-visible policy

The native version-dialog host is gated by the shared desktop-components build
flag. It remains available in local development and packaged desktop, while
production web output excludes that host and its updater UI.

- The version dialog reports the running version, phase, the installed changelog
  and the release page, and auto-checks when it opens.
- A status names the installed changelog by digest only; the dialog reads the
  text once per digest with `desktop_update_changelog`.
- The update-pending badge (the rail account dot and the Updates menu dot) is
  a surface of the shell's own updater state, never a second checker: the
  desktop entry seeds it once per session with `desktop_update_status`, which
  starts the single check when none has run, and every dialog answer is mirrored
  into it. No independent poller exists.
- A failed check is shown as a retryable failure, never as an up-to-date result.
- A build on an unsupported host reports `unavailable` and refuses channel
  changes and installs.

## State machine

The framework manager's phases map onto the dialog's: `idle`, `checking`,
`current`, `available`, `downloading`, `staging → installing`,
`staged → installed` (with `restart_required`) and `failed`; a host with no
supported platform is `unavailable`.

## Installs from before the framework lane

Installs from the previous Adea-owned lane poll a signed `latest.json` that the
framework lane does not publish, so they never update in place. On the stable
channel their fallback check still sees a newer promoted release that carries
the macOS app archive under its unchanged name (`Adea-<tag>-macos-arm64.app.tar.zst`)
and offers it; installing hands the user to the releases page to reinstall.
Installs on the old pre-release or dev channels report a failed check. After one
manual reinstall the app is on the framework lane.

## Install the bundle as shipped

The Windows release build (`apps/desktop/scripts/build-release.ts`) preserves
native drive-letter archive paths. When Git for Windows selects GNU tar, it adds
`--force-local` through `TAR_OPTIONS` so a path such as `D:` is not interpreted
as a remote archive host. The archive contents gate
(`apps/desktop/scripts/verify-release-payload.ts`) applies the same option.
BSD tar and non-Windows packaging are unchanged. Installer and renderer
qualification, which the framework's installer commands (`adea-release-step
qualify` and `qualify-upgrade`) own, still must pass for the exact resulting
payload.

The release archive's `.app` is **ad-hoc signed** (`flags=0x20002`), exactly as
the release workflow builds it, and the shell expects that. Re-signing the installed
bundle with a local identity **breaks the app**, verified on the 0.71.3 release:

- `codesign --force --deep --options runtime --sign <identity>` fails at
  startup. Hardened runtime turns on library validation, and a local identity
  carries no Team ID, so the launcher's `dlopen` of
  `Contents/MacOS/libElectrobunCore.dylib` is refused: _mapping process and
  mapped file (non-platform) have different Team IDs_.
- `codesign --force --deep --sign <identity>` (no hardened runtime) starts
  without error but hangs: the shell never binds its loopback port and the
  window never serves.

An untouched copy of the same archive boots and serves normally, so this is
the signature, not the release.

Two consequences, both intentional until notarization lands:

- Because every install is ad-hoc, **each install is a fresh TCC identity**.
  macOS permission grants do not survive an update; the app is a first-run app
  for screen recording, camera, and microphone after every one. See
  `apps/desktop/shell/scripts/packaged-computeruse-tcc.ts`, which already
  observes the identity rather than assuming it.
- Development builds that need a stable identity must pin the recipe that
  works; re-signing a shipped bundle is not it.

### The installer's retained payload tar

The Electrobun extractor keeps the decompressed payload it installed at
`~/Library/Application Support/<identifier>/<channel>/self-extraction/<hash>.tar`
(about 700 MB) so Electrobun's own updater can build delta patches against it.
Adea updates through the framework's signed release descriptors and never
calls that updater. Electrobun
2.0.x has no config or extractor option to skip the copy (`release.generatePatch`
only controls patch generation at build time), so the shell retires it at boot
(`apps/desktop/shell/src/installer-archive.ts`, which re-exports
`@adea-ai/app-framework/installer-archive`):

- It removes only `<hash>.tar`, where `<hash>` is the hash in the running
  bundle's own `Resources/version.json`: the installer run that produced this
  bundle.
- An install later replaced by an Adea update (any channel) runs a bundle with
  a different hash, so the archive left by the original
  installer is historical user data and is never touched.
- It acts only on a regular file under that identity's `self-extraction`
  directory, and never while Electrobun's `.electrobun-prepared-update.json`
  exists. Failures are silent and cannot block a boot.
- Deletion is descriptor-relative, not path-based. The `Application Support`
  root is the one trusted starting point; the identifier, channel and
  `self-extraction` directories are each opened with
  `openat(O_NOFOLLOW | O_DIRECTORY)` from the descriptor already held, so a
  symlink at any level refuses to open, and the file is removed with
  `unlinkat` on the verified directory's descriptor. Swapping a path component
  for a symlink after the check cannot redirect the delete, and `unlinkat`
  never follows a final symlink. Without these native calls (Bun FFI to libc)
  the archive is left in place.
- The prepared-update record is looked up in the held directory too (never by
  pathname). Only a positive "no such entry" from two independent kernel
  lookups (`faccessat` without following, and a non-following `openat`) lets
  the removal proceed; a record of any kind, including a dangling symlink or a
  pipe, or any inconclusive result, leaves the archive in place.
- Every open is `O_NONBLOCK` and anything that is not a regular file is skipped,
  so a named pipe at the archive or prepared-update filename cannot block
  startup.
- Update downloads live under the shell's own data directory (`updates/`) and
  the staged swap beside the installed bundle; neither is involved.

**Changelog discipline:** a change to the behaviour described here lands in the
same commit as the update to this page (see `../../CONTRIBUTING.md`).

## Pinned by

- `apps/desktop/tests/desktop-updates.test.ts`: each channel's configured
  descriptor and the trust key. Platform mapping, install tree, the single
  status-started check, phase mapping, install approval, restart hand-off and
  the unavailable build are pinned by the framework's `desktop-updater` tests.
- `apps/desktop/tests/update-pi-runtime-guard.test.ts`: the Pi runtime hold, the
  store record and the feed pin read.
- `apps/desktop/tests/shell-commands.test.ts`: the `desktop_update_*` commands
  served from the injected updater.
- `apps/desktop/tests/desktop-update-changelog.test.ts`: the dialog gets the
  installed changelog through the shell.
- `apps/desktop/tests/release-config.test.ts`: release identity, installer asset
  names, and the offline-launch evidence installer qualification checks.
- `scripts/release/release-target-verifier.test.ts`: the app archive contents gate
  (bundled update helper, Herdr Core, managed agent archive, release build target).
- `scripts/checks/desktop-ipc-boundary.test.ts`: the `desktop_update_*` command
  surface and its grant.
- `scripts/checks/desktop-origin-boundary.test.ts` and
  `scripts/checks/desktop-boot-boundary.test.ts`: the baselined GitHub origins.
- The framework's own tests: descriptor signing and verification, discovery,
  download, staged swap, the post-exit helper and the release workflows.
