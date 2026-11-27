// Adea's contents gate for the staged app archive (`release:inspect` in the
// shared release-assets workflow): every bundled component, no Agent Sim
// payload, a client built for the release cloud origin, and on Linux and
// Windows no stock CEF helper (#1834).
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
  LINUX_INSTANCE_LOCK_GUARD,
  STOCK_CEF_HELPER_SHA256,
  verifyReleasePayload,
} from '../apps/desktop/scripts/verify-release-payload.mjs'

const RELEASE = '{"mode":"release","cloudOrigin":"https://octy.ink"}'
const PATCHED_HELPER = 'main-frame-only helper'
const STOCK_HELPER = 'stock helper'
const STOCK_LAUNCHER = 'async function main() {\n  let lib;\n}\nmain();\n'
const LOCKED_LAUNCHER = `async function main() {\n  ${LINUX_INSTANCE_LOCK_GUARD}30000)) return;\n  let lib;\n}\nmain();\n`
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')
const LOCAL = '{"mode":"local","cloudOrigin":"http://localhost:3000"}'
const HOSTED_DEV = '{"mode":"hosted-dev","cloudOrigin":"https://octy.ink"}'

type Platform = 'macos-arm64' | 'linux-x64' | 'windows-x64'

// The macOS archive carries the Voice helpers its lock pins: a stand-in executable that answers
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
  },
}
const VOICE_RECORD = JSON.stringify({
  schema: 1,
  version: '1.2.3',
  target: 'macos-arm64',
  helpers: {
    'adea-voice-helper': { sha256: 'a'.repeat(64), executableSha256: sha256(VOICE_HELPER) },
  },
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
) => verifyReleasePayload(platform, path, { voiceAppRoot: VOICE_APP_ROOT, ...options })

function archive(
  directory: string,
  platform: Platform,
  options: {
    target?: string | null
    omit?: string
    omitPaths?: string[]
    extra?: string
    replace?: Record<string, string>
    /** Symlinks to add: path → target. */
    links?: Record<string, string>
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
    ...(mac
      ? {}
      : {
          [`bin/${windows ? 'libcef.dll' : 'libcef.so'}`]: 'cef',
          [`bin/bun Helper${windows ? '.exe' : ''}`]: PATCHED_HELPER,
          [`bin/bun Helper (Renderer)${windows ? '.exe' : ''}`]: PATCHED_HELPER,
          ...(windows ? {} : { [`${resources}/main.js`]: LOCKED_LAUNCHER }),
        }),
    ...(mac
      ? {
          'Contents/Frameworks/Chromium Embedded Framework.framework/Chromium Embedded Framework':
            'cef',
          'Contents/Resources/AppIcon.icns': 'icon',
          'Contents/Resources/app/voice-helpers/adea-voice-helper': VOICE_HELPER,
          'Contents/Resources/app/voice-helpers/voice-helpers.json': VOICE_RECORD,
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
    if (path.endsWith('/adea-voice-helper')) chmodSync(join(stage, path), 0o755)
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
  for (const platform of ['macos-arm64', 'linux-x64', 'windows-x64'] as const) {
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

  test('requires the CEF framework in the macOS bundle', () => {
    const directory = mkdtempSync(join(tmpdir(), 'adea-release-payload-'))
    try {
      // A Linux-layout archive checked as macOS has no Adea.app tree at all.
      const path = archive(directory, 'linux-x64')
      expect(() => verify('macos-arm64', path)).toThrow('Chromium Embedded Framework')
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  test('rejects an archive carrying Agent Sim payload', () => {
    withArchive('linux-x64', { extra: 'Resources/app/client/assets/agent-sim/engine.js' }, (path) =>
      expect(() => verify('linux-x64', path)).toThrow('Sim payload')
    )
  })

  for (const platform of ['linux-x64', 'windows-x64'] as const) {
    const exe = platform === 'windows-x64' ? '.exe' : ''
    const stockCefHelperSha256 = sha256(STOCK_HELPER)

    test(`passes ${platform} CEF helpers that are not the stock build (#1834)`, () => {
      const result = withArchive(platform, {}, (path) =>
        verify(platform, path, { stockCefHelperSha256 })
      )
      expect(result.cefHelpers).toBe(2)
    })

    test(`rejects a ${platform} archive that still ships a stock CEF helper (#1834)`, () => {
      withArchive(
        platform,
        { replace: { [`bin/bun Helper (Renderer)${exe}`]: STOCK_HELPER } },
        (path) =>
          expect(() => verify(platform, path, { stockCefHelperSha256 })).toThrow(
            'stock CEF helper Adea/bin/bun Helper (Renderer)'
          )
      )
    })

    test(`rejects a ${platform} archive without CEF or its helpers`, () => {
      withArchive(platform, { omitPaths: [`bin/libcef.${exe ? 'dll' : 'so'}`] }, (path) =>
        expect(() => verify(platform, path)).toThrow('bundled CEF runtime')
      )
      withArchive(
        platform,
        { omitPaths: [`bin/bun Helper${exe}`, `bin/bun Helper (Renderer)${exe}`] },
        (path) => expect(() => verify(platform, path)).toThrow('CEF helpers')
      )
    })
  }

  test('passes a Linux launcher that takes the single-instance lock', () => {
    const result = withArchive('linux-x64', {}, (path) => verify('linux-x64', path))
    expect(result.singleInstance).toBe(true)
    expect(
      withArchive('windows-x64', {}, (path) => verify('windows-x64', path)).singleInstance
    ).toBe(false)
  })

  test('rejects a Linux archive with the stock launcher or none', () => {
    withArchive('linux-x64', { replace: { 'Resources/main.js': STOCK_LAUNCHER } }, (path) =>
      expect(() => verify('linux-x64', path)).toThrow('stock Linux launcher')
    )
    withArchive('linux-x64', { omit: 'main.js' }, (path) =>
      expect(() => verify('linux-x64', path)).toThrow('missing Adea/Resources/main.js')
    )
  })

  test('checks for the guard the framework build hook installs', () => {
    // The framework inserts exactly this call; if it renames or reshapes it, this gate must follow.
    const buildHook = Bun.resolveSync(
      '@adea-ai/app-framework/desktop-build-hook',
      resolve(import.meta.dir, '../apps/desktop')
    )
    const lock = readFileSync(join(dirname(buildHook), 'linux-instance-lock.js'), 'utf8')
    expect(lock).toContain(LINUX_INSTANCE_LOCK_GUARD)
  })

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
    expect(() => verify('macos-x64', '/nonexistent')).toThrow('Unsupported release platform')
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
            'Contents/Resources/app/voice-helpers/voice-helpers.json': VOICE_RECORD.replace(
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
          'Contents/Resources/app/voice-helpers/voice-helpers.json': VOICE_RECORD.replace(
            '"version":"1.2.3"',
            '"version":"local+1.2.3"'
          ),
        },
      },
      (path) => expect(() => verify('macos-arm64', path)).toThrow('local+1.2.3')
    )
  })
})
