// Adea's contents gate for the staged app archive (`release:inspect` in the
// shared release-assets workflow): every bundled component, no Agent Sim
// payload, and a client built for the release cloud origin.
import { describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { verifyReleasePayload } from '../apps/desktop/scripts/verify-release-payload.mjs'

const RELEASE = '{"mode":"release","cloudOrigin":"https://octy.ink"}'
const LOCAL = '{"mode":"local","cloudOrigin":"http://localhost:3000"}'
const HOSTED_DEV = '{"mode":"hosted-dev","cloudOrigin":"https://octy.ink"}'

type Platform = 'macos-arm64' | 'linux-x64' | 'windows-x64'

function archive(
  directory: string,
  platform: Platform,
  options: { target?: string | null; omit?: string; extra?: string } = {}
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
    [`${resources}/app/managed-pi/managed-pi-0.1.42.archive`]: 'pi',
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
  if (options.extra) files[options.extra] = 'x'
  const stage = join(directory, 'stage', top)
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(stage, path)), { recursive: true })
    writeFileSync(join(stage, path), content)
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
        'app/managed-pi/managed-pi-0.1.42.archive',
      ])
        withArchive(platform, { omit }, (path) =>
          expect(() => verifyReleasePayload(platform, path)).toThrow('missing')
        )
    })
  }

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

  test('rejects an unknown platform', () => {
    expect(() => verifyReleasePayload('macos-x64', '/nonexistent')).toThrow(
      'Unsupported release platform'
    )
  })
})
