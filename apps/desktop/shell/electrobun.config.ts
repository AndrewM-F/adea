import { signsMacosBuild } from '@adea-ai/app-framework/desktop-build'
import { isReleaseVersion } from '@adea-ai/app-framework/release-version'
import { developerAppIdentity, isDeveloperApp } from '@adea-ai/app-framework/developer-app'
import type { ElectrobunConfig } from 'electrobun'
import desktopPackage from '../package.json'
import { desktopRendererBuild } from './src/desktop-renderer'

// The release workflow builds with the planned release version (a calendar
// version, `-dev.N` for dev builds); every other build uses the package version.
const version = process.env.ADEA_APP_RELEASE_VERSION ?? desktopPackage.version
if (!isReleaseVersion(version)) throw new Error('Invalid desktop release version')

// Adea desktop shell: Bun main process. The window renderer is the system webview on macOS
// (WKWebView), WebView2 on Windows, and the bundled CEF on Linux
// (https://adea.dev/docs/decisions/adea/adr-038-browser-lanes-and-desktop-shell/, "Renderer change (2026-11-25)";
// src/desktop-renderer.ts). Each platform's fragment sets bundleCEF and the default renderer
// (installer qualification checks the packaged build.json for exactly this); where CEF is
// bundled it keeps Chromium's security-relaxing flags off.
const renderer = desktopRendererBuild()

// Features turned off in the Linux window's CEF: CEF's own defaults (as on a 0.146.0 renderer's
// command line) plus the spare renderer. See the Linux `chromiumFlags` below.
const CEF_DISABLED_FEATURES = [
  'AutofillActorMode',
  'GlicActorUi',
  'KillOnInvalidNavigationHeaders',
  'LensOverlay',
  'SpareRendererForSitePerProcess',
] as const

// The developer app (`bun run desktop:live`, the framework's developer app) is its own
// app: named Adea (Dev), its own identifier (so macOS keeps it apart from an installed
// Adea), and the violet colourway as its icon (staged by scripts/live.mjs). The
// framework build hook names its bundle "Adea (Dev).app".
const live = isDeveloperApp()
const developer = developerAppIdentity({ name: 'Adea', identifier: 'dev.adea.desktop' })

