// Adea's contents gate for the app archive the release workflow stages
// (`release:inspect`, before installer qualification). The framework verifies
// the installer, its embedded archive and the installed version; this checks
// what only Adea knows the bundle must carry.
//
// The host module for apps/desktop/scripts/verify-release-payload.ts, whose IO runs on Effect.
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { zstdDecompressSync } from 'node:zlib'
import { tarEnv } from '@adea-ai/app-framework/desktop-build'
import * as frameworkDesktopHook from '@adea-ai/app-framework/desktop-build-hook'
import {
  verifyAppVoiceHelpers,
  verifyArchivedVoiceHelpers,
} from '@adea-ai/app-framework/voice-build'
import { Effect } from 'effect'

import { machoCodeDigest } from '../../apps/desktop/scripts/macho-code-digest.ts'
import { assertReleaseTarget } from '../../apps/desktop/scripts/verify-release-target.ts'
import {
  LINUX_ACTIVATION_HELPER,
  launcherUsesLinuxActivation,
  linuxInstanceActivationBytes,
} from '../../apps/desktop/shell/scripts/package-linux-instance-activation.ts'
import { simPayloadOffenders } from '../checks/check-desktop-sim-payload.ts'
import {
  HostOperationFailure,
  hostNative,
  hostSync,
  runHostEffect,
  runHostMain,
  runHostSync,
} from '../tooling/host-effect.ts'
import { hostedIntelVoiceRoot } from '../../apps/desktop/scripts/hosted-intel-voice-root.ts'
import {
  desktopArchiveResources,
  isDesktopReleasePlatform,
  type DesktopReleasePlatform,
} from './package-layout.ts'

const repositoryRoot = dirname(dirname(dirname(fileURLToPath(import.meta.url))))
const desktopRoot = join(repositoryRoot, 'apps', 'desktop')

type ReleasePlatform = DesktopReleasePlatform
type MacReleasePlatform = Extract<ReleasePlatform, `macos-${string}`>

// The window renderer each platform ships (shell/src/desktop-renderer.ts): the system webview on
// macOS (WKWebView) and Windows (WebView2), so their archives must not carry CEF at all, and CEF
// on Linux.
export const PLATFORM_RENDERER = Object.freeze({
  'macos-arm64': 'native',
  'macos-x64': 'native',
  'windows-x64': 'native',
  'linux-x64': 'cef',
  'linux-arm64': 'cef',
})

// The CEF render-process helpers (#1834). Stock Electrobun 2.0.5 helpers install
// its native bridges in every frame, so a cross-origin iframe such as the hosted
// Agent Sim could reach the internal RPC. The framework's build hook
// (shell/scripts/secure-windows-build.ts) swaps them for the main-frame-only
// build before signing; this gate refuses an archive that still ships the stock
// bytes. The digests are the framework's pins (`stockHelperSha256` in
// @adea-ai/app-framework/dist/native/cef-helper-policy.js; a test keeps them equal).
export const STOCK_CEF_HELPER_SHA256: Readonly<Record<string, string>> = Object.freeze({
  'linux-x64': 'e12d251e2aef2ebc950507075a51239726b4dcd807af4812b4ea762a69ef7ccd',
  'linux-arm64': 'c7c10536a9c23229bd063856acdf64680a726dd307242c1486840a5f1c47c679',
})
/** The framework's helper names: `<name> Helper`, its role variants, `.exe` on Windows. */
const CEF_HELPER = /(?:^|\/)[^/]+ Helper(?: \((?:GPU|Renderer|Plugin|Alerts)\))?(?:\.exe)?$/
const CEF_RUNTIME: Readonly<Record<string, string>> = {
  'linux-x64': '/libcef.so',
  'linux-arm64': '/libcef.so',
}
/** Any bundled CEF runtime, on any platform. */
const ANY_CEF_RUNTIME =
  /(?:^|\/)(?:Chromium Embedded Framework\.framework|libcef\.so|libcef\.dll)(?:\/|$)/i

