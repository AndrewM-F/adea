# Releasing Adea

Adea releases once a day, and only after the nightly test-suite fleet run passed it. That run is
Adea's full test gate: merge request pipelines run static checks, the build and the
security scans; the nightly fleet runs the full test suites (`.gitlab-ci.yml`). Release Please maintains the lockstep source
package versions and the canonical root CHANGELOG.md:

- On each push to main, the `release` job in `.gitlab-ci.yml` (script
  `circleci/release-please-gitlab.mjs` from adea-ai/misc/ci-templates at the pinned include ref)
  keeps Adea's release merge request up to date as a draft, so the ready queue never merges it.
- test-suite's scheduled fleet run qualifies the head of main. Its `fleet-release` job marks the
  draft release merge request ready for an ordinary merge only when Adea and its dependencies
  passed on the commit still at the head of main.
- Once it has merged, the next `release` job checks that the landed commit holds only Release
  Please's edits, that its pipeline passed and that the fleet qualified it, then creates the
  GitLab release and the `v<version>` tag. The `publish` job then publishes `@adea-ai/audio` and
  `@adea-ai/spatial` to npm. The tag starts the desktop release lane below.

Library repositories are different: they release to npm as soon as their release merge request
lands, with no fleet check. Cortana is the only other repository gated like Adea.

## Desktop release lane

The desktop app releases from the self-hosted GitLab runners on each release tag, with the
app-framework's local release mode (`scripts/desktop-release.sh`). Linux runs in containers on the
Docker runners; macOS and Windows run on their own machines. The jobs are thin wrappers around the
script, so the lane logic is in one place.

- The `release` job tags each release `v<version>` on main and starts that tag's pipeline. GitLab
  creates a tag through the Releases API without a push event, so the release step starts the
  pipeline itself; without that step the desktop lane would never run.
  `desktop-daily-macos` (the shared Apple silicon Mac runner) cuts the daily for the tag's commit,
  builds the macOS ARM64 installer, update archive and CLI archive (ad-hoc signed; there is no
  Developer ID), signs the channel descriptors with the update key, uploads the staged tree to
  the release feed (Cloudflare R2, served at `https://adea.dev/releases/adea/`), verifies the
  release from the feed, and only then uploads the channel pointers and installers that clients
  follow. Immutable files are written only if absent and must match by SHA-256. It then links
  every file on the GitLab release.
- `desktop-daily-linux` adds the Linux x64 app and CLI to the same release, on a native x86-64
  VM. Electrobun's linux-x64 Hutch cannot run under Rosetta, which is why this left the Mac's
  emulated Docker runner. `desktop-qualify-linux` then runs the real installer from the feed on a
  disposable container (`release-step qualify`) and keeps the receipts as job artifacts. The
  framework qualifies only on hosted runners or GitLab tag pipelines, which a GitLab tag job is.
- `desktop-qualify-linux-formats` qualifies the exact `.deb` and AppImage the tag published
  (`scripts/desktop-qualify-linux-formats.sh`): size and SHA-256 against `release.json`, the
  package's own version, then a launch from each with a fresh profile until the Adea window and
  the local renderer come up. The `.deb` is installed with `dpkg` when the job runs as root and
  unpacked otherwise; the AppImage is extracted, since CI has no FUSE. It also installs the
  tag's `adea` CLI with `scripts/install.sh` (`ADEA_INSTALL=cli ADEA_VERSION=<tag>`), checks
  `adea --version`, and starts `adea serve` signed out until `adea status --json` reports it
  running. The Daily gate requires all three receipts (`qualified-linux-x64-deb.json`,
  `qualified-linux-x64-appimage.json`, `qualified-linux-x64-cli.json`).
- `desktop-daily-linux-catch-up` publishes the Linux app and CLI for the release before the tag
  when that release's own workflow ended without them (v0.137.0, v0.137.1 and v0.138.1 were
  cancelled mid-lane, adea#17). It builds that release's own commit with its own
  `scripts/desktop-release.sh` (`scripts/desktop-release-catch-up.sh`), and does nothing when
  the release already has Linux or its commit is no longer on main.
