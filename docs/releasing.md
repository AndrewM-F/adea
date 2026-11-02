# Releasing Adea

Feature branches publish checked draft pull requests. Root reviews the exact source
head; Queue owns readiness and protected merge. Release Please maintains the
lockstep source package versions and the canonical root CHANGELOG.md. Its public
publication is deferred so source version updates cannot bypass platform qualification.

## Desktop release lane

The desktop app releases through the shared app-framework release workflows,
called from four files in this repository and pinned to one framework commit:

- `.github/workflows/desktop-release-control.yml` cuts and promotes. Every push to
  main cuts a dev prerelease `v<version>-dev.N`, where `<version>` is the current
  Release Please version and N counts from 1 for each version (`v0.112.0-dev.15`
  is followed by `v0.113.0-dev.1`). Each scheduled run (12:23 UTC today; the cron
  is the cadence and can be any interval) builds the newest Release Please release
  `v<version>` as the daily prerelease and then promotes the newest qualified
  daily once 96 hours have passed since the last stable, so stable moves about
  every four days. This is the schedule every
  framework app shares; the framework workflow plans it. A manual dispatch picks
  one operation (`dev`, `daily` or `stable`). While the `CI_BILLING_PAUSED`
  repository variable is `true`, the push and schedule cuts are skipped; a
  dispatch still runs. `STABLE_PROMOTION_HELD=true` holds promotion.
- `.github/workflows/desktop-release-assets.yml` (dispatched by each cut, run
  name `framework-release-assets:<tag>`) builds, qualifies, signs and publishes
  one tag's assets for macOS ARM64, Windows x64 and Linux x64. For a daily it
  then dispatches `.github/workflows/desktop-release-finalize.yml`, which turns
  the qualified Release Please draft into a published prerelease.
- `apps/desktop/release-config.json` names both workflows, the app identity, the
  version source (`apps/desktop/package.json`), the 96-hour soak, the asset names, the signed channel
  descriptors and the trust root (`releaseSigningKeys`).

Release Please maintains the lockstep source package versions and the canonical
root CHANGELOG.md (`release.yml`), and its draft release `v<version>` is what the
schedule builds as the daily. The tag's version is stamped into the build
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

Promotion takes the batch of qualified dailies published since the last stable;
once its oldest member has soaked for 96 hours, the newest qualified member is
marked stable and GitHub Latest. Setting the `STABLE_PROMOTION_HELD` repository
variable to `true` holds promotion. There is no soak bypass.

Updates follow the channel the user picked in the app; see
[the updater spec](specs/updater.md). Installs of the old dated builds need one
reinstall to reach `v0.112.0` or later.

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

Each release also carries the signed `stable-`, `daily-` and `dev-<platform>.json`
descriptors its channel needs, and the matching `cli-stable-`, `cli-daily-` and
`cli-dev-<platform>.json` descriptors for the CLI archives. The CLI descriptors
carry the `dev.adea.cli` identity, so the desktop updater never accepts one.

## Build and qualification

The framework assets workflow runs these `apps/desktop` scripts on matching
GitHub-hosted runners:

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
  the bundled managed agent archive, the CEF framework and icon on macOS, and no
  Agent Sim payload).
- `release:qualify` first qualifies the staged CLI archive: the framework extracts
  it into a clean location with its own home and data directories, requires
  `adea --version` to print the release version and both `adea status` and `adea sessions` to
  exit 0 (with `ADEA_SECRET_STORE=file`, since hosted runners have no keychain), then starts
  `adea serve`, requires it to stay up for five seconds and to exit 0 on SIGTERM
  (on Windows its process tree is stopped instead). It stages
  `command-test-cli-<platform>.json`; signing, publication and promotion require
  all three.
- `release:qualify` then runs the framework's installer qualification with the CEF
  renderer: it installs into an isolated profile, launches the installed app
  offline and requires the visible recovery surface (`offlinePolicy`), allowing
  only the reads listed in `offlineExpectedReads`.

Only then are the descriptors signed with `DESKTOP_UPDATE_SIGNING_KEY` and the
tested bytes published. There is no pull-request installer lane; a change
reaches installer qualification through the dev release its merge cuts.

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

| Key under `releases/adea/`           | Contents                                                           |
| ------------------------------------ | ------------------------------------------------------------------ |
| `<tag>/<asset>`                      | The release files, uploaded first                                  |
| `<tag>/release.json`                 | `{ tag, channel, publishedAt, assets: [{ name, size, sha256 }] }`  |
| `channels/<stable\|daily\|dev>.json` | A copy of the newest `release.json` on that channel, uploaded last |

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
