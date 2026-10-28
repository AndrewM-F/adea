# Releasing Adea

Feature branches publish checked draft pull requests. Root reviews the exact source
head; Queue owns readiness and protected merge. Release Please maintains the
lockstep source package versions and the canonical root CHANGELOG.md. Its public
publication is deferred so source version updates cannot bypass platform qualification.

## Desktop release policy

The existing 12:23 UTC daily schedule selects one immutable main source for a
UTC calendar tag such as `v2026.10.26`. Every daily is a prerelease and builds
macOS ARM64, Windows x64 and Linux x64. Every main commit, including a version
commit, gets a macOS-only prerelease `v2026.10.26-dev.N`, where N is the main
first-parent commit count. Duplicate events select the same tag; no active main
event is cancelled and no historical release, asset or tag is deleted.

Calendar tags fit the installed updater's numeric version grammar. Packaging
stamps the release version into the disposable build checkout; source package
versions remain managed by Release Please. A rerun reuses the first source chosen
for that day even if main advances.

The existing 12:53 UTC promoter evaluates a 96-hour batch. It selects only a
qualified all-platform daily, marks it stable and Latest, clears prerelease on
every older published release (including dev tags), and reasserts the selected
Latest. Publication time plus release ID orders same-second releases. Drafts
are preserved. The hold variable remains effective and there is no force-soak bypass.

Stable update discovery rejects dev versions even after their prerelease flags
are cleared. Calendar stable discovery requires the explicit stable marker and
matching Latest identity; clearing metadata cannot qualify an old dev or daily.
The updater/channel negative controls must pass before cleanup can be activated.

## Installers and qualification