- `desktop-stable` then promotes the newest qualified daily once 96 hours have passed since the
  last stable, so stable moves about every four days. It waits for both dailies, but not on the
  Linux daily's success, and it promotes only a daily that carries both macOS and Linux
  (`stablePlatforms` in `apps/desktop/release-config.json`), so the stable channel always has the
  Linux app and CLI. It signs nothing: each daily already carries its stable descriptors.
  `STABLE_PROMOTION_HELD=true` in the `release-feed` context holds promotion. When nothing has
  soaked yet it promotes nothing and succeeds; after the soak, rerun `desktop-stable` in the
  newest tag's workflow (or wait for the next release tag) to promote.
- Every job shares the `adea-desktop-release` resource group, so one lane job runs at a time
  across all pipelines. Inside a tag, the Linux daily runs after the macOS daily (whatever its
  outcome), since both rewrite the release's shared files. The held channel pointers and the gate's
  evidence travel between jobs as artifacts under `desktop-lane/`. Secrets are protected project CI
  variables: `CLOUDFLARE_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` and
  `DESKTOP_UPDATE_SIGNING_KEY_B64`; the release links use `CI_JOB_TOKEN`. The script decodes the
  key into the signing process's environment alone.
- `desktop-daily-windows` builds the Windows x64 daily on the CI-only Windows build host. It is
  unsigned (no Authenticode certificate) and has no install proof, so the Daily gate reports it as
  raw and does not require it.
  `release-local.sh desktop` (adea-ai/misc/local-release) runs the same steps from a machine by
  hand and stays the fallback (daily and stable only; it refuses an Adea dev release). Off GitHub Actions the script
  sets its own `RUNNER_TEMP`, which the Linux build's Hutch/Cottontail preflight requires.
- `apps/desktop/release-config.json` names the app identity, the version source
  (`apps/desktop/package.json`), the 96-hour soak, the asset names, the signed channel
  descriptors, the trust root (`releaseSigningKeys`) and the feed (`releaseFeed`). Its
  `releaseWorkflows` still names the old GitHub workflow paths because the framework's
  config schema requires them; the workflows themselves were removed, along with the GitHub
  dev releases they cut.

Release Please maintains the lockstep source package versions and the canonical
root CHANGELOG.md, and its tag `v<version>` is what the tag pipeline builds as the daily. The tag's version is stamped into the build
(`ADEA_APP_RELEASE_VERSION`).

When the Release Please workflow is unavailable, prepare its source version
change locally from a clean branch created at the exact current `origin/main`
commit. Run `bun run release:prepare-version -- <x.y.z>` first; this is a dry
run. After reviewing the source SHA, proposed version and file list, pass
`--apply` to update the root manifest, every package version in
`release-please-config.json`, and the changelog. The command verifies the remote
main SHA and both local and remote version-tag refs before writing. A malformed
changelog heading fails before any version files are written. It does not
create a tag or publish. Commit the prepared files and open a draft PR to `main`
for the usual review and merge protections. After merge, the normal local
release-cut and asset steps still require their signing, upload and qualification
gates.

Pass the version Release Please would choose from the conventional commits since
the last tag: a minor bump when any `feat` landed (and a `!` or `BREAKING CHANGE`
before 1.0), a patch bump only for fixes. Release Please treats the prepared
version as released and computes the next one from it, so a patch number over
features hides them: 0.143.1 was prepared this way over the 0.144.0 features, and
the next proposal fell back to 0.143.2 until a `Release-As: 0.144.0` footer on main
restored it.

