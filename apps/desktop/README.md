# Adea Desktop

An Electrobun (Bun) shell around the one web UI. The system webview draws it on macOS
(WKWebView) and Windows (WebView2), and the bundled CEF draws it on Linux
(`shell/src/desktop-renderer.ts`). There is no desktop-only client: the shell serves the web
app's own SPA build on loopback and injects the `window.__adeaDesktop` bridge before the app
boots.

```
apps/desktop/shell          Electrobun shell (Bun main process and the webview)
apps/desktop/scripts        build orchestration (client.mjs, shell.mjs, cloud-config.mjs)
apps/web                    the one UI source (desktop-only surfaces are flag-guarded)
apps/web/dist-desktop       the SPA output the shell serves (built, not committed)
```

## Build and run

Run these from `apps/desktop`:

```sh
bun run typecheck           # checks the shell against workspace sources, no package builds needed
bun run shell:client:build  # builds apps/web's desktop SPA and the packages it needs
bun run shell:build         # builds the client, then bundles the shell with Electrobun
bun run shell:dev           # Electrobun dev loop over the same client build
```

From the repository root, `bun run desktop:live` runs a live desktop: the UI hot-reloads from
Vite and the shell restarts on edit. Add `--hosted` to talk to https://octy.ink.

The packaged app is self-contained: `shell:build` copies the SPA into
`Resources/app/client`, and the window opens at `http://127.0.0.1:4789`. `ADEA_CLIENT_ROOT`
overrides where the shell reads the client from.

## Cloud origin

`shell:client:build` records the cloud origin it built against in `adea-desktop-target.json`
next to the client, and the shell stops at boot if that record is missing or malformed. Only a
release build (`ADEA_DESKTOP_RELEASE_BUILD=true`) targets `https://octy.ink`. Every other build
targets `http://localhost:3000` unless `ADEA_CLOUD_ORIGIN` names another loopback origin. A
development build that talks to a hosted origin needs both `ADEA_CLOUD_ORIGIN` and
`ADEA_ALLOW_HOSTED_CLOUD=true`. `scripts/checks/check-desktop-origins.mjs` enforces this.

## More

- [Updater spec](../../docs/specs/updater.md) and [releasing Adea](https://adea.dev/docs/reference/adea/releasing/)
- [Dev runtime spec](../../docs/specs/dev-runtime.md)
- [Desktop auth spec](../../docs/specs/desktop-auth.md)
