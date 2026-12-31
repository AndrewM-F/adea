// Adea's contents gate for the staged app archive (`release:inspect` in the
// shared release-assets workflow): every bundled component, no Agent Sim
// payload, a client built for the release cloud origin, no CEF on macOS or Windows,
// no stock CEF helper on Linux and no stock WKWebView or WebView2 wrapper (#1834).
import { describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import {
  PLATFORM_RENDERER,
  LINUX_INSTANCE_LOCK_GUARD,
  linuxActivationProvenanceBytes,
  nativeWrapperProvenanceBytes,
  STOCK_CEF_HELPER_SHA256,
  STOCK_NATIVE_WRAPPER_CODE_DIGEST,
  STOCK_WINDOWS_NATIVE_WRAPPER_SHA256,
  verifyReleasePayload,
} from '../../apps/desktop/scripts/verify-release-payload.ts'
import { machoCodeDigest } from '../../apps/desktop/scripts/macho-code-digest.ts'
import {
  LINUX_ACTIVATION_GUARD,
  LINUX_ACTIVATION_LOADER,
  linuxInstanceActivationBytes,
  packageLinuxInstanceActivation,
} from '../../apps/desktop/shell/scripts/package-linux-instance-activation'
import {
  DESKTOP_RENDERERS,
  desktopRendererFor,
} from '../../apps/desktop/shell/src/desktop-renderer'

const RELEASE = '{"mode":"release","cloudOrigin":"https://octy.ink"}'
const PATCHED_HELPER = 'main-frame-only helper'
const STOCK_HELPER = 'stock helper'
/** A thin arm64 Mach-O with no load commands, so machoCodeDigest reads it, carrying `body`. */
const machO = (body: string) => {
  const header = Buffer.alloc(32)
  header.writeUInt32LE(0xfeedfacf, 0)
  header.writeUInt32LE(0x0100000c, 4) // CPU_TYPE_ARM64
  header.writeUInt32LE(6, 12) // MH_DYLIB
  return Buffer.concat([header, Buffer.from(body)])
}
const PATCHED_WRAPPER = machO(
  'main-frame-only native wrapper reading ELECTROBUN_WEBKIT_DEVELOPER_EXTRAS'
)
const STOCK_WRAPPER = machO('stock native wrapper')
const PATCHED_WINDOWS_WRAPPER = Buffer.from(
  'MZ main-frame-only WebView2 wrapper reading ELECTROBUN_WEBVIEW2_DEVELOPER_TOOLS'
)
const STOCK_LAUNCHER = 'async function main() {\n  let lib;\n}\nmain();\n'
const LOCKED_LAUNCHER = `async function main() {\n  ${LINUX_INSTANCE_LOCK_GUARD}30000)) return;\n  let lib;\n}\nmain();\n`
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')
const LOCAL = '{"mode":"local","cloudOrigin":"http://localhost:3000"}'
const HOSTED_DEV = '{"mode":"hosted-dev","cloudOrigin":"https://octy.ink"}'

type Platform = 'macos-arm64' | 'linux-x64' | 'linux-arm64' | 'windows-x64'

// The archive carries the Voice helpers its lock pins (none for Linux on arm64): a stand-in executable that answers
// the version handshake with the pinned release, the staged record, and a lock (in its own app
// root) naming its digest.
const VOICE_HELPER = `#!/bin/sh\necho '{"event":"version","wire":1,"contract":"1.0","contractMajor":1,"release":"1.2.3"}'\n`
const VOICE_LOCK = {
  schema: 1,
  version: '1.2.3',
  base: 'https://adea.dev/releases/voice/',
  helpers: {
    'adea-voice-helper': {
      'macos-arm64': {
        file: 'adea-voice-helper-1.2.3-macos-arm64.tar.gz',
        sha256: 'a'.repeat(64),
        executableSha256: sha256(VOICE_HELPER),
      },
    },
    'adea-transcribe-helper': Object.fromEntries(
      ['linux-x64', 'windows-x64'].map((target) => [
        target,
        {
          file: `adea-transcribe-helper-1.2.3-${target}.tar.gz`,
          sha256: 'b'.repeat(64),
          executableSha256: sha256(VOICE_HELPER),
        },
      ])
    ),
  },
}
const voiceRecord = (target: string, helper: string, archiveSha256: string) =>
  JSON.stringify({
    schema: 1,
    version: '1.2.3',
    target,
    helpers: { [helper]: { sha256: archiveSha256, executableSha256: sha256(VOICE_HELPER) } },
  })
/** An app root whose lock pins the helper with this executable digest. */
function lockRoot(executableSha256 = sha256(VOICE_HELPER)) {
  const root = mkdtempSync(join(tmpdir(), 'adea-voice-lock-'))
  const lock = structuredClone(VOICE_LOCK)
  lock.helpers['adea-voice-helper']['macos-arm64'].executableSha256 = executableSha256
  writeFileSync(join(root, 'voice-helpers.lock.json'), JSON.stringify(lock))
  return root
}
const VOICE_APP_ROOT = lockRoot()
const verify = (
  platform: string,
  path: string,
  options: Parameters<typeof verifyReleasePayload>[2] = {}
) =>
  verifyReleasePayload(platform, path, {
    voiceAppRoot: VOICE_APP_ROOT,
    requireLinuxActivation: false,
    patchedNativeWrapper: platform === 'windows-x64' ? PATCHED_WINDOWS_WRAPPER : PATCHED_WRAPPER,
    ...options,
  })

function archive(
  directory: string,
  platform: Platform,
  options: {
    target?: string | null
    omit?: string
    omitPaths?: string[]
    extra?: string
    replace?: Record<string, string | Buffer>
    /** Symlinks to add: path → target. */
    links?: Record<string, string>
  } = {}
) {
  const mac = platform === 'macos-arm64'
  const windows = platform === 'windows-x64'
  const top = mac ? 'Adea.app' : 'Adea'
  const resources = mac ? 'Contents/Resources' : 'Resources'
  const files: Record<string, string | Buffer> = {
    [`${resources}/app/client/index.html`]: '<html></html>',
    [`${resources}/app/herdr-core/herdr-core${windows ? '.exe' : ''}`]: '//',
    [`${resources}/app/herdr-core/herdr-core.json`]: '{}',
    ...(windows
      ? {
          [`${resources}/app/herdr-core/conpty/conpty.dll`]: 'dll',
          [`${resources}/app/herdr-core/conpty/x64/OpenConsole.exe`]: 'console host',
        }
      : {}),
    [`${resources}/app/update-helper.js`]: '//',
    // Linux bundles CEF; macOS and Windows render with the system webview.
    ...(platform.startsWith('linux-')
      ? {
          'bin/libcef.so': 'cef',
          'bin/bun Helper': PATCHED_HELPER,
          'bin/bun Helper (Renderer)': PATCHED_HELPER,
          [`${resources}/main.js`]: LOCKED_LAUNCHER,
        }
      : {}),
    ...(windows
      ? {
          'bin/libNativeWrapper.dll': PATCHED_WINDOWS_WRAPPER,
        }
      : {}),
    ...(mac
      ? {
          'Contents/MacOS/libNativeWrapper.dylib': PATCHED_WRAPPER,
          'Contents/Resources/AppIcon.icns': 'icon',
          'Contents/Resources/app/voice-helpers/adea-voice-helper': VOICE_HELPER,
          'Contents/Resources/app/voice-helpers/voice-helpers.json': voiceRecord(
            platform,
            'adea-voice-helper',
            'a'.repeat(64)
          ),
        }
      : {}),
    ...(platform === 'linux-x64' || windows
      ? {
          [`${resources}/app/voice-helpers/adea-transcribe-helper${windows ? '.exe' : ''}`]:
            VOICE_HELPER,
          [`${resources}/app/voice-helpers/voice-helpers.json`]: voiceRecord(
            platform,
            'adea-transcribe-helper',
            'b'.repeat(64)
          ),
        }
      : {}),
  }
  const target = options.target === undefined ? RELEASE : options.target
  if (target !== null) files[`${resources}/app/client/adea-desktop-target.json`] = target
  if (options.omit) delete files[`${resources}/${options.omit}`]
  for (const path of options.omitPaths ?? []) delete files[path]
  if (options.extra) files[options.extra] = 'x'
  if (options.replace) Object.assign(files, options.replace)
  const stage = join(directory, 'stage', top)
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(stage, path)), { recursive: true })
    writeFileSync(join(stage, path), content)
    if (/\/adea-(?:voice|transcribe)-helper$/.test(path)) chmodSync(join(stage, path), 0o755)
  }
  for (const [path, linkTarget] of Object.entries(options.links ?? {})) {
    mkdirSync(dirname(join(stage, path)), { recursive: true })
    symlinkSync(linkTarget, join(stage, path))
  }
  const output = join(directory, `${platform}.tar.zst`)
  const packed = spawnSync('tar', ['--zstd', '-cf', output, '-C', join(directory, 'stage'), top])
  expect(packed.status).toBe(0)
  return output
}