Promotion takes the batch of qualified dailies published since the last stable;
once its oldest member has soaked for 96 hours, the newest qualified member is
marked stable. Setting `STABLE_PROMOTION_HELD` to `true` in the `release-feed`
context holds promotion. `STABLE_SOAK_BYPASS_TAG=<tag>` in the same context names
the one pending daily (newer than stable) the next promotion may take; a tag that
is not a pending daily is refused, and a hold still wins. Despite its name it does
not skip the soak: app-framework 0.46.11 still requires the named daily to soak 96
hours and qualify. Clear it after the release.

Updates follow the channel the user picked in the app; see
[the updater spec](specs/updater.md). Installs of the old dated builds need one
reinstall to reach `v0.112.0` or later.

## Developer app (Adea (Dev))

Adea publishes only daily and stable; there is no dev channel or dev release.
Development uses the App Framework's developer app instead: `bun run desktop:live`
runs the desktop shell straight from the checkout, with the UI on a Vite dev server
(`apps/desktop/scripts/live.mjs`):

- UI edits (`apps/web`, `packages/*`) hot-reload in the open window.
- Shell edits (`apps/desktop/shell/src`) restart the shell.
- It uses its own data folder (`~/Library/Application Support/Adea Live`) and
  port (4799), so it runs beside an installed Adea.
- `bun run desktop:live` follows the GitButler workspace: the newest main with every
  applied branch merged in. That is what preview a branch, and what a bad merge
  resolution breaks, so it is not what the installed app runs.
- `bun run desktop:live:install --main` instead adds an Adea (Dev) launcher to
  `/Applications/ADEs` (Spotlight, Launchpad, Dock) whose app runs `desktop:main`:
  a git worktree (`Adea (Dev)`, beside the checkout) checked out at `origin/main`,
  fast-forwarded on every launch (`git fetch origin main`, then
  `git reset --hard origin/main`). It never discards local edits in that worktree,
  installs dependencies only when `bun.lock` moves, and builds the workspace
  packages the client imports when they are missing. Logs go to
  `~/Library/Logs/Adea (Dev).log`.
- From inside the app, Version & updates (`⌘K` then "Version & updates") has a
  **Pull latest changes** action that does the same fast-forward without a relaunch.
  It is offered only by the managed worktree, and refuses when that worktree has
  local changes.
- `bun run desktop:live:install` without `--main` keeps the older behaviour: the
  launcher runs the workspace itself, for a machine whose job is to preview branches.
- `--hosted` targets the hosted cloud (`https://octy.ink`); without it, the local
  web dev server (`http://localhost:3000`).

Launching the app runs a preflight first (`apps/desktop/scripts/live-preflight.mjs`):
the target branch gets an upstream if it has none (without one, `but pull` cannot fetch
and the workspace silently stays behind), the workspace is pulled to the target branch,
helpers left behind by a dead instance are stopped, and dependencies are installed when
`bun.lock` changed since the last launch. While the app runs, the App Framework's
workspace follower repeats the pull every few minutes and restarts on dependency changes.

The launcher behaves like an ordinary app (`apps/desktop/scripts/live-launcher.mjs`).
It shows in the Dock as soon as it is clicked, with a progress window that names the
step the runner is on, and quits once the Adea (Dev) window is up. A click while the
app runs brings the window forward. Pin the launcher, not the window's own icon. The
window's bundle (`apps/desktop/shell/build.noindex/.../Adea (Dev).app`) has no dev
server when it is started on its own, so it hands that launch to the launcher
(`shell/src/developer-handoff.ts`). The launcher's supervisor starts the runner again
when it asks (exit 75, after a dependency update) or crashes (exit 128 and above),
with a backoff, and gives up after six crashes in ten minutes. Inside the runner, a
crashed Vite dev server (exit 134 is an out-of-memory abort) or shell is restarted on
its own and the window stays up: the page reloads once Vite answers again. The Vite
heap is capped at 8 GB (`ADEA_LIVE_VITE_HEAP_MB`). Each launch writes a new log and
keeps the previous one as `Adea (Dev).log.1`.

