# Adea Desktop

The desktop target is an **Electrobun (Bun) shell around the single web UI**,
drawn by the system webview on macOS (WKWebView) and by the bundled CEF on
Windows and Linux (`shell/src/desktop-renderer.ts`). There is no
desktop-only client: the shell serves the web app's own TanStack Start SPA build
on loopback and injects the `window.__adeaDesktop` bridge before the app boots.

```
apps/desktop/shell          Electrobun shell (Bun main process, system webview or CEF view)
apps/desktop/scripts        build orchestration (client.mjs, shell.mjs, cloud-config.mjs)
apps/web                    the one UI source (desktop-only surfaces are flag-guarded)
apps/web/dist-desktop       the SPA output the shell serves (built, not committed)
```

## Build and run

`bun run typecheck` from `apps/desktop` checks the shell after a frozen dependency
install, without requiring workspace declaration builds first. The shell's
typecheck-only tsconfig enables the workspace `development` export condition so
unbuilt dependencies resolve to their TypeScript source. This does not change
packaged runtime resolution or replace the full build and packaged checks.

Run these package scripts from `apps/desktop`:

```sh
# builds apps/web's desktop SPA output (and the workspace packages it needs)
bun run shell:client:build

# builds the client, then bundles the shell with Electrobun
bun run shell:build

# development shell (Electrobun dev loop over the same client build)
bun run shell:dev

# live desktop from the repository root: UI hot-reloads from Vite, shell restarts on edit
bun run desktop:live            # or `bun run desktop:live --hosted` for https://octy.ink
```

