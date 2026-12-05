// Which renderer draws Adea's window on each platform (docs/decisions/0006, "Renderer change
// (2026-11-25)"): the system webview on macOS (WKWebView) and Windows (WebView2), so neither bundle
// carries Chromium, and the bundled CEF on Linux, where WebKitGTK varies by distro. On both system
// webviews the framework's patched native wrappers keep Electrobun's bridges to the main frame.
// The sidebar browser never uses this renderer: its lanes run in a separate headless Chrome.
//
// electrobun.config.ts builds each platform with this renderer, and the shell creates its window
// and updater with the running platform's, so the window always matches the packaged build.json.
// Once a framework release with per-platform profiles is consumed, this is
// `createRendererProfile(DESKTOP_RENDERERS)` and `profile.rendererFor(process.platform)`.
import {
  createRendererProfile,
  type DesktopRenderer,
} from '@adea-ai/app-framework/renderer-profile'

export type DesktopBuildPlatform = 'mac' | 'win' | 'linux'

export const DESKTOP_RENDERERS: Readonly<Record<DesktopBuildPlatform, DesktopRenderer>> =
  Object.freeze({ mac: 'native', win: 'native', linux: 'cef' })

/** The Electrobun build platform for a Node `process.platform`. */
function desktopBuildPlatform(platform: string): DesktopBuildPlatform {
  if (platform === 'darwin') return 'mac'
  if (platform === 'win32') return 'win'
  if (platform === 'linux') return 'linux'
  throw new Error(`Unsupported desktop platform: ${platform}`)
}

/** The renderer the running platform's build bundles and makes its default. */
export function desktopRendererFor(platform: string): DesktopRenderer {
  return DESKTOP_RENDERERS[desktopBuildPlatform(platform)]
}

/**
 * The framework's build fragment for each platform: `bundleCEF` and `defaultRenderer` (and CEF's
 * security flags where CEF is bundled). Installer qualification checks build.json for these.
 */
export function desktopRendererBuild() {
  return {
    mac: createRendererProfile(DESKTOP_RENDERERS.mac).build.mac,
    win: createRendererProfile(DESKTOP_RENDERERS.win).build.win,
    linux: createRendererProfile(DESKTOP_RENDERERS.linux).build.linux,
  }
}