// The same gap on WKWebView (#1834): stock Electrobun 2.0.5's macOS native wrapper injects its
// preload, with the RPC transport key, into every frame and takes bridge messages from any
// frame. The framework's build hook replaces it with the main-frame-only build (Electrobun
// 2.0.6's guard, backported); this refuses an archive that still ships the stock 2.0.5 code.
// The app build signs the library again, so this is the signature-independent code digest
// (macho-code-digest.ts) of electrobun-core-darwin-arm64's libNativeWrapper.dylib at v2.0.5.
export const STOCK_NATIVE_WRAPPER_CODE_DIGEST =
  'daf31d69916da4735742bc5953f4084d88809e58502fd3aee2200692942ff328'
// The same digest of the official v2.0.5 electrobun-core-darwin-x64 archive (outer SHA-256:
// c0367a7d4d5a5470b44c462a78a4841bd12ed040fdc2502a86364875de4ca0df).
const STOCK_INTEL_NATIVE_WRAPPER_CODE_DIGEST =
  'd466c9fc8bef75a2aa047a5b8a917fe35f9a7b78121373be735d7e261c6b4eee'
const macWrapperArch = (platform: string): 'arm64' | 'x64' | undefined =>
  platform === 'macos-arm64' ? 'arm64' : platform === 'macos-x64' ? 'x64' : undefined
const NATIVE_WRAPPER = 'Adea.app/Contents/MacOS/libNativeWrapper.dylib'

// The same gap on WebView2: stock Electrobun 2.0.5's Windows native wrapper adds its preload, with
// the RPC transport key, to every frame, leaves DevTools on and starts WebView2 with web security
// off. The framework's build hook (0.77.0 and later, src/native/windows-native-wrapper.ts) rebuilds
// it from the pinned sources with the main-frame-only preload and release settings; this refuses
// an archive that still ships the stock 2.0.5 DLL or the framework's older binary-patched copy of
// it (the sha256 pins of windows-runtime-patch.ts; a test keeps them equal).
export const STOCK_WINDOWS_NATIVE_WRAPPER_SHA256 = Object.freeze([
  'e162c21696c1676bd4522e0c94d934aa32a6394aea852687d111ab86ed97fe1b',
  '4806357dc333785ae22cdf3526d623cd56283d9c374ceafbf847c3ba6d5d59c3',
])
const WINDOWS_NATIVE_WRAPPER = 'Adea/bin/libNativeWrapper.dll'
/** The environment variable the framework's patched WebView2 wrapper gates DevTools on. */
const WEBVIEW2_DEVELOPER_TOOLS_VARIABLE = 'ELECTROBUN_WEBVIEW2_DEVELOPER_TOOLS'

// The single-instance Linux launcher. Stock Electrobun's Resources/main.js starts CEF with no
// instance check, so a second launch fails CefInitialize on the shared profile and the running
// app opens a stray Chromium "New Tab" window. The framework's build hook (0.63.0 and later,
// src/native/linux-instance-lock.ts) replaces it with a launcher that takes a per-user flock
// before it starts anything; this gate refuses a Linux archive that still ships the stock one.
export const LINUX_INSTANCE_LOCK_GUARD = 'if (!__adeaLinuxInstanceLock(identifier, channel, name, '

// Git for Windows supplies GNU tar, which otherwise treats a D: path as a remote host.
const archiveEnv = tarEnv(process.env)
const fail = (message: string) => Effect.fail(new HostOperationFailure(new Error(message)))

/** Everything a caller can override; the pinned digests are only replaced by tests. */
export type PayloadOptions = {
  stockCefHelperSha256?: string
  stockNativeWrapperDigest?: string
  stockWindowsNativeWrapperSha256?: readonly string[]
  patchedNativeWrapper?: Uint8Array | undefined
  patchedLinuxActivationHelper?: Buffer | undefined
  requireLinuxActivation?: boolean
  voiceAppRoot?: string
}

/** How to read one app archive: a zstd-aware tar, or the .tar this process decompressed. */
type ReadableArchive = { flags: readonly string[]; path: string }

// tar --zstd runs the `zstd` program, which Windows (and the Windows build host) does not have:
// release:inspect stopped there with "zstd: Cannot exec". Without it, each archive is decompressed
// once in process into a temporary .tar that tar then reads directly.
let zstdProgram: boolean | undefined
const plainArchives = new Map<string, string>()
let plainDirectory: string | undefined