Tracking: [#1657](https://github.com/adea-ai/adea/issues/1657).
The workflow uses official pinned Electrobun 2.0.1
(`8d09d15db791f346e419efd452d6759750addb62`) with its paired Hutch 0.24.3
(`8bb98ace92aa90ce0fb66f0ea0cee2c10bcf7f87`). The paired resolver enforces
the toolchain; runtime overrides are rejected. The official pin has no macOS
Intel core, so that architecture is outside this matrix.

| Runner             | Actual shipped installer                                | Payload           |
| ------------------ | ------------------------------------------------------- | ----------------- |
| macos-14 / ARM64   | DMG containing the self-extracting Adea.app             | full .app.tar.zst |
| windows-2025 / x64 | Setup ZIP with EXE and adjacent hidden metadata/archive | full .tar.zst     |
| ubuntu-24.04 / x64 | tar.gz with self-extracting installer and README        | full .tar.zst     |

The Mac job precedes the Windows/Linux matrix, whose maximum parallelism is two.
All installer execution is guarded to matching disposable GitHub-hosted runners.
A ready same-repository PR produces private workflow artifacts and native receipts;
it cannot publish a release or sign an update feed. Draft PRs do not run this lane.
A tagless dispatch likewise produces workflow artifacts only.

The test verifies installer-embedded payload equality, archive structure, native
version and strict release origin from the shared cloud-config validator. It
runs the real installer in an isolated profile and compares the installed
launcher and main bundle bytes to the published archive. The macOS extractor
replaces the incoming app in place; wrapper files alone cannot count as installation.

A CI-only external Bun preload intercepts Electrobun's application worker and installs the probe before importing its entry. Before the installer runs, a harmless fixture exercises this interception with Bun extracted from the exact payload. The application worker acknowledges its guard and waits for a permit; the harness permits import only after validating the installed Bun runtime, entry, main bundle, build configuration and launcher bytes; the archive build configuration must select Bun. On Windows and Linux the pinned extractor auto-launches the installed runtime before this check; the check is before the worker import permit, not before interpreter execution. Nested workers are denied. The worker guard denies cloud API requests and non-loopback shell fetches, denies Dev execution and auth-start requests, adds CSP and injects a nonce probe. The receipt requires a denied workspace bootstrap and the real offline recovery surface. Exact credential-free updater GETs and the pinned managed Pi warm download are expected but denied; every other non-loopback shell fetch invalidates the receipt. The packaged sidecar can start using local Unix sockets; a disposable profile may contain local vault or socket credentials.

This is a bounded no-click startup smoke, not an OS network sandbox or native-profile acceptance. Native CEF initializes before the guarded worker, and Linux and Windows disable web security; CSP alone is not evidence that all renderer transport is blocked. The reviewed startup trace must establish that no production auth or bootstrap write can occur before the worker guard, including the nonempty loopback window URL. Do not treat the nonce or the preflight as proof of arbitrary native navigation or egress isolation.

On macOS the pinned extractor invokes relative `open -n` after replacing the bundle. The CI profile puts a guarded shim first in its PATH; it records exactly one expected bundle request and refuses other arguments without calling Launch Services. The helper requires successful extraction and that record, then starts the installed launcher directly with the guarded environment. Zig 0.16.0's parent-PATH lookup was verified using its official pinned source and an executable harmless fixture. This tests installation and explicit installed-app startup; it does not test automatic Launch Services behavior.

The isolated CI smoke expects the app's default native renderer to supply the visible,
interactive DOM and animation-frame acknowledgement: two samples separated by
at least three seconds. This nonce acknowledgement is an isolated smoke signal, not cryptographic proof of native process identity. Server liveness alone cannot produce this receipt.
The smoke explicitly launches the actual installed binary where necessary. This establishes installed
startup and renderer readiness, not automatic-launch behavior, product acceptance,
native partition isolation, cookie persistence or a full user journey. Those
acceptance gates remain owned separately and are not weakened by this lane.

macOS remains unsigned/ad-hoc without notarization; Windows remains without
Authenticode. Existing Ed25519 update signing remains mandatory for public macOS
feeds. No new signing identity or credential is introduced. Mobile store
distribution remains a separate lane requiring its own provisioning.

## Immutable retry and publication contracts

Payload artifacts are retained before installation/public writes. A rerun restores
the same run's original bytes, validates their manifest and reruns native tests
for the current attempt. Complete existing public payloads may be downloaded and
digest checked; partial public sets fail closed rather than rebuild conflicting
bytes. After local receipt preflight, publication records the trusted original
producer run. Repair reruns that producer, while an active run suppresses duplicate
dispatch. Missing retained artifacts leave an explicit repair failure.

Every schema-2 qualification asset is immutable
`qualification-<run-id>-<attempt>.json`. It binds exact source, tag, workflow
SHA, run ID/attempt, all required asset sizes/digests and the per-platform
installed-byte/renderer receipts. Publication preflights local receipts before
any public write and compares them to uploaded bytes before attestation.
Retries accept only byte-identical existing assets; no clobber is permitted.

Promotion verifies the exact successful attempt and each named native installer
job, plus merged-main ancestry. An attempt that uploads proof then fails later
cannot qualify. Legacy `qualification.json`, filenames alone, HTTP-only
startup and macOS-only success are insufficient for an all-platform release.
An older successful immutable attempt is usable only for its unchanged bytes.

## Terminal install

`scripts/install.sh` (macOS and Linux) and `scripts/install.ps1` (Windows) are
served by adea.dev as `curl -fsSL https://adea.dev/install.sh | sh` and
`irm https://adea.dev/install.ps1 | iex`. They resolve the Latest release
(`ADEA_CHANNEL=daily` takes the newest calendar tag, `ADEA_VERSION` an exact
one), download the same native installer as the download page, check it against
the SHA-256 `digest` GitHub records for that release asset and then run it: the
DMG's `Adea.app` is copied to `/Applications` (or `~/Applications`) and opened,
and the Linux and Windows Setup installers run as published. An Intel Mac, ARM
Linux or ARM Windows machine gets a clear refusal, since the matrix has no such
build. `scripts/install.test.ts` drives `install.sh` against a local release
fixture; neither script has run against a real installer in CI.

## Activation status

This source restoration remains a draft until exact-head review and all applicable
checks pass. Local fixture tests do not establish macOS, Windows or Linux installer
execution. Hosted artifacts and native receipts must be inspected before claiming
cross-platform restoration. No manual release, local installer launch, deployment,
historical metadata cleanup, readiness transition or ChatGPT automation mutation
is part of local validation.