export default {
  app: {
    name: live ? developer.name : 'Adea',
    identifier: live ? developer.identifier : 'dev.adea.desktop',
    version,
    // The packaged desktop's sign-in callback scheme (macOS only in Electrobun
    // 2.0.5). This is the source declaration the signed packaging lane reads to
    // register `adea://`; the shell's receiver subscribes to the resulting
    // `open-url` event (`src/auth-callback-channel.ts`). See
    // docs/specs/desktop-auth.md "The callback". The live app registers
    // `adea-dev://` so its sign-in returns to it, not to an installed Adea.
    urlSchemes: live ? ['adea-dev'] : ['adea'],
  },
  scripts: {
    // The framework's checksum-guarded Windows runtime correction (no-op on
    // macOS and Linux); it fails the build on unknown Windows runtime bytes. For the
    // developer app it also names the macOS bundle "Adea (Dev).app". The main-frame-only
    // bridges (#1834) are installed here too: CEF helpers on Linux, and, from the framework
    // release that carries it, the WKWebView native wrapper on macOS.
    postBuild: 'scripts/secure-windows-build.ts',
  },
  build: {
    // `.noindex` keeps Spotlight from listing the live dev bundle as a second app.
    ...(live ? { buildFolder: developer.buildFolder } : {}),
    mainProcess: 'bun',
    views: {},
    // The single-UI client (apps/web's SPA build) is copied into the bundle so
    // the packaged app is self-contained; the shell resolves it next to the
    // bundled main process. Staged by apps/desktop/scripts/client.ts.
    copy: {
      '../../web/dist-desktop/client': 'client',
      // The installed changelog shown in the Version & updates dialog is the
      // repository's full release history (matching Cortana's updater), read
      // at runtime next to the bundled main process.
      '../../../CHANGELOG.md': 'CHANGELOG.md',
      // Adea's licence and the notices of the works it contains or bundles, which must travel
      // with every copy of the app.
      '../../../LICENSE': 'LICENSE',
      '../../../NOTICE': 'NOTICE',
      // Herdr Core, the app's only terminal backend: the pinned release binary
      // for the build's platform, staged and checksum-verified by
      // apps/desktop/scripts/herdr-core.ts (src/herdr-core/pin.json).
      'build/herdr-core': 'herdr-core',
      // Linux: the pinned static bwrap, socat and rg for the sandbox around downloaded apps'
      // background processes (apps/desktop/scripts/sandbox-tools.ts); empty elsewhere.
      'build/sandbox-tools': 'sandbox-tools',
      // ccusage's pinned version and lockfile (not the binary): the Usage app installs it into
      // the data folder with this app's Bun the first time the user turns Usage on
      // (src/ccusage/install.ts). Renovate bumps both files like any npm dependency.
      'resources/ccusage': 'ccusage',
      // The three Dock icon colourways the user can pick in Settings. The
      // bundle's own icon is the white one (`icon.iconset`).
      'resources/app-icons': 'app-icons',
      // The framework's post-exit update helper (shell/src/bun/index.ts runs
      // it), staged from @adea-ai/app-framework by apps/desktop/scripts.
      'build/update-helper.js': 'update-helper.js',
      // The release trust the framework reads to recover an update whose helper was killed
      // (src/update-launch.ts).
      '../release-config.json': 'release-config.json',
      // The device Pi host at the pin in src/pi-device/pi-host-pin.json, downloaded from its
      // Control Plane release and digest-checked by apps/desktop/scripts; empty while unpinned.
      'build/pi-host': 'pi-host',
      // Pi Roam's bridge, built from the source pinned in src/pi-device/roam-bridge-pin.json.
      'build/roam-bridge': 'roam-bridge',
      // The pinned Voice helpers for dictation and read aloud (scripts/desktop/stage-shell.ts,
      // voice-helpers.lock.json). Empty where none are published: the app reports voice
      // unavailable.
      'build/voice-helpers': 'voice-helpers',
    },
    mac: {
      ...renderer.mac,
      ...(live ? { icons: 'build/live-icon.iconset' } : {}),
      // Electrobun signs the finalized stable payload before it archives it.
      // The release builder supplies an ad-hoc identity unless a Developer ID
      // was explicitly configured; ordinary builds without an identity stay
      // unsigned.
      codesign: signsMacosBuild(process.env),
      // The hardened runtime refuses microphone access to an app without this entitlement: no
      // prompt and no row under Privacy & Security › Microphone. ADEA asks from its own process
      // (src/mac-permissions-native.ts); the usage descriptions TCC also needs are added to
      // Info.plist by the postBuild hook (scripts/privacy-usage-descriptions.ts).
      entitlements: {
        'com.apple.security.device.audio-input': true,
        'com.apple.security.automation.apple-events': true,
      },
      // The release build (apps/desktop/scripts/build-release.ts) creates the
      // DMG with the framework's sized disk image; local builds keep Hutch's.
      createDmg: process.env.ADEA_RELEASE_EXTERNAL_DMG !== '1',
    },
    linux: {
      ...renderer.linux,
      // Hutch embeds this PNG and points the generated .desktop entry at it. The .deb and
      // AppImage lanes add their own icon, so without this the Setup installer installed an
      // entry with no Icon= line and the app appeared with a generic icon.
      icon: 'resources/app-icons/white.png',
      chromiumFlags: {
        ...renderer.linux.chromiumFlags,
        // A second launch on the same CEF profile is handed to the running app by Chromium's
        // process singleton, which then opened a default "New Tab" Chrome window for it. With
        // this switch on the handed-over command line it opens nothing; the second shell shows
        // the running window instead (src/single-instance.ts).
        'no-startup-window': true,
        // Electrobun starts CEF with `--disable-gpu` on Linux, which leaves pages without WebGL (Agent
        // Sim drew nothing); `false` removes that default. On a machine without a usable GPU the
        // window still draws in software and WebGL stays off: Chromium's software WebGL needs
        // `enable-unsafe-swiftshader`, which lowers security.
        'disable-gpu': false,
        // Chromium keeps a spare renderer process warm for the next cross-site navigation. Adea's
        // window loads one page and never navigates across sites, so the spare (about 25 MB PSS)
        // only ever sat idle. Electrobun applies this switch after CEF writes its own
        // `disable-features` list and replaces it, so CEF's four are repeated here; check them
        // against a renderer's command line (`--disable-features=`) when CEF is updated.
        'disable-features': CEF_DISABLED_FEATURES.join(','),
        // Keep Chromium's component updater enabled so certificate revocation and
        // transparency metadata continue to receive security updates.
      },
    },
    win: {
      ...renderer.win,
      // Electrobun embeds this into launcher.exe and the bundled bun.exe. Without it the taskbar,
      // Start menu and Explorer showed Bun's own icon. Its PNG-to-ICO step refuses anything over
      // 256 px (PngTooLarge), so this is the white colourway at 256 px, not the 512 px source.
      icon: 'resources/windows-icon.png',
    },
  },
} satisfies ElectrobunConfig