function readableArchiveEffect(
  archive: string
): Effect.Effect<ReadableArchive, HostOperationFailure> {
  return Effect.gen(function* () {
    if (zstdProgram === undefined) {
      zstdProgram =
        (yield* hostSync(() => spawnSync('zstd', ['--version'], { encoding: 'utf8' }))).status === 0
    }
    if (zstdProgram) return { flags: ['--zstd'], path: archive }
    let plain = plainArchives.get(archive)
    if (!plain) {
      if (!plainDirectory) {
        const created = yield* hostSync(() => mkdtempSync(join(tmpdir(), 'adea-payload-')))
        plainDirectory = created
        process.once('exit', () => rmSync(created, { recursive: true, force: true }))
      }
      plain = join(plainDirectory, `${plainArchives.size}.tar`)
      const compressed = yield* hostSync(() => readFileSync(archive))
      yield* hostSync(() => writeFileSync(plain!, zstdDecompressSync(compressed)))
      plainArchives.set(archive, plain)
    }
    return { flags: [], path: plain }
  })
}

/** Runs tar on an app archive; args[1] is always the archive (-tf, -tvf or -xOf <archive>). */
function tarTextEffect(
  args: readonly string[],
  maxBuffer = 512 * 1024 * 1024
): Effect.Effect<string, HostOperationFailure> {
  return Effect.gen(function* () {
    const { flags, path } = yield* readableArchiveEffect(args[1]!)
    const result = yield* hostSync(() =>
      spawnSync('tar', [...flags, args[0]!, path, ...args.slice(2)], {
        env: archiveEnv,
        encoding: 'utf8',
        maxBuffer,
        timeout: 120_000,
      })
    )
    if (result.error || result.status !== 0)
      return yield* fail(
        `Could not read the app archive: ${result.error?.message ?? result.stderr}`
      )
    return result.stdout
  })
}

function tarBufferEffect(
  args: readonly string[],
  maxBuffer = 512 * 1024 * 1024
): Effect.Effect<Buffer, HostOperationFailure> {
  return Effect.gen(function* () {
    const { flags, path } = yield* readableArchiveEffect(args[1]!)
    const result = yield* hostSync(() =>
      spawnSync('tar', [...flags, args[0]!, path, ...args.slice(2)], {
        env: archiveEnv,
        encoding: 'buffer',
        maxBuffer,
        timeout: 120_000,
      })
    )
    if (result.error || result.status !== 0)
      return yield* fail(
        `Could not read the app archive: ${result.error?.message ?? result.stderr}`
      )
    return result.stdout
  })
}

/** Throws when a CEF (Linux) archive lacks CEF helpers or ships a stock one. */
function assertMainFrameOnlyHelpersEffect(
  platform: ReleasePlatform,
  archive: string,
  entries: readonly string[],
  stock: string
): Effect.Effect<number, HostOperationFailure> {
  return Effect.gen(function* () {
    if (PLATFORM_RENDERER[platform] !== 'cef') return 0
    const runtime = CEF_RUNTIME[platform]
    if (!stock || !runtime) return yield* fail(`No CEF payload policy for ${platform}`)
    if (!entries.some((entry) => entry.endsWith(runtime)))
      return yield* fail(`The app archive is missing the bundled CEF runtime (${runtime.slice(1)})`)
    const helpers = entries.filter((entry) => CEF_HELPER.test(entry))
    if (!helpers.length) return yield* fail('The app archive is missing the CEF helpers')
    for (const helper of helpers) {
      const bytes = yield* tarBufferEffect(['-xOf', archive, helper])
      const digest = createHash('sha256').update(bytes).digest('hex')
      if (digest === stock)
        return yield* fail(
          `The app archive ships the stock CEF helper ${helper.replace(/^\.\//, '')}, which exposes the native bridges to every frame`
        )
    }
    return helpers.length
  })
}

/** Throws when a system webview archive (macOS, Windows) still bundles CEF. */
function assertNoCef(platform: ReleasePlatform, paths: readonly string[]): void {
  if (PLATFORM_RENDERER[platform] !== 'native') return
  const cef = paths.find((path) => ANY_CEF_RUNTIME.test(path))
  if (cef)
    throw new Error(
      `The ${platform} app renders with the system webview, but its archive bundles CEF (${cef})`
    )
}