If the app looks stale, refuses to launch, or a window shows old code, run
`bun run desktop:doctor`: it checks remote/tracking, how far behind the workspace is,
stale helpers, dependency drift, the two dev ports and the launcher log, and prints the
command that fixes each problem.

With GitButler the checkout is every applied branch merged together, uncommitted
edits included, so this window shows all parallel work at once. The shell only
proxies to a loopback dev server, and refuses to for a release build
(`@adea-ai/app-framework/client-dev-proxy`).

## Assets

| Runner      | Installer (unchanged names)         | Update archive                       |
| ----------- | ----------------------------------- | ------------------------------------ |
| macOS ARM64 | `Adea-<tag>-macos-arm64.dmg`        | `Adea-<tag>-macos-arm64.app.tar.zst` |
| Windows x64 | `Adea-<tag>-windows-x64-Setup.zip`  | `Adea-<tag>-windows-x64.tar.zst`     |
| Linux x64   | `Adea-<tag>-linux-x64-Setup.tar.gz` | `Adea-<tag>-linux-x64.tar.zst`       |

Each runner also builds the headless `adea` CLI
([CLI spec](specs/adea-cli.md)): `adea-cli-<tag>-macos-arm64.tar.gz`,
`adea-cli-<tag>-windows-x64.tar.gz` and `adea-cli-<tag>-linux-x64.tar.gz`, each
holding one `adea-cli-<tag>-<platform>/` directory (`bin/adea` or `bin/adea.cmd`,
`lib/bun`, `lib/adea.js`, the pinned `lib/pi-host/pi-host.js`, the release target
record and `manifest.json`). There is no Linux arm64 CLI: the matrix builds only
the desktop platforms.

Each release also carries the signed `stable-` and `daily-<platform>.json`
descriptors its channel needs, and the matching `cli-stable-` and
`cli-daily-<platform>.json` descriptors for the CLI archives. The CLI descriptors
carry the `dev.adea.cli` identity, so the desktop updater never accepts one.

## Build and qualification

`scripts/desktop-release.sh` runs these `apps/desktop` scripts on each release runner:

- `bun run build:release` (`scripts/build-release.ts`): builds the release client
  for the hosted origin, stages the pinned Herdr Core (every terminal runs on it) and the
  framework's update helper, verifies the pinned toolchain (official Electrobun with its paired
  Hutch; the Linux build runs the Hutch/Cottontail preflight, the Windows build
  rebuilds the pinned extractor), then builds the stable Electrobun bundle and,
  on macOS, the framework's disk image. It then builds the `adea` CLI for the same
  version (`scripts/cli.mjs`, a release target that refuses an empty pi-host pin)
  into `dist-cli/release`.
