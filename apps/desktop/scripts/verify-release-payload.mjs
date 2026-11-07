// Adea's contents gate for the app archive the release workflow stages
// (`release:inspect`, before installer qualification). The framework verifies
// the installer, its embedded archive and the installed version; this checks
// what only Adea knows the bundle must carry.
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { simPayloadOffenders } from '../../../scripts/check-desktop-sim-payload.mjs'
import { assertReleaseTarget } from './verify-release-target.mjs'

const PLATFORMS = ['macos-arm64', 'windows-x64', 'linux-x64']

// The CEF render-process helpers (#1834). Stock Electrobun 2.0.5 helpers install
// its native bridges in every frame, so a cross-origin iframe such as the hosted
// Agent Sim could reach the internal RPC. The framework's build hook
// (shell/scripts/secure-windows-build.ts) swaps them for the main-frame-only
// build before signing; this gate refuses an archive that still ships the stock
// bytes. The digests are the framework's pins (`stockHelperSha256` in
// @adea-ai/app-framework/dist/native/cef-helper.js; a test keeps them equal).
// macOS signs the helpers after the hook, so their file digest never equals the
// stock pin there; the installed-app frame probe covers macOS
// (scripts/installed_app_frame_bridge_probe.py).
export const STOCK_CEF_HELPER_SHA256 = Object.freeze({
  'linux-x64': 'e12d251e2aef2ebc950507075a51239726b4dcd807af4812b4ea762a69ef7ccd',
  'windows-x64': '327e27822d813926bd03dba3caf1e12416981d4c6b973ba9f7cfd90b573e5a1b',
})
/** The framework's helper names: `<name> Helper`, its role variants, `.exe` on Windows. */
const CEF_HELPER = /(?:^|\/)[^/]+ Helper(?: \((?:GPU|Renderer|Plugin|Alerts)\))?(?:\.exe)?$/
const CEF_RUNTIME = { 'linux-x64': '/libcef.so', 'windows-x64': '/libcef.dll' }

// Git for Windows supplies GNU tar, which otherwise treats a D: path as a remote host.
const tarEnv =
  process.platform === 'win32' &&
  /GNU tar/i.test(spawnSync('tar', ['--version'], { encoding: 'utf8' }).stdout ?? '')
    ? { ...process.env, TAR_OPTIONS: '--force-local' }
    : process.env

function tar(args, encoding = 'utf8') {
  const result = spawnSync('tar', ['--zstd', ...args], {
    env: tarEnv,
    encoding,
    maxBuffer: 512 * 1024 * 1024,
    timeout: 120_000,
  })
  if (result.error || result.status !== 0)
    throw new Error(`Could not read the app archive: ${result.error?.message ?? result.stderr}`)
  return result.stdout
}

/** Throws when the Linux or Windows archive lacks CEF helpers or ships a stock one. */
function assertMainFrameOnlyHelpers(platform, archive, entries, stock) {
  if (!stock) return 0
  if (!entries.some((entry) => entry.endsWith(CEF_RUNTIME[platform])))
    throw new Error(
      `The app archive is missing the bundled CEF runtime (${CEF_RUNTIME[platform].slice(1)})`
    )
  const helpers = entries.filter((entry) => CEF_HELPER.test(entry))
  if (!helpers.length) throw new Error('The app archive is missing the CEF helpers')
  for (const helper of helpers) {
    const digest = createHash('sha256')
      .update(tar(['-xOf', archive, helper], 'buffer'))
      .digest('hex')
    if (digest === stock)
      throw new Error(
        `The app archive ships the stock CEF helper ${helper.replace(/^\.\//, '')}, which exposes the native bridges to every frame`
      )
  }
  return helpers.length
}

/**
 * Throws unless `archive` is a release-built Adea app with every bundled component.
 * `stockCefHelperSha256` replaces the pinned stock helper digest (tests only).
 */
export function verifyReleasePayload(platform, archive, options = {}) {
  if (!PLATFORMS.includes(platform)) throw new Error('Unsupported release platform')
  const mac = platform === 'macos-arm64'
  const resources = mac ? 'Adea.app/Contents/Resources' : 'Adea/Resources'
  const required = [
    // The single-UI client and the build target recorded beside it.
    `${resources}/app/client/index.html`,
    `${resources}/app/client/adea-desktop-target.json`,
    // The pinned Herdr Core, which runs every terminal, and its provenance
    // record: without them the app has no terminal backend.
    `${resources}/app/herdr-core/herdr-core${platform === 'windows-x64' ? '.exe' : ''}`,
    `${resources}/app/herdr-core/herdr-core.json`,
    // On Windows Core opens terminals through the console host that ships beside it.
    ...(platform === 'windows-x64'
      ? [
          `${resources}/app/herdr-core/conpty/conpty.dll`,
          `${resources}/app/herdr-core/conpty/x64/OpenConsole.exe`,
        ]
      : []),
    // The framework's post-exit update helper; in-app updates cannot apply without it.
    `${resources}/app/update-helper.js`,
    ...(mac
      ? [
          // The bundled CEF renderer, and the icon Hutch converts from
          // shell/icon.iconset while packing.
          'Adea.app/Contents/Frameworks/Chromium Embedded Framework.framework/Chromium Embedded Framework',
          `${resources}/AppIcon.icns`,
        ]
      : []),
  ]
  // Entry names as stored (to extract by) and without a leading `./` (to match).
  const entries = tar(['-tf', archive]).split(/\r?\n/).filter(Boolean)
  const paths = entries.map((path) => path.replace(/^\.\//, ''))
  const listing = new Set(paths)
  const missing = required.filter((path) => !listing.has(path))
  // The managed agent installs from the bundled pinned archive; without it a
  // fresh install falls back to a network fetch and fails offline.
  const managedPi = `${resources}/app/managed-pi/managed-pi-`
  if (!paths.some((path) => path.startsWith(managedPi) && path.endsWith('.archive')))
    missing.push(`${managedPi}*.archive`)
  if (missing.length) throw new Error(`The app archive is missing ${missing.join(', ')}`)
  const cefHelpers = assertMainFrameOnlyHelpers(
    platform,
    archive,
    entries,
    options.stockCefHelperSha256 ?? STOCK_CEF_HELPER_SHA256[platform]
  )
  const offenders = simPayloadOffenders(paths)
  if (offenders.length) throw new Error(`Desktop contains Sim payload: ${offenders.join(', ')}`)
  // A locally built or hosted-dev client would talk to the wrong cloud.
  const target = assertReleaseTarget(
    tar(['-xOf', archive, `${resources}/app/client/adea-desktop-target.json`])
  )
  return { files: listing.size, cloudOrigin: target.cloudOrigin, cefHelpers }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [platform, archive, ...extra] = process.argv.slice(2)
  if (!platform || !archive || extra.length)
    throw new Error('usage: verify-release-payload.mjs PLATFORM ARCHIVE')
  console.log(JSON.stringify(verifyReleasePayload(platform, archive)))
}