/** The environment variable the framework's patched macOS wrapper gates developer extras on. */
const WEBKIT_DEVELOPER_EXTRAS_VARIABLE = 'ELECTROBUN_WEBKIT_DEVELOPER_EXTRAS'

/** Throws unless the macOS archive's WKWebView wrapper is the main-frame-only build. */
function assertMainFrameOnlyNativeWrapperEffect(
  archive: string,
  entries: readonly string[],
  stock: string,
  patched: Uint8Array | undefined,
  arch: 'arm64' | 'x64'
): Effect.Effect<true, HostOperationFailure> {
  return Effect.gen(function* () {
    const entry = entries.find((path) => path.replace(/^\.\//, '') === NATIVE_WRAPPER)
    if (!entry) return yield* fail(`The app archive is missing ${NATIVE_WRAPPER}`)
    const bytes = yield* tarBufferEffect(['-xOf', archive, entry])
    // A wrapper this digest cannot read (universal, 32-bit, not Mach-O) is not the matching native build the
    // framework produces, so it fails here rather than falling back to the file's own sha256.
    const digest = machoCodeDigest(bytes, arch)
    if (!digest)
      return yield* fail(
        `The app archive ships a WKWebView wrapper that is not a thin ${arch} Mach-O`
      )
    if (digest === stock)
      return yield* fail(
        'The app archive ships the stock Electrobun 2.0.5 WKWebView wrapper, which exposes the native bridges to every frame'
      )
    // The framework's patched wrapper reads this variable to offer the Web Inspector in a developer
    // build only; a wrapper without it has WebKit's developer extras on in every build.
    if (!bytes.includes(Buffer.from(WEBKIT_DEVELOPER_EXTRAS_VARIABLE)))
      return yield* fail(
        'The app archive ships a WKWebView wrapper that offers the Web Inspector in release builds'
      )
    // Provenance: the shipped library must be the one the framework's build hook compiled from its
    // pinned Electrobun sources and reviewed patches on this machine (patchedNativeWrapperProvenance),
    // re-signed by the app build but otherwise byte-identical.
    if (!patched)
      return yield* fail(
        "The macOS release check needs the framework's patched WKWebView wrapper to compare against"
      )
    const expected = machoCodeDigest(patched, arch)
    if (!expected || digest !== expected)
      return yield* fail(
        "The app archive's WKWebView wrapper is not the framework's patched build for this release"
      )
    return true as const
  })
}

/**
 * Throws unless the Windows archive's WebView2 wrapper is the framework's patched build from this
 * machine. Windows releases ship unsigned, so the shipped DLL must be byte-identical to it; signing
 * them later needs an Authenticode-independent digest here, as macOS has.
 */
function assertMainFrameOnlyWindowsWrapperEffect(
  archive: string,
  entries: readonly string[],
  stock: readonly string[],
  patched: Uint8Array | undefined
): Effect.Effect<true, HostOperationFailure> {
  return Effect.gen(function* () {
    const entry = entries.find((path) => path.replace(/^\.\//, '') === WINDOWS_NATIVE_WRAPPER)
    if (!entry) return yield* fail(`The app archive is missing ${WINDOWS_NATIVE_WRAPPER}`)
    const bytes = yield* tarBufferEffect(['-xOf', archive, entry])
    const digest = createHash('sha256').update(bytes).digest('hex')
    if (stock.includes(digest))
      return yield* fail(
        'The app archive ships the stock Electrobun 2.0.5 WebView2 wrapper, which exposes the native bridges to every frame'
      )
    if (!bytes.includes(Buffer.from(WEBVIEW2_DEVELOPER_TOOLS_VARIABLE)))
      return yield* fail(
        'The app archive ships a WebView2 wrapper that offers DevTools in release builds'
      )
    if (!patched)
      return yield* fail(
        "The Windows release check needs the framework's patched WebView2 wrapper to compare against"
      )
    if (digest !== createHash('sha256').update(patched).digest('hex'))
      return yield* fail(
        "The app archive's WebView2 wrapper is not the framework's patched build for this release"
      )
    return true as const
  })
}

/** Throws unless the Linux archive's launcher takes the single-instance lock before it starts. */
function assertSingleInstanceLauncherEffect(
  platform: string,
  archive: string,
  resources: string,
  entries: readonly string[],
  options: PayloadOptions
): Effect.Effect<boolean, HostOperationFailure> {
  return Effect.gen(function* () {
    if (!platform.startsWith('linux-')) return false
    const launcher = yield* tarTextEffect(['-xOf', archive, `${resources}/main.js`])
    if (yield* hostSync(() => launcherUsesLinuxActivation(launcher))) {
      const path = `${resources}/${LINUX_ACTIVATION_HELPER}`
      const matches = entries.filter((entry) => entry.replace(/^\.\//, '') === path)
      const [helper] = matches
      if (
        matches.length !== 1 ||
        !(yield* tarTextEffect(['-tvf', archive, helper!])).startsWith('-')
      )
        return yield* fail(
          'The app archive needs exactly one regular Linux instance activation helper'
        )
      const helperBytes = yield* tarBufferEffect(['-xOf', archive, helper!])
      if (!options.patchedLinuxActivationHelper?.equals(helperBytes))
        return yield* fail('The Linux instance activation helper differs from its source build')
      return true
    }
    if (
      options.requireLinuxActivation ??
      frameworkDesktopHook.linuxLauncherSupportsActivation === true
    )
      return yield* fail(
        'The pinned Framework requires the Linux launcher instance activation guard'
      )
    if (!launcher.includes(LINUX_INSTANCE_LOCK_GUARD))
      return yield* fail(
        'The app archive ships the stock Linux launcher, which has no single-instance lock'
      )
    return true
  })
}

/**
 * Throws unless the macOS archive packages exactly the Voice helpers voice-helpers.lock.json pins
 * (dictation and read aloud): present, the pinned version and code, never a local development
 * staging, no symlinks, and each one starts (`--version`) and reports the pinned release. The
 * framework's gate extracts and checks them; the app build signed them again, so it compares the
 * signature-independent code digest, not the file sha256.
 */
function assertPinnedVoiceHelpersEffect(
  archive: string,
  entries: readonly string[],
  resources: string,
  platform: MacReleasePlatform,
  options: PayloadOptions
): Effect.Effect<number, HostOperationFailure> {
  return Effect.gen(function* () {
    const prefix = `${resources}/app/voice-helpers/`
    if (!entries.some((entry) => entry.replace(/^\.\//, '').startsWith(prefix)))
      return yield* fail('The app archive is missing the Voice helpers (voice-helpers)')
    const appRoot =
      options.voiceAppRoot ??
      (platform === 'macos-x64' ? yield* hostSync(() => hostedIntelVoiceRoot()) : undefined) ??
      desktopRoot
    return yield* hostSync(() =>
      verifyArchivedVoiceHelpers({
        appRoot,
        archive,
        appName: resources.split('.app/')[0],
        target: platform,
        env: archiveEnv,
      })
    )
  })
}

/**
 * The same gate for a Linux or Windows archive, whose layout the framework's archive check does not
 * read: the packaged helpers are extracted and compared with the lock, and each one starts on a
 * matching machine. A platform the lock pins no helper for must ship none.
 */
function assertPinnedPortableVoiceHelpersEffect(
  archive: string,
  entries: readonly string[],
  resources: string,
  platform: Exclude<ReleasePlatform, MacReleasePlatform>,
  options: PayloadOptions
): Effect.Effect<number, HostOperationFailure> {
  return Effect.gen(function* () {
    const appRoot = options.voiceAppRoot ?? desktopRoot
    const lock = yield* hostSync(
      () =>
        JSON.parse(readFileSync(join(appRoot, 'voice-helpers.lock.json'), 'utf8')) as {
          helpers: Record<string, Record<string, unknown>>
        }
    )
    const pinned = Object.values(lock.helpers).some((targets) => targets[platform])
    const prefix = `${resources}/app/voice-helpers/`
    const members = entries.filter((entry) => {
      const path = entry.replace(/^\.\//, '')
      return path.startsWith(prefix) && !path.endsWith('/')
    })
    if (!pinned) {
      if (members.length)
        return yield* fail(
          `The app archive has Voice helpers the lock does not pin for ${platform}`
        )
      return 0
    }
    if (!members.length)
      return yield* fail('The app archive is missing the Voice helpers (voice-helpers)')
    const scratch = yield* hostSync(() => mkdtempSync(join(tmpdir(), 'adea-voice-helpers-')))
    return yield* Effect.gen(function* () {
      // GNU tar reads backslash escapes in the -C path: `Temp\adea-…` would name a BEL character.
      const target = scratch.replaceAll(sep, '/')
      yield* tarTextEffect(['-xf', archive, '-C', target, ...members])
      yield* hostSync(() =>
        verifyAppVoiceHelpers({ appRoot, dir: join(scratch, prefix), target: platform })
      )
      return members.length
    }).pipe(Effect.ensuring(Effect.sync(() => rmSync(scratch, { recursive: true, force: true }))))
  })
}

/** What the contents gate proved about one archive. */
export type PayloadContents = {
  files: number
  cloudOrigin: string
  renderer: 'native' | 'cef' | undefined
  cefHelpers: number
  nativeWrapper: boolean
  voiceHelpers: number
  singleInstance: boolean
}

function verifyReleasePayloadEffect(
  platform: string,
  archive: string,
  options: PayloadOptions
): Effect.Effect<PayloadContents, HostOperationFailure> {
  return Effect.gen(function* () {
    if (!isDesktopReleasePlatform(platform)) return yield* fail('Unsupported release platform')
    const mac = macWrapperArch(platform)
    const resources = desktopArchiveResources(platform)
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
      ...(platform.startsWith('linux-') ? [`${resources}/main.js`] : []),
      // The icon Hutch converts from shell/icon.iconset while packing.
      ...(mac ? [`${resources}/AppIcon.icns`] : []),
    ]
    // Entry names as stored (to extract by) and without a leading `./` (to match).
    const entries = (yield* tarTextEffect(['-tf', archive])).split(/\r?\n/).filter(Boolean)
    const paths = entries.map((path) => path.replace(/^\.\//, ''))
    const listing = new Set(paths)
    const missing = required.filter((path) => !listing.has(path))
    if (missing.length) return yield* fail(`The app archive is missing ${missing.join(', ')}`)
    yield* hostSync(() => assertNoCef(platform, paths))
    const nativeWrapper = mac
      ? yield* assertMainFrameOnlyNativeWrapperEffect(
          archive,
          entries,
          options.stockNativeWrapperDigest ??
            (mac === 'x64'
              ? STOCK_INTEL_NATIVE_WRAPPER_CODE_DIGEST
              : STOCK_NATIVE_WRAPPER_CODE_DIGEST),
          options.patchedNativeWrapper,
          mac
        )
      : platform === 'windows-x64'
        ? yield* assertMainFrameOnlyWindowsWrapperEffect(
            archive,
            entries,
            options.stockWindowsNativeWrapperSha256 ?? STOCK_WINDOWS_NATIVE_WRAPPER_SHA256,
            options.patchedNativeWrapper
          )
        : false
    const cefHelpers = yield* assertMainFrameOnlyHelpersEffect(
      platform,
      archive,
      entries,
      options.stockCefHelperSha256 ?? STOCK_CEF_HELPER_SHA256[platform] ?? ''
    )
    const offenders = simPayloadOffenders(paths)
    if (offenders.length)
      return yield* fail(`Desktop contains Sim payload: ${offenders.join(', ')}`)
    // A locally built or hosted-dev client would talk to the wrong cloud.
    const targetJson = yield* tarTextEffect([
      '-xOf',
      archive,
      `${resources}/app/client/adea-desktop-target.json`,
    ])
    const clientTarget = yield* hostSync(() => assertReleaseTarget(targetJson))
    const voiceHelpers =
      platform === 'macos-arm64' || platform === 'macos-x64'
        ? yield* assertPinnedVoiceHelpersEffect(archive, entries, resources, platform, options)
        : yield* assertPinnedPortableVoiceHelpersEffect(
            archive,
            entries,
            resources,
            platform,
            options
          )
    const singleInstance = yield* assertSingleInstanceLauncherEffect(
      platform,
      archive,
      resources,
      entries,
      options
    )
    return {
      files: listing.size,
      cloudOrigin: clientTarget.cloudOrigin,
      renderer: PLATFORM_RENDERER[platform],
      cefHelpers,
      nativeWrapper,
      voiceHelpers,
      singleInstance,
    }
  })
}

/**
 * Throws unless `archive` is a release-built Adea app with every bundled component.
 * `stockCefHelperSha256`, `stockNativeWrapperDigest` and `stockWindowsNativeWrapperSha256` replace
 * the pinned stock digests (tests only). `patchedNativeWrapper` (macOS and Windows, required) holds
 * the bytes of the framework's patched WKWebView or WebView2 wrapper from this machine's build
 * (nativeWrapperProvenanceBytes below).
 */
export function verifyReleasePayload(
  platform: string,
  archive: string,
  options: PayloadOptions = {}
): PayloadContents {
  return runHostSync(verifyReleasePayloadEffect(platform, archive, options))
}

function nativeWrapperProvenanceBytesEffect(
  platform: string,
  env: NodeJS.ProcessEnv
): Effect.Effect<Buffer | undefined, HostOperationFailure> {
  return Effect.gen(function* () {
    const mac = macWrapperArch(platform)
    if (!mac && platform !== 'windows-x64') return undefined
    const hook = yield* hostNative(() => import('@adea-ai/app-framework/desktop-build-hook'))
    const provenance = mac
      ? hook.patchedNativeWrapperProvenance
      : hook.patchedWindowsNativeWrapperProvenance
    const { path, sha256 } = yield* hostNative(() =>
      provenance(mac ? { ...env, ELECTROBUN_ARCH: mac } : env)
    )
    const bytes = yield* hostNative(() => readFile(path))
    if (createHash('sha256').update(bytes).digest('hex') !== sha256)
      return yield* fail('The framework changed its patched native wrapper while it was read')
    if (mac && !machoCodeDigest(bytes, mac))
      return yield* fail(`The framework did not provide a thin ${mac} WKWebView wrapper`)
    return bytes
  })
}

/**
 * The bytes of the patched native wrapper (WKWebView on macOS, WebView2 on Windows) the framework's
 * build hook built on this machine for the current pinned recipe, or undefined on Linux. Throws
 * when the build has not produced it.
 */
export function nativeWrapperProvenanceBytes(
  platform: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<Buffer | undefined> {
  return runHostEffect(nativeWrapperProvenanceBytesEffect(platform, env))
}

function linuxActivationProvenanceBytesEffect(
  platform: string,
  archive: string
): Effect.Effect<Buffer | undefined, HostOperationFailure> {
  return Effect.gen(function* () {
    if (!platform.startsWith('linux-')) return undefined
    const launcher = yield* tarTextEffect(['-xOf', archive, 'Adea/Resources/main.js'])
    const usesActivation = yield* hostSync(() => launcherUsesLinuxActivation(launcher))
    return usesActivation ? yield* hostNative(() => linuxInstanceActivationBytes()) : undefined
  })
}

export function linuxActivationProvenanceBytes(
  platform: string,
  archive: string
): Promise<Buffer | undefined> {
  return runHostEffect(linuxActivationProvenanceBytesEffect(platform, archive))
}

function mainEffect(argv: readonly string[]): Effect.Effect<void, HostOperationFailure> {
  return Effect.gen(function* () {
    const [platform, archive, ...extra] = argv
    if (!platform || !archive || extra.length)
      return yield* fail('usage: verify-release-payload.ts PLATFORM ARCHIVE')
    const patchedNativeWrapper = yield* nativeWrapperProvenanceBytesEffect(platform, process.env)
    const patchedLinuxActivationHelper = yield* linuxActivationProvenanceBytesEffect(
      platform,
      archive
    )
    const result = yield* verifyReleasePayloadEffect(platform, archive, {
      patchedNativeWrapper,
      patchedLinuxActivationHelper,
    })
    yield* Effect.sync(() => console.log(JSON.stringify(result)))
  })
}

export function main(argv: readonly string[] = process.argv.slice(2)): Promise<void> {
  return runHostMain(mainEffect(argv))
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main(process.argv.slice(2))
}