function withArchive<T>(
  platform: Platform,
  options: Parameters<typeof archive>[2],
  check: (path: string) => T
) {
  const directory = mkdtempSync(join(tmpdir(), 'adea-release-payload-'))
  try {
    return check(archive(directory, platform, options))
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

describe('verifyReleasePayload', () => {
  for (const platform of ['macos-arm64', 'linux-x64', 'linux-arm64', 'windows-x64'] as const) {
    test(`passes a release-built ${platform} archive`, () => {
      const result = withArchive(platform, {}, (path) => verify(platform, path))
      expect(result.cloudOrigin).toBe('https://octy.ink')
    })

    test(`rejects a ${platform} client built as local or hosted-dev, or with no record`, () => {
      for (const target of [LOCAL, HOSTED_DEV])
        withArchive(platform, { target }, (path) =>
          expect(() => verify(platform, path)).toThrow('not as a release build')
        )
      withArchive(platform, { target: null }, (path) =>
        expect(() => verify(platform, path)).toThrow('adea-desktop-target.json')
      )
    })

    test(`rejects a ${platform} archive missing a bundled component`, () => {
      for (const omit of [
        'app/update-helper.js',
        `app/herdr-core/herdr-core${platform === 'windows-x64' ? '.exe' : ''}`,
        'app/herdr-core/herdr-core.json',
        ...(platform === 'windows-x64'
          ? ['app/herdr-core/conpty/conpty.dll', 'app/herdr-core/conpty/x64/OpenConsole.exe']
          : []),
      ])
        withArchive(platform, { omit }, (path) =>
          expect(() => verify(platform, path)).toThrow('missing')
        )
    })
  }

  for (const platform of ['linux-x64', 'windows-x64'] as const) {
    const helper = `Resources/app/voice-helpers/adea-transcribe-helper${platform === 'windows-x64' ? '.exe' : ''}`

    test(`checks the Voice helpers a ${platform} archive packages against the lock`, () => {
      expect(withArchive(platform, {}, (path) => verify(platform, path)).voiceHelpers).toBe(2)
      withArchive(platform, { replace: { [helper]: 'another helper' } }, (path) =>
        expect(() => verify(platform, path)).toThrow('adea-transcribe-helper')
      )
      withArchive(
        platform,
        { omitPaths: [helper, 'Resources/app/voice-helpers/voice-helpers.json'] },
        (path) => expect(() => verify(platform, path)).toThrow('missing the Voice helpers')
      )
    })
  }

  test('refuses Voice helpers for a platform the lock pins none for', () => {
    expect(withArchive('linux-arm64', {}, (path) => verify('linux-arm64', path)).voiceHelpers).toBe(
      0
    )
    withArchive(
      'linux-arm64',
      { extra: 'Resources/app/voice-helpers/adea-transcribe-helper' },
      (path) => expect(() => verify('linux-arm64', path)).toThrow('does not pin for linux-arm64')
    )
  })

  test('expects the renderer the shell builds each platform with', () => {
    expect<Readonly<Record<string, ReturnType<typeof desktopRendererFor>>>>(
      PLATFORM_RENDERER
    ).toEqual({
      'macos-arm64': DESKTOP_RENDERERS.mac,
      'macos-x64': DESKTOP_RENDERERS.mac,
      'windows-x64': DESKTOP_RENDERERS.win,
      'linux-x64': DESKTOP_RENDERERS.linux,
      'linux-arm64': DESKTOP_RENDERERS.linux,
    })
  })

  test('refuses CEF in a macOS archive, which renders with the system webview', () => {
    withArchive(
      'macos-arm64',
      {
        extra:
          'Contents/Frameworks/Chromium Embedded Framework.framework/Chromium Embedded Framework',
      },
      (path) => expect(() => verify('macos-arm64', path)).toThrow('bundles CEF')
    )
  })

  test('refuses CEF in a Windows archive, which renders with WebView2', () => {
    withArchive('windows-x64', { extra: 'bin/libcef.dll' }, (path) =>
      expect(() => verify('windows-x64', path)).toThrow('bundles CEF')
    )
  })

  test("reads the framework's patched wrapper on macOS and Windows, and refuses a machine without it", async () => {
    expect(await nativeWrapperProvenanceBytes('linux-x64')).toBeUndefined()
    const cache = mkdtempSync(join(tmpdir(), 'adea-native-wrapper-provenance-'))
    try {
      await expect(
        nativeWrapperProvenanceBytes('macos-arm64', { ADEA_CEF_HELPER_CACHE: cache })
      ).rejects.toThrow('Native wrapper provenance is missing')
      await expect(
        nativeWrapperProvenanceBytes('windows-x64', { ADEA_CEF_HELPER_CACHE: cache })
      ).rejects.toThrow('Windows native wrapper provenance is missing')
    } finally {
      rmSync(cache, { recursive: true, force: true })
    }
  })

  test('refuses a macOS archive whose WKWebView wrapper is the stock 2.0.5 build (#1834)', () => {
    const stockNativeWrapperDigest = machoCodeDigest(STOCK_WRAPPER)
    const result = withArchive('macos-arm64', {}, (path) =>
      verify('macos-arm64', path, { stockNativeWrapperDigest })
    )
    expect(result.nativeWrapper).toBeTrue()
    expect(result.renderer).toBe('native')
    withArchive(
      'macos-arm64',
      { replace: { 'Contents/MacOS/libNativeWrapper.dylib': STOCK_WRAPPER } },
      (path) =>
        expect(() => verify('macos-arm64', path, { stockNativeWrapperDigest })).toThrow(
          'stock Electrobun 2.0.5 WKWebView wrapper'
        )
    )
    // A patched wrapper still has to gate WebKit's inspector on the developer-app variable.
    withArchive(
      'macos-arm64',
      {
        replace: {
          'Contents/MacOS/libNativeWrapper.dylib': machO('main-frame-only native wrapper'),
        },
      },
      (path) =>
        expect(() => verify('macos-arm64', path, { stockNativeWrapperDigest })).toThrow(
          'offers the Web Inspector in release builds'
        )
    )
    // Provenance: only the framework's patched build from this machine passes. A re-signed copy of
    // it does (the code digest ignores the signature); any other gated build does not.
    withArchive(
      'macos-arm64',
      {
        replace: {
          'Contents/MacOS/libNativeWrapper.dylib': machO(
            'another wrapper reading ELECTROBUN_WEBKIT_DEVELOPER_EXTRAS'
          ),
        },
      },
      (path) =>
        expect(() => verify('macos-arm64', path, { stockNativeWrapperDigest })).toThrow(
          "not the framework's patched build"
        )
    )
    withArchive('macos-arm64', {}, (path) =>
      expect(() =>
        verify('macos-arm64', path, { stockNativeWrapperDigest, patchedNativeWrapper: undefined })
      ).toThrow("needs the framework's patched WKWebView wrapper")
    )
    // A wrapper the code digest cannot read fails closed instead of falling back to its sha256.
    withArchive(
      'macos-arm64',
      { replace: { 'Contents/MacOS/libNativeWrapper.dylib': 'not a Mach-O' } },
      (path) =>
        expect(() => verify('macos-arm64', path, { stockNativeWrapperDigest })).toThrow(
          'not a thin arm64 Mach-O'
        )
    )
    withArchive('macos-arm64', { omitPaths: ['Contents/MacOS/libNativeWrapper.dylib'] }, (path) =>
      expect(() => verify('macos-arm64', path)).toThrow('libNativeWrapper.dylib')
    )
    expect(STOCK_NATIVE_WRAPPER_CODE_DIGEST).toMatch(/^[0-9a-f]{64}$/)
  })

  test('refuses Intel payloads with Arm wrappers or Arm provenance', () => {
    const wrapper = 'Contents/MacOS/libNativeWrapper.dylib'
    withArchive('macos-arm64', {}, (path) =>
      expect(() => verify('macos-x64', path)).toThrow('not a thin x64 Mach-O')
    )
    const intel = Buffer.from(PATCHED_WRAPPER)
    intel.writeUInt32LE(0x01000007, 4)
    withArchive('macos-arm64', { replace: { [wrapper]: intel } }, (path) => {
      expect(() => verify('macos-arm64', path)).toThrow('not a thin arm64 Mach-O')
      expect(() => verify('macos-x64', path)).toThrow("not the framework's patched build")
      expect(() => verify('macos-x64', path, { patchedNativeWrapper: intel })).toThrow(
        /macos-x64|voice-helpers lock/
      )
    })
  })

  test('refuses a Windows archive whose WebView2 wrapper is not the patched build', () => {
    const stockWindowsNativeWrapperSha256 = [sha256('stock wrapper')]
    const wrapper = 'bin/libNativeWrapper.dll'
    const result = withArchive('windows-x64', {}, (path) =>
      verify('windows-x64', path, { stockWindowsNativeWrapperSha256 })
    )
    expect(result.nativeWrapper).toBeTrue()
    expect(result.renderer).toBe('native')
    expect(result.cefHelpers).toBe(0)
    withArchive('windows-x64', { replace: { [wrapper]: 'stock wrapper' } }, (path) =>
      expect(() => verify('windows-x64', path, { stockWindowsNativeWrapperSha256 })).toThrow(
        'stock Electrobun 2.0.5 WebView2 wrapper'
      )
    )
    withArchive('windows-x64', { replace: { [wrapper]: 'MZ main-frame-only wrapper' } }, (path) =>
      expect(() => verify('windows-x64', path)).toThrow('offers DevTools in release builds')
    )
    withArchive(
      'windows-x64',
      { replace: { [wrapper]: 'MZ another wrapper reading ELECTROBUN_WEBVIEW2_DEVELOPER_TOOLS' } },
      (path) =>
        expect(() => verify('windows-x64', path)).toThrow("not the framework's patched build")
    )
    withArchive('windows-x64', {}, (path) =>
      expect(() => verify('windows-x64', path, { patchedNativeWrapper: undefined })).toThrow(
        "needs the framework's patched WebView2 wrapper"
      )
    )
    withArchive('windows-x64', { omitPaths: [wrapper] }, (path) =>
      expect(() => verify('windows-x64', path)).toThrow('libNativeWrapper.dll')
    )
  })

  test('pins the same stock WebView2 wrapper digests as the framework build hook', () => {
    const buildHook = Bun.resolveSync(
      '@adea-ai/app-framework/desktop-build-hook',
      resolve(import.meta.dir, '../../apps/desktop')
    )
    const patch = readFileSync(join(dirname(buildHook), 'windows-runtime-patch.js'), 'utf8')
    for (const name of ['WRAPPER_2_0_5_SHA256', 'SECURE_WRAPPER_2_0_5_SHA256']) {
      const pin = patch.match(new RegExp(`(?:^|[^_])${name} = "([0-9a-f]{64})"`))?.[1]
      if (!pin) throw new Error(`Missing wrapper digest: ${name}`)
      expect(STOCK_WINDOWS_NATIVE_WRAPPER_SHA256).toContain(pin)
    }
  })

  test('a Linux-layout archive checked as macOS has no Adea.app tree at all', () => {
    withArchive('linux-x64', {}, (path) =>
      expect(() => verify('macos-arm64', path)).toThrow('missing')
    )
  })

  test('rejects an archive carrying Agent Sim payload', () => {
    withArchive('linux-x64', { extra: 'Resources/app/client/assets/agent-sim/engine.js' }, (path) =>
      expect(() => verify('linux-x64', path)).toThrow('Sim payload')
    )
  })

  for (const platform of ['linux-x64', 'linux-arm64'] as const) {
    const stockCefHelperSha256 = sha256(STOCK_HELPER)

    test(`passes ${platform} CEF helpers that are not the stock build (#1834)`, () => {
      const result = withArchive(platform, {}, (path) =>
        verify(platform, path, { stockCefHelperSha256 })
      )
      expect(result.cefHelpers).toBe(2)
    })

    test(`rejects a ${platform} archive that still ships a stock CEF helper (#1834)`, () => {
      withArchive(platform, { replace: { 'bin/bun Helper (Renderer)': STOCK_HELPER } }, (path) =>
        expect(() => verify(platform, path, { stockCefHelperSha256 })).toThrow(
          'stock CEF helper Adea/bin/bun Helper (Renderer)'
        )
      )
    })

    test(`rejects a ${platform} archive without CEF or its helpers`, () => {
      withArchive(platform, { omitPaths: ['bin/libcef.so'] }, (path) =>
        expect(() => verify(platform, path)).toThrow('bundled CEF runtime')
      )
      withArchive(
        platform,
        { omitPaths: ['bin/bun Helper', 'bin/bun Helper (Renderer)'] },
        (path) => expect(() => verify(platform, path)).toThrow('CEF helpers')
      )
    })
  }

  for (const platform of ['linux-x64', 'linux-arm64'] as const) {
    test(`passes the ${platform} launcher with the single-instance lock`, () => {
      const result = withArchive(platform, {}, (path) => verify(platform, path))
      expect(result.singleInstance).toBe(true)
    })

    test(`rejects a ${platform} archive with the stock launcher or none`, () => {
      withArchive(platform, { replace: { 'Resources/main.js': STOCK_LAUNCHER } }, (path) =>
        expect(() => verify(platform, path)).toThrow('stock Linux launcher')
      )
      withArchive(platform, { omit: 'main.js' }, (path) =>
        expect(() => verify(platform, path)).toThrow('missing Adea/Resources/main.js')
      )
    })
  }

  test('rejects a legacy launcher when the pinned Framework requires activation', () => {
    withArchive('linux-x64', {}, (path) =>
      expect(() => verify('linux-x64', path, { requireLinuxActivation: true })).toThrow(
        'The pinned Framework requires the Linux launcher instance activation guard'
      )
    )
  })

  test('the new Linux launcher requires the source-built helper as a regular file', async () => {
    const helper = 'Resources/linux-instance-activation.js'
    const launcher = `${LINUX_ACTIVATION_LOADER}
${LINUX_ACTIVATION_GUARD}30000))) return;`
    const bytes = await linuxInstanceActivationBytes()
    const replacement = { 'Resources/main.js': launcher }
    const check = (path: string) =>
      verifyReleasePayload('linux-x64', path, {
        voiceAppRoot: VOICE_APP_ROOT,
        patchedLinuxActivationHelper: bytes,
        requireLinuxActivation: true,
      })
    withArchive('linux-x64', { replace: { ...replacement, [helper]: bytes } }, (path) =>
      expect(check(path).singleInstance).toBe(true)
    )
    withArchive('linux-x64', { replace: replacement }, (path) =>
      expect(() => check(path)).toThrow('exactly one regular Linux instance activation helper')
    )
    withArchive('linux-x64', { replace: { ...replacement, [helper]: 'unrelated' } }, (path) =>
      expect(() => check(path)).toThrow('differs from its source build')
    )
    withArchive('linux-x64', { replace: replacement, links: { [helper]: 'main.js' } }, (path) =>
      expect(() => check(path)).toThrow('exactly one regular Linux instance activation helper')
    )
  })

  test('takes the activation helper to compare with from this build, and only for a launcher that uses it', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'adea-release-provenance-'))
    const launcher = `${LINUX_ACTIVATION_LOADER}
${LINUX_ACTIVATION_GUARD}30000))) return;`
    try {
      const legacy = archive(join(directory, 'legacy'), 'linux-x64')
      const guarded = archive(join(directory, 'guarded'), 'linux-x64', {
        replace: { 'Resources/main.js': launcher },
      })
      expect(await linuxActivationProvenanceBytes('linux-x64', legacy)).toBeUndefined()
      expect(await linuxActivationProvenanceBytes('linux-x64', guarded)).toEqual(
        Buffer.from(await linuxInstanceActivationBytes())
      )
      // Other platforms have no such launcher, so their archive is not read for one.
      expect(await linuxActivationProvenanceBytes('windows-x64', guarded)).toBeUndefined()
      writeFileSync(join(directory, 'cut-off.tar.zst'), readFileSync(guarded).subarray(0, 64))
      await expect(
        linuxActivationProvenanceBytes('linux-x64', join(directory, 'cut-off.tar.zst'))
      ).rejects.toThrow('Could not read the app archive')
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  test('the Linux postBuild stage leaves legacy launchers alone and stages the fixed helper once', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'adea-release-activation-'))
    try {
      const legacy = join(directory, 'legacy/Resources')
      const patched = join(directory, 'patched/Resources')
      const helper = 'linux-instance-activation.js'
      mkdirSync(legacy, { recursive: true })
      mkdirSync(patched, { recursive: true })
      writeFileSync(join(legacy, 'main.js'), LOCKED_LAUNCHER)
      writeFileSync(
        join(patched, 'main.js'),
        `${LINUX_ACTIVATION_LOADER}
${LINUX_ACTIVATION_GUARD}`
      )
      await packageLinuxInstanceActivation(directory)
      await packageLinuxInstanceActivation(directory)
      expect(readFileSync(join(patched, helper))).toEqual(
        Buffer.from(await linuxInstanceActivationBytes())
      )
      expect(() => readFileSync(join(legacy, helper))).toThrow('ENOENT')
      writeFileSync(join(patched, helper), 'unrelated')
      await expect(packageLinuxInstanceActivation(directory)).rejects.toThrow(
        'differs from its source build'
      )
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  test('does not require a Linux launcher on Windows', () => {
    expect(
      withArchive('windows-x64', {}, (path) => verify('windows-x64', path)).singleInstance
    ).toBe(false)
  })

  test('checks for the guard the framework build hook installs', () => {
    // The framework inserts exactly this call; if it renames or reshapes it, this gate must follow.
    const buildHook = Bun.resolveSync(
      '@adea-ai/app-framework/desktop-build-hook',
      resolve(import.meta.dir, '../../apps/desktop')
    )
    const lock = readFileSync(join(dirname(buildHook), 'linux-instance-lock.js'), 'utf8')
    expect(lock.includes(LINUX_INSTANCE_LOCK_GUARD) || lock.includes(LINUX_ACTIVATION_GUARD)).toBe(
      true
    )
  })

  test('pins the same stock CEF helper digests as the framework build hook', () => {
    // The framework replaces exactly these stock bytes before signing; if it
    // repins them, this gate must follow.
    // The framework's policy module, beside its build hook, names the pins. The release tools
    // installed for the app run the swap, with their own copy.
    const desktop = resolve(import.meta.dir, '../../apps/desktop')
    const buildHook = Bun.resolveSync('@adea-ai/app-framework/desktop-build-hook', desktop)
    for (const source of [
      join(dirname(buildHook), 'cef-helper-policy.js'),
      Bun.resolveSync('@adea-ai/app-framework-release-tools', desktop),
    ]) {
      const pins = Object.fromEntries(
        [
          ...readFileSync(source, 'utf8').matchAll(
            /"(linux-x64|linux-arm64|win-x64|macos-arm64)": \{[^}]*stockHelperSha256: "([0-9a-f]{64})"/g
          ),
        ].map((match) => [match[1], match[2]])
      )
      expect(STOCK_CEF_HELPER_SHA256).toEqual({
        'linux-x64': pins['linux-x64'],
        'linux-arm64': pins['linux-arm64'],
      })
    }
  })

  test('rejects an unknown platform', () => {
    expect(() => verify('macos-armv7', '/nonexistent')).toThrow('Unsupported release platform')
  })
})

describe('the pinned Voice helpers in the macOS archive', () => {
  test('an archive without the Voice helpers is refused', () => {
    withArchive(
      'macos-arm64',
      {
        omitPaths: [
          'Contents/Resources/app/voice-helpers/adea-voice-helper',
          'Contents/Resources/app/voice-helpers/voice-helpers.json',
        ],
      },
      (path) => expect(() => verify('macos-arm64', path)).toThrow('Voice helpers')
    )
  })

  test('a helper that is not the pinned one is refused', () => {
    withArchive(
      'macos-arm64',
      {
        replace: {
          'Contents/Resources/app/voice-helpers/adea-voice-helper': `${VOICE_HELPER}# changed\n`,
        },
      },
      (path) => expect(() => verify('macos-arm64', path)).toThrow('not the pinned')
    )
  })

  test('an archive that packages a symlink among the helpers is refused', () => {
    withArchive(
      'macos-arm64',
      {
        links: {
          'Contents/Resources/app/voice-helpers/Frameworks/Engine.framework/Versions/Current': 'A',
        },
      },
      (path) => expect(() => verify('macos-arm64', path)).toThrow('symlinks')
    )
  })

  test.skipIf(process.platform !== 'darwin' || process.arch !== 'arm64')(
    'a helper that does not report the pinned release is refused',
    () => {
      withArchive(
        'macos-arm64',
        {
          replace: {
            'Contents/Resources/app/voice-helpers/voice-helpers.json': voiceRecord(
              'macos-arm64',
              'adea-voice-helper',
              'a'.repeat(64)
            ).replace(
              /"executableSha256":"[0-9a-f]+"/,
              `"executableSha256":"${sha256(VOICE_HELPER.replace('1.2.3', '1.2.2'))}"`
            ),
            'Contents/Resources/app/voice-helpers/adea-voice-helper': VOICE_HELPER.replace(
              '1.2.3',
              '1.2.2'
            ),
          },
        },
        (path) =>
          expect(() =>
            verifyReleasePayload('macos-arm64', path, {
              patchedNativeWrapper: PATCHED_WRAPPER,
              voiceAppRoot: lockRoot(sha256(VOICE_HELPER.replace('1.2.3', '1.2.2'))),
            })
          ).toThrow('reports release 1.2.2')
      )
    }
  )

  test('a development staging (local helpers) never passes the release gate', () => {
    withArchive(
      'macos-arm64',
      {
        replace: {
          'Contents/Resources/app/voice-helpers/voice-helpers.json': voiceRecord(
            'macos-arm64',
            'adea-voice-helper',
            'a'.repeat(64)
          ).replace('"version":"1.2.3"', '"version":"local+1.2.3"'),
        },
      },
      (path) => expect(() => verify('macos-arm64', path)).toThrow('local+1.2.3')
    )
  })
})
