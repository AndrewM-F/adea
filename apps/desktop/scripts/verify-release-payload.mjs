// Adea's contents gate for the app archive the release workflow stages
// (`release:inspect`, before installer qualification). The framework verifies
// the installer, its embedded archive and the installed version; this checks
// what only Adea knows the bundle must carry.
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tarEnv } from '@adea-ai/app-framework/desktop-build'
import { verifyArchivedVoiceHelpers } from '@adea-ai/app-framework/voice-build'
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
  'windows-x64': '32e58abf3a83fb09f2d784a69a8aa49907ca19291d204b4cafeb0a01fb61552a',
})
/** The framework's helper names: `<name> Helper`, its role variants, `.exe` on Windows. */
const CEF_HELPER = /(?:^|\/)[^/]+ Helper(?: \((?:GPU|Renderer|Plugin|Alerts)\))?(?:\.exe)?$/
const CEF_RUNTIME = { 'linux-x64': '/libcef.so', 'windows-x64': '/libcef.dll' }

// The single-instance Linux launcher. Stock Electrobun's Resources/main.js starts CEF with no
// instance check, so a second launch fails CefInitialize on the shared profile and the running
// app opens a stray Chromium "New Tab" window. The framework's build hook (0.63.0 and later,
// src/native/linux-instance-lock.ts) replaces it with a launcher that takes a per-user flock
// before it starts anything; this gate refuses a Linux archive that still ships the stock one.
export const LINUX_INSTANCE_LOCK_GUARD = 'if (!__adeaLinuxInstanceLock(identifier, channel, name, '

// Git for Windows supplies GNU tar, which otherwise treats a D: path as a remote host.
const archiveEnv = tarEnv(process.env)

function tar(args, encoding = 'utf8', maxBuffer = 512 * 1024 * 1024) {
  const result = spawnSync('tar', ['--zstd', ...args], {
    env: archiveEnv,
    encoding,
    maxBuffer,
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

/** Throws unless the Linux archive's launcher takes the single-instance lock before it starts. */
function assertSingleInstanceLauncher(platform, archive, resources) {
  if (platform !== 'linux-x64') return false
  const launcher = tar(['-xOf', archive, `${resources}/main.js`])
  if (!launcher.includes(LINUX_INSTANCE_LOCK_GUARD))
    throw new Error(
      'The app archive ships the stock Linux launcher, which has no single-instance lock'
    )
  return true
}

/**
 * Throws unless the macOS archive packages exactly the Voice helpers voice-helpers.lock.json pins
 * (dictation and read aloud): present, the pinned version and code, never a local development
 * staging, no symlinks, and each one starts (`--version`) and reports the pinned release. The
 * framework's gate extracts and checks them; the app build signed them again, so it compares the
 * signature-independent code digest, not the file sha256.
 */
function assertPinnedVoiceHelpers(archive, entries, resources, options) {
  const prefix = `${resources}/app/voice-helpers/`
  if (!entries.some((entry) => entry.replace(/^\.\//, '').startsWith(prefix)))
    throw new Error('The app archive is missing the Voice helpers (voice-helpers)')
  return verifyArchivedVoiceHelpers({
    appRoot: options.voiceAppRoot ?? dirname(dirname(fileURLToPath(import.meta.url))),
    archive,
    appName: resources.split('.app/')[0],
    target: 'macos-arm64',
    env: archiveEnv,
  })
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
    // The launcher, which on Linux must carry the single-instance lock.
    ...(platform === 'linux-x64' ? [`${resources}/main.js`] : []),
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
  const clientTarget = assertReleaseTarget(
    tar(['-xOf', archive, `${resources}/app/client/adea-desktop-target.json`])
  )
  const voiceHelpers = mac ? assertPinnedVoiceHelpers(archive, entries, resources, options) : 0
  const singleInstance = assertSingleInstanceLauncher(platform, archive, resources)
  return {
    files: listing.size,
    cloudOrigin: clientTarget.cloudOrigin,
    cefHelpers,
    voiceHelpers,
    singleInstance,
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [platform, archive, ...extra] = process.argv.slice(2)
  if (!platform || !archive || extra.length)
    throw new Error('usage: verify-release-payload.mjs PLATFORM ARCHIVE')
  console.log(JSON.stringify(verifyReleasePayload(platform, archive)))
}
