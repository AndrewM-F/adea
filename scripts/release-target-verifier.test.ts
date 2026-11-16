// Adea's contents gate for the staged app archive (`release:inspect` in the
// shared release-assets workflow): every bundled component, no Agent Sim
// payload, a client built for the release cloud origin, and on Linux and
// Windows no stock CEF helper (#1834).
import { describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import {
  STOCK_CEF_HELPER_SHA256,
  verifyReleasePayload as verifyActualReleasePayload,
} from '../apps/desktop/scripts/verify-release-payload.mjs'
import { stageManagedPiBundle } from '../apps/desktop/scripts/stage-managed-pi.mjs'

const RELEASE = '{"mode":"release","cloudOrigin":"https://octy.ink"}'
const PATCHED_HELPER = 'main-frame-only helper'
const STOCK_HELPER = 'stock helper'
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')
const LOCAL = '{"mode":"local","cloudOrigin":"http://localhost:3000"}'
const HOSTED_DEV = '{"mode":"hosted-dev","cloudOrigin":"https://octy.ink"}'

type Platform = 'macos-arm64' | 'linux-x64' | 'windows-x64'

const managedPin = {
  version: '1.5.2',
  targets: Object.fromEntries(
    ['darwin-arm64', 'linux-x64', 'windows-x64'].map((target) => [target, { sha256: sha256('pi') }])
  ),
}
const managedFile = (platform: Platform) =>
  `managed-pi-${managedPin.version}-${platform === 'macos-arm64' ? 'darwin-arm64' : platform}.${platform === 'windows-x64' ? 'zip' : 'tar.gz'}`
function verifyReleasePayload(
  platform: Platform,
  path: string,
  options: Record<string, unknown> = {}
) {
  return verifyActualReleasePayload(platform, path, { ...options, managedPiPin: managedPin })
}

function archive(
  directory: string,
  platform: Platform,
  options: {
    target?: string | null
    omit?: string
    omitPaths?: string[]
    extra?: string
    replace?: Record<string, string>
    duplicateManaged?: boolean
  } = {}
) {
  const mac = platform === 'macos-arm64'
  const windows = platform === 'windows-x64'
  const top = mac ? 'Adea.app' : 'Adea'
  const resources = mac ? 'Contents/Resources' : 'Resources'
  const files: Record<string, string> = {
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
    ...(windows ? {} : { [`${resources}/app/managed-pi/${managedFile(platform)}`]: 'pi' }),
    ...(mac
      ? {}
      : {
          [`bin/${windows ? 'libcef.dll' : 'libcef.so'}`]: 'cef',
          [`bin/bun Helper${windows ? '.exe' : ''}`]: PATCHED_HELPER,
          [`bin/bun Helper (Renderer)${windows ? '.exe' : ''}`]: PATCHED_HELPER,
        }),
    ...(mac
      ? {
          'Contents/Frameworks/Chromium Embedded Framework.framework/Chromium Embedded Framework':
            'cef',
          'Contents/Resources/AppIcon.icns': 'icon',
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
  }
  const output = join(directory, `${platform}.tar.zst`)
  const packed = spawnSync('tar', [
    '--zstd',
    '-cf',
    output,
    '-C',
    join(directory, 'stage'),
    top,
    ...(options.duplicateManaged
      ? [`${top}/${resources}/app/managed-pi/${managedFile(platform)}`]
      : []),
  ])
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
  test('stages no managed agent for an unsupported Windows target and accepts its release payload', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'adea-windows-managed-stage-'))
    try {
      const shellRoot = join(directory, 'shell')
      const pinPath = join(shellRoot, 'src/dev-runtime/harness/managed-pi-pin.json')
      mkdirSync(dirname(pinPath), { recursive: true })
      writeFileSync(
        pinPath,
        JSON.stringify({
          ...managedPin,
          targets: { 'windows-x64': { sha256: sha256('pi'), url: 'https://example.test/pi.zip' } },
        })
      )
      const stagedDir = join(shellRoot, 'build/managed-pi')
      mkdirSync(stagedDir, { recursive: true })
      writeFileSync(join(stagedDir, 'stale.zip'), 'stale')
      let fetched = false
      const staged = await stageManagedPiBundle({
        shellRoot,
        target: 'win32-x64',
        fetchImpl: async () => {
          fetched = true
          return new Response('pi')
        },
      })
      expect(staged).toBeNull()
      expect(fetched).toBe(false)
      expect(readdirSync(stagedDir)).toEqual([])
      const payload = archive(directory, 'windows-x64')
      expect(verifyReleasePayload('windows-x64', payload).cloudOrigin).toBe('https://octy.ink')
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  test('rejects a Windows payload that contains a managed agent archive', () => {
    withArchive(
      'windows-x64',
      { extra: `Resources/app/managed-pi/${managedFile('windows-x64')}` },
      (path) => expect(() => verifyReleasePayload('windows-x64', path)).toThrow('unsupported')
    )
  })

  for (const platform of ['macos-arm64', 'linux-x64', 'windows-x64'] as const) {
    test(`passes a release-built ${platform} archive`, () => {
      const result = withArchive(platform, {}, (path) => verifyReleasePayload(platform, path))
      expect(result.cloudOrigin).toBe('https://octy.ink')
    })

    test(`rejects a ${platform} client built as local or hosted-dev, or with no record`, () => {
      for (const target of [LOCAL, HOSTED_DEV])
        withArchive(platform, { target }, (path) =>
          expect(() => verifyReleasePayload(platform, path)).toThrow('not as a release build')
        )
      withArchive(platform, { target: null }, (path) =>
        expect(() => verifyReleasePayload(platform, path)).toThrow('adea-desktop-target.json')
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
        ...(platform === 'windows-x64' ? [] : [`app/managed-pi/${managedFile(platform)}`]),
      ])
        withArchive(platform, { omit }, (path) =>
          expect(() => verifyReleasePayload(platform, path)).toThrow('missing')
        )
    })
  }

  test('rejects a different platform archive and altered pinned bytes', () => {
    const own = `Contents/Resources/app/managed-pi/${managedFile('macos-arm64')}`
    withArchive(
      'macos-arm64',
      {
        omit: `app/managed-pi/${managedFile('macos-arm64')}`,
        extra: `Contents/Resources/app/managed-pi/${managedFile('linux-x64')}`,
      },
      (path) => expect(() => verifyReleasePayload('macos-arm64', path)).toThrow('missing')
    )
    withArchive('macos-arm64', { replace: { [own]: 'tampered' } }, (path) =>
      expect(() => verifyReleasePayload('macos-arm64', path)).toThrow('digest')
    )
  })

  test('rejects duplicate managed archive entries', () => {
    withArchive('macos-arm64', { duplicateManaged: true }, (path) =>
      expect(() => verifyReleasePayload('macos-arm64', path)).toThrow('duplicate')
    )
  })

  test('requires the CEF framework in the macOS bundle', () => {
    const directory = mkdtempSync(join(tmpdir(), 'adea-release-payload-'))
    try {
      // A Linux-layout archive checked as macOS has no Adea.app tree at all.
      const path = archive(directory, 'linux-x64')
      expect(() => verifyReleasePayload('macos-arm64', path)).toThrow('Chromium Embedded Framework')
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  test('rejects an archive carrying Agent Sim payload', () => {
    withArchive('linux-x64', { extra: 'Resources/app/client/assets/agent-sim/engine.js' }, (path) =>
      expect(() => verifyReleasePayload('linux-x64', path)).toThrow('Sim payload')
    )
  })

  for (const platform of ['linux-x64', 'windows-x64'] as const) {
    const exe = platform === 'windows-x64' ? '.exe' : ''
    const stockCefHelperSha256 = sha256(STOCK_HELPER)

    test(`passes ${platform} CEF helpers that are not the stock build (#1834)`, () => {
      const result = withArchive(platform, {}, (path) =>
        verifyReleasePayload(platform, path, { stockCefHelperSha256 })
      )
      expect(result.cefHelpers).toBe(2)
    })

    test(`rejects a ${platform} archive that still ships a stock CEF helper (#1834)`, () => {
      withArchive(
        platform,
        { replace: { [`bin/bun Helper (Renderer)${exe}`]: STOCK_HELPER } },
        (path) =>
          expect(() => verifyReleasePayload(platform, path, { stockCefHelperSha256 })).toThrow(
            'stock CEF helper Adea/bin/bun Helper (Renderer)'
          )
      )
    })

    test(`rejects a ${platform} archive without CEF or its helpers`, () => {
      withArchive(platform, { omitPaths: [`bin/libcef.${exe ? 'dll' : 'so'}`] }, (path) =>
        expect(() => verifyReleasePayload(platform, path)).toThrow('bundled CEF runtime')
      )
      withArchive(
        platform,
        { omitPaths: [`bin/bun Helper${exe}`, `bin/bun Helper (Renderer)${exe}`] },
        (path) => expect(() => verifyReleasePayload(platform, path)).toThrow('CEF helpers')
      )
    })
  }

  test('pins the same stock CEF helper digests as the framework build hook', () => {
    // The framework replaces exactly these stock bytes before signing; if it
    // repins them, this gate must follow.
    // The build hook's module sits beside the helper module that holds the pins.
    const buildHook = Bun.resolveSync(
      '@adea-ai/app-framework/desktop-build-hook',
      resolve(import.meta.dir, '../apps/desktop')
    )
    const hook = readFileSync(join(dirname(buildHook), 'cef-helper.js'), 'utf8')
    const pins = Object.fromEntries(
      [
        ...hook.matchAll(
          /"(linux-x64|win-x64|macos-arm64)": \{[^}]*stockHelperSha256: "([0-9a-f]{64})"/g
        ),
      ].map((match) => [match[1], match[2]])
    )
    expect(STOCK_CEF_HELPER_SHA256).toEqual({
      'linux-x64': pins['linux-x64'],
      'windows-x64': pins['win-x64'],
    })
  })

  test('rejects an unknown platform', () => {
    expect(() => verifyReleasePayload('macos-x64', '/nonexistent')).toThrow(
      'Unsupported release platform'
    )
  })
})