- `release:stage-build` (the framework's `release-step-cli.js`) stages the installer and
  archive under their asset names, and packs `dist-cli/release` into the CLI
  archive (`commandArtifacts.cli` in `release-config.json`).
- `release:inspect` checks the staged files, that the installer embeds the staged
  archive, and Adea's contents gate (`scripts/verify-release-payload.mjs`: the
  client and its release build target, the pinned Herdr Core and its provenance
  record (plus the console host files beside it on Windows), the update helper,
  the bundled managed agent archive, the CEF framework and icon on macOS, on Linux
  the launcher with the framework's single-instance lock, and no Agent Sim payload).
- `release:qualify` (not run by the GitLab lane or `release-local.sh desktop`; the framework's
  local release mode leaves installer qualification to a disposable runner) first qualifies the
  staged CLI archive: the framework extracts it into a clean location with its own home and data
  directories, requires `adea --version` to print the release version and both `adea status` and
  `adea sessions` to exit 0 (with `ADEA_SECRET_STORE=file`, since CI runners have no keychain),
  then starts `adea serve`, requires it to stay up for five seconds and to exit 0 on SIGTERM (on
  Windows its process tree is stopped instead). It stages `command-test-cli-<platform>.json`;
  the hosted workflow's signing, publication and promotion required all three.
- `release:qualify` then runs the framework's installer qualification with the CEF
  renderer: it installs into an isolated profile, launches the installed app
  offline and requires the visible recovery surface (`offlinePolicy`), allowing
  only the reads listed in `offlineExpectedReads`.

Then the descriptors are signed with the update key (`DESKTOP_UPDATE_SIGNING_KEY_B64`) and the
inspected bytes are published. There is no merge request installer lane.

macOS remains unsigned/ad-hoc without notarization; Windows remains without
Authenticode. Ed25519 descriptor signing is mandatory for every channel. Mobile
store distribution remains a separate lane requiring its own provisioning.

## Terminal install

`scripts/install.sh` (macOS and Linux) and `scripts/install.ps1` (Windows) are
served by adea.dev as `curl -fsSL https://adea.dev/install.sh | sh` and
`irm https://adea.dev/install.ps1 | iex`. Each release publish uploads both
scripts from the released commit to `adea/install/` in the R2 bucket
`adea-releases`, and the adea.dev Worker (adea-ai/site) serves them from there.
The scripts read releases from `https://adea.dev/releases/adea` (override with
`ADEA_RELEASE_URL`), not GitHub Releases:

| Key under `releases/adea/`      | Contents                                                           |
| ------------------------------- | ------------------------------------------------------------------ |
| `<tag>/<asset>`                 | The release files, uploaded first                                  |
| `<tag>/release.json`            | `{ tag, channel, publishedAt, assets: [{ name, size, sha256 }] }`  |
| `channels/<stable\|daily>.json` | A copy of the newest `release.json` on that channel, uploaded last |

They resolve `channels/stable.json` (`ADEA_CHANNEL=daily` reads
`channels/daily.json`, `ADEA_VERSION` reads `<tag>/release.json`), download the
same native installer as the download page from `<tag>/`, check it against the
SHA-256 the release lists for that file and then run it: the
DMG's `Adea.app` is copied to `/Applications` (or `~/Applications`) and opened,
and the Linux and Windows Setup installers run as published. An Intel Mac, ARM
Linux or ARM Windows machine gets a clear refusal, since the matrix has no such
build. The installer asset names are fixed by `apps/desktop/release-config.json`
and pinned by `apps/desktop/tests/release-config.test.ts`.

`ADEA_INSTALL=cli` installs the `adea` CLI instead, from the same release
(`curl -fsSL https://adea.dev/install.sh | ADEA_INSTALL=cli sh`, or
`$env:ADEA_INSTALL="cli"; irm https://adea.dev/install.ps1 | iex`). The script
downloads `adea-cli-<tag>-<platform>.tar.gz`, checks its listed SHA-256, requires
the unpacked `adea --version` to print the release version, and moves the tree
into place under a temporary name before renaming it:

- macOS and Linux: `${ADEA_CLI_HOME:-${XDG_DATA_HOME:-~/.local/share}/adea-cli-releases}/<root>`,
  linked as `${ADEA_BIN_DIR:-~/.local/bin}/adea` (the link is switched in one
  rename; an existing `adea` that is not a link is refused). It prints the PATH
  line to add when that directory is not on PATH.
- Windows: `${ADEA_CLI_HOME:-%LOCALAPPDATA%\Programs\adea-cli}\<root>`, with a
  `bin\adea.cmd` shim replaced in one move and `bin` added to the user PATH.

The release just replaced is kept, since a running `adea serve` or service may
still use it; older ones are removed.

`scripts/install.test.ts` drives `install.sh`, desktop and CLI, against a local
release fixture; neither script has run against a real installer in CI.

## Package-manager channels

Homebrew, WinGet, APT, Pacman, the AUR, DNF and Flatpak are built from the same release
manifest as the direct downloads (`<tag>/release.json`, and `channels/stable.json` for a Stable
catalog), never from rebuilt bytes (adea#291). The shared generators live in
`@adea-ai/app-framework-release-tools` (app-framework#12); Adea keeps only its identities and
rollout state:

| File                                                | What it holds                                                                                                                                     |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/desktop/release-policy/package-channels.json` | The framework channel policy (`framework/package-channels/v1`): identities, downloads, per-channel fields                                         |
| `apps/desktop/release-policy/stable-catalog.json`   | Homebrew cask and WinGet identity for `adea-release prepare-stable-catalog`                                                                       |
| `apps/desktop/release-policy/apt-repository.json`   | Debian package identity for `adea-release stage-apt-repository`                                                                                   |
| `apps/desktop/release-policy/channel-rollout.json`  | Per channel: state (`live`, `staged`, `deferred`), track, the copyable setup, install, upgrade and uninstall commands, and what it still waits on |

`scripts/package-channels.ts` is a thin entry point over the shared Framework rollout,
`adea-release channel-rollout` in `@adea-ai/app-framework-release-tools` (app-framework#12), which
Cortana uses with its own policy files. `channel-rollout.json` (`framework/channel-rollout/v1`) also
names the other policy files, the protected-tag source, the environment variable names and the tap
commit identity. The Flatpak recipe lives in `apps/desktop/release-policy/flatpak/recipe.json`.

`bun scripts/package-channels.ts check` refuses drift between these files and
`apps/desktop/release-config.json` (asset names, package names, tracks, the Pacman repository).
`bun scripts/package-channels.ts stage <tag> <new-dir> --phase published-stable [--receipts <dir>]`
fetches the manifest and Stable pointer from the feed, downloads each channel's exact asset,
checks its size and SHA-256 against the manifest, and stages:

- Homebrew and WinGet: `Casks/adea.rb` and the three WinGet manifests, only with a native
  qualification receipt (`<receipts>/homebrew.json`, `<receipts>/winget.json`, schema
  `stable-catalog.v1`: signing, fresh install, launch, upgrade, profile kept, manager owns updates).
- APT: the signed `dists/stable` repository, only with `ADEA_PACKAGING_GPG_KEY_B64` and
  `ADEA_PACKAGING_KEY_FINGERPRINT` (the Pacman packaging key).
- Pacman and AUR stay in the release lane (`publish_pacman_repo`, `publish_arch` in
  `scripts/desktop-release.sh`). DNF and Flatpak stay deferred: the planner renders the RPM spec,
  the `.repo` file and the Flatpak manifest, but the release lane does not build or sign them yet
  and no real release has passed their native proofs. The AppImage stays the fallback.
- When the installed release-tools has `adea-release package-channels`, it also writes the
  framework plan to `<new-dir>/plan/`, and `channels.json` records the planner's result for each
  channel.

A channel without its input is reported as skipped, not failed, and `<new-dir>/channels.json`
records every outcome. Staging publishes nothing.

`bun scripts/package-channels.ts publish <new-dir>` is the dry-run publisher. For every channel it
writes `<new-dir>/publish-plan.json` (`adea-channel-publish-plan/v1`): where the channel publishes,
each file with its size and SHA-256, whether the file is `stage` output (built and signed) or only
`plan` output (rendered by the planner, not yet built or signed), and every gate still closed: the
channel is not `live`, nothing is staged, `ADEA_CHANNELS_PUBLISH` is not `1`, or the channel's
credential is missing. A channel with no closed gate is `would-publish`. It sends nothing.
`publish <new-dir> --execute` publishes only an open Homebrew channel, through `publish-tap`;
`publish-tap <new-dir>` pushes the cask to the Adea tap only when the Homebrew channel is `live`,
`ADEA_CHANNELS_PUBLISH=1` and `HOMEBREW_TAP_TOKEN` is set. WinGet goes to the community catalog by
a reviewed pull request to microsoft/winget-pkgs, not from CI, and Pacman and the AUR stay with the
release lane.

`bun scripts/package-channel-proof.ts <apt|rpm|all> <new-dir>` proves the Linux repository
channels end to end in throwaway containers (Debian 12 and Ubuntu 24.04 for APT, Fedora 41 for
DNF; images from public mirrors, not Docker Hub). It plans two releases with the installed planner,
builds each repository from the plan as a release would (`stage-apt-repository`; `rpmbuild` on the
planned spec, `rpmsign`, `createrepo_c` and a signed `repomd.xml`), signs with a key made for that
run, and uses the rendered `.sources` and `.repo` files with only their URLs pointed at the local
repository. Each image must refuse an unsigned repository (APT) or an unsigned package (DNF),
install the first version with signature checks on, upgrade to the second and remove it. Without
`--feed` it builds two synthetic releases from a fixture payload, which proves the generators,
signing and manager flows but is not a release receipt; `--feed <url|dir> --from <tag> --to <tag>`
proves two real releases' exact `.deb` and `.tar.zst`, checked against each manifest. `--ca <pem>`
adds a CA the containers trust, for a TLS-inspecting proxy. It writes `<new-dir>/proof.json`
(`adea-package-channel-proof/v1`) and one log per image, and needs a Docker daemon. DNF on Fedora
41 only warns when a repository has no `repomd.xml.asc`, so the package signature is the check
that holds there.

`bun scripts/package-channels.ts rehearse [<new-dir>]` runs the installed planner offline on
synthetic Daily and Stable manifests (no feed, key or token). It passes only when every channel in
`package-channels.json` plans, only Stable is catalog eligible, each rendered URL and checksum is
the manifest's, a missing `.tar.zst` payload fails only the RPM and Flatpak channels, and a missing
direct download or another app's manifest is refused. Until the packaging key is pinned it
rehearses Pacman with a placeholder fingerprint and says so. The Homebrew `tap` in
`package-channels.json` is the Homebrew name (`adea-ai/homebrew-tap`, tapped as `adea-ai/tap`);
the GitLab project it clones from is the rollout's `repository`.

Public catalogs follow Stable; Daily stays opt-in. A package-manager install is updated by that
manager: the framework updater refuses in-app updates for Linux package installs today, and
app-framework#12 adds Homebrew and WinGet installs. `bun scripts/package-channels.ts commands`
prints the copyable commands of the live channels for the download page; until a channel is
`live` the page offers only the direct downloads.

## Bundled pins

The desktop app bundles two pinned artifacts. Each pin records a version and the checksums of every
platform's artifact, and the build refuses an artifact that doesn't match.

| Pin            | File                                                | Version source                                                            |
| -------------- | --------------------------------------------------- | ------------------------------------------------------------------------- |
| Herdr Core     | `apps/desktop/shell/src/herdr-core/pin.json`        | `https://releases.herdr.dev/core/latest.json`, checked against its sha256 |
| Device Pi host | `apps/desktop/shell/src/pi-device/pi-host-pin.json` | Control Plane `workspace-v*` tags                                         |

Pins move only through Renovate bump MRs (`renovate.json`, `customManagers`). Renovate edits the
version, then runs `node apps/desktop/scripts/update-pin.mjs <pin>` as a post-upgrade task to rewrite
the checksums from the new version's artifacts, so one MR carries both. The `bundled-pins` CI job
re-downloads every target and fails if a pin's checksums disagree with its version. Herdr Core and the
Pi host share the `bundled runtimes` group, and a person merges those once the gates pass. To bump one
by hand, edit the version and run the same command.

ccusage is not bundled. The app ships `apps/desktop/shell/resources/ccusage/{package.json,bun.lock}`
(the exact version and every platform package's integrity), and the Usage app installs it into the
data folder with the app's own Bun the first time the user turns Usage on. Renovate bumps those two
files as an ordinary npm dependency in its own `ccusage` group; the `bundled-pins` job installs them
frozen and runs the binary.

No harness is bundled. Pi, Claude Code, Codex and the others install from the dev view or
Settings with each project's own official installer (the list is
`packages/types/src/harness-catalog.ts`), so a release payload carries no harness archive and no
harness pin.