See [Running the shell from a checkout](https://adea.dev/docs/reference/adea/releasing/#running-the-shell-from-a-checkout) for what the live desktop runs.

`shell:client:build` runs `apps/web`'s `desktop:build` with
`ADEA_DESKTOP_CLOUD_ORIGIN` resolved by `apps/desktop/scripts/cloud-config.mjs`, and records
that one decision next to the client in `adea-desktop-target.json` (`release`, `local` or
`hosted-dev`, plus the origin). The bundle copies the client directory, so a packaged shell
carries the record its client was built from; the shell reads it at boot and stops if it is
missing or malformed. Only a release build (`ADEA_DESKTOP_RELEASE_BUILD=true`, set by the
release workflow, which also verifies the record inside the packaged bundle) defaults to the
hosted origin (`https://octy.ink`). Every other build, including a local `shell:build` package,
targets the local dev server (`http://localhost:3000`) unless `ADEA_CLOUD_ORIGIN` names another
loopback origin at build time. A hosted origin in a development build needs both
`ADEA_CLOUD_ORIGIN=<hosted origin>` and `ADEA_ALLOW_HOSTED_CLOUD=true`, and the shell needs the
same opt-in at run time. At run time `ADEA_CLOUD_ORIGIN` can only restate the recorded origin.
The shell itself never restates the cloud origin; `scripts/checks/check-desktop-origins.mjs`
enforces that.

`shell:build` copies the SPA output into the application bundle
(`build.copy` in `electrobun.config.ts` → `Resources/app/client`), so the
packaged app is self-contained; the shell resolves that copy first and falls
back to the repo path (`apps/web/dist-desktop/client`) when run from a checkout.
`ADEA_CLIENT_ROOT` overrides both. The window opens at
`http://127.0.0.1:4789`.

## Supervision smoke

The supervision smoke accepts an installed app bundle or an Electrobun outer extractor. For an
extractor, it unpacks the embedded app into a disposable directory and runs the same
containment, digest, bundled-runtime and real-process checks. A malformed payload fails the
lane instead of counting as evidence.

## Integrated window chrome

On macOS the pinned Electrobun `hiddenInset` window retains native window
controls and lets the shared client toolbar use the title row. The client
reserves their leading space and excludes toolbar controls from dragging.
Other native targets retain the default title bar until their caption layout
has its own packaged evidence. The web client uses the same toolbar without a
native inset or drag region. See the [workspace shell contract](../../docs/specs/dev-runtime.md#appearance-and-app-library).

## Why the shell serves the web app's build

The owner contract is that the desktop is a pure shell of the single web UI, so
the shell loads exactly one client source. Two variants were considered:

1. **Shell loads the deployed web app and injects the bridge into the remote
   page.** Rejected: the page origin would be `https://octy.ink`, so the control
   plane would have to trust the public web origin as a desktop origin (any
   script on the deployed site could then send the desktop-client header), and
   the shell would depend on the latest deployment instead of its bundled UI.
2. **Shell serves a client-side build from the web app's build pipeline
   (chosen).** `apps/web/vite.desktop.config.ts` builds the same source with
   TanStack Start SPA/prerender mode into `apps/web/dist-desktop/client`, so the
   page origin stays the loopback origin the control plane already trusts
   (`http://127.0.0.1:4789`, see `apps/web/src/server/desktop-workspace.ts`),
   the shell keeps working from its own bundle, and the deployed web app and the
   desktop client cannot drift into different component trees.

The bundled client asset server is provided by the pinned `@adea-ai/app-framework`
package. The Adea adapter keeps the Agent Sim payload exclusion as application
policy; the framework does not grant bridge access or replace the channel gate.

The bridge is injected server-side into the served HTML (`/__adea/bridge.js`),
and commands are dispatched to the shell's registry (`/__adea/invoke` →
`shell/src/commands.ts`). The client half lives in
`apps/web/src/lib/desktop-bridge.ts`; desktop runtime wiring (session vault,
PKCE, guest credential, platform providers) lives in
`apps/web/src/lib/desktop-*.ts` and the flag-guarded
`apps/web/src/components/desktop-workspace-entry.tsx`.

Desktop settings writes use a shell-issued revision and atomic file replacement.
If a write's response is lost, the client reports that its outcome is unknown
and fences the old revision before allowing later writes. The settings panel can
check the saved values and recover; changes to individual fields are reapplied
against the latest snapshot. Current shell processes sharing a local data
directory coordinate through a SQLite lock and a durable revision sidecar.
The revision advances before a preference replacement, so a process crash can
leave the previous preferences but invalidates old write tokens. Legacy
unversioned writes work until any coordinating shell uses the versioned
protocol; afterward they are refused. Older binaries that bypass this protocol
are not coordinated, and power-loss durability has not been established. The
appearance mirror retries once after a failure. If both attempts
fail, it reports that the next-launch appearance could not be confirmed and
offers a retry; a later settings save also carries the latest surface.

First launch opens directly into the bundled Home or Work workspace scene. The
cloud workspace service creates a temporary canonical user, owner membership,
and default Home and Work workspaces without requiring authentication; the
opaque guest credential is kept through the shell's encrypted state directory.
The workspace remains usable for the current process if that store is
unavailable, and the global rail offers optional sign-in at any time to claim
and persist the same workspaces.

Desktop sign-in starts in the system browser and returns through the registered
`adea://auth/callback` scheme. The client creates state, nonce, and a PKCE
verifier through `@adea-ai/auth/desktop`; the shell accepts only the fixed
desktop authorization endpoint and keeps the pending PKCE attempt in its
encrypted state directory until it is consumed. Codes and user-session
credentials are hashed before PostgreSQL storage and never appear in callback
URLs. The packaged bundle registers the `adea` scheme
(`Contents/Info.plist` → `CFBundleURLTypes`); making macOS actually hand a
callback to an installed app is still release-lane work.

The MVP is online-first. On restart, the desktop session manager loads a user
session from the shell state and refreshes it through the broker. The rotating
device session remains valid for 30 days after its most recent successful
refresh, without depending on the browser session that granted it. A network
failure produces an explicit offline state without treating stale credentials
as authorization for cloud work. Expired, revoked, or malformed sessions are
cleared. Sign-out and user-session revocation do not delete or revoke the
separate RuntimeNode device credential.

## Virtual view and Agent Sim

Agent Sim is an optional online-first hosted surface. Desktop builds contain
no Sim engine, designer entries, models, textures, or decoders. Chat and Dev
remain in the bundled client and work independently of Sim availability.

The loopback server refuses `/assets/agent-sim/` paths, and the release lane
never downloads the private engine archive.

The client build runs `node scripts/checks/check-desktop-sim-payload.mjs --client
apps/web/dist-desktop/client`. The release workflow's contents gate
(`apps/desktop/scripts/verify-release-payload.mjs`) checks the app archive, rejecting engine
paths and scene binaries before publication. These checks prove payload exclusion for the artifact inspected;
they do not prove that a hosted service is deployed or entitled.

The shell updates itself through the shared app-framework update system: it
discovers its channel's Ed25519-signed release descriptor, verifies the archive
against it, stages the swap and relaunches through the framework's post-exit
helper. See [the updater spec](../../docs/specs/updater.md) and
[Releasing Adea](https://adea.dev/docs/reference/adea/releasing/) for the release workflows
(`bun run build:release` and the `release:*` scripts here). Apple signing
and notarization are still pending, and the live `adea://` URL-scheme
registration for the auth callback still needs an installed bundle.
