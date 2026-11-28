import { describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  developerHandoffRequestPath,
  developerLaunchHandoff,
  developerLauncherIdentifier,
  plistBundleIdentifier,
  requestDeveloperStart,
} from '../shell/src/developer-handoff'

const BUNDLE = '/Users/me/Adea/apps/desktop/shell/build.noindex/dev-macos-arm64/Adea (Dev).app'
const plist = (identifier: string) =>
  `<?xml version="1.0"?>\n<plist version="1.0">\n<dict>\n  <key>CFBundleName</key>\n  <string>Adea (Dev)</string>\n  <key>CFBundleIdentifier</key>\n  <string>${identifier}</string>\n</dict>\n</plist>\n`

const launch = (overrides: Partial<Parameters<typeof developerLaunchHandoff>[0]> = {}) =>
  developerLaunchHandoff({
    platform: 'darwin',
    execPath: `${BUNDLE}/Contents/MacOS/bun`,
    env: {},
    readFile: (path) => {
      expect(path).toBe(`${BUNDLE}/Contents/Info.plist`)
      return plist('dev.adea.desktop.live')
    },
    ...overrides,
  })

describe('developer bundle started without its runner', () => {
  test('a Dock or Finder launch of the developer bundle goes to the launcher', () => {
    expect(launch()).toBe('dev.adea.desktop.live.launcher')
    expect(developerLauncherIdentifier('dev.adea.desktop.live')).toBe(
      'dev.adea.desktop.live.launcher'
    )
  })

  test('a launch by desktop:live, which passes the dev server, runs as usual', () => {
    expect(launch({ env: { ADEA_CLIENT_DEV_URL: 'http://127.0.0.1:5179' } })).toBeUndefined()
    expect(launch({ env: { ADEA_DEVELOPER_APP: '1' } })).toBeUndefined()
  })

  test('the released app, a checkout run and other platforms are left alone', () => {
    expect(launch({ readFile: () => plist('dev.adea.desktop') })).toBeUndefined()
    expect(launch({ execPath: '/Users/me/.bun/bin/bun' })).toBeUndefined()
    expect(launch({ platform: 'linux' })).toBeUndefined()
    expect(
      launch({
        readFile: () => {
          throw new Error('ENOENT')
        },
      })
    ).toBeUndefined()
  })

  test('reads the identifier from an Info.plist', () => {
    expect(plistBundleIdentifier(plist('dev.adea.desktop.live'))).toBe('dev.adea.desktop.live')
    expect(plistBundleIdentifier('<dict></dict>')).toBeUndefined()
  })

  test('a handoff leaves the launcher a start request in its state folder', () => {
    expect(developerHandoffRequestPath('/Users/me')).toBe(
      '/Users/me/Library/Application Support/Adea Live/launcher/start-requested'
    )
    const root = mkdtempSync(join(tmpdir(), 'adea-dev-handoff-'))
    try {
      const path = join(root, 'Adea Live', 'launcher', 'start-requested')
      expect(requestDeveloperStart(path)).toBe(true)
      expect(Number(readFileSync(path, 'utf8'))).toBeGreaterThan(0)
      expect(requestDeveloperStart(join('/dev/null', 'start-requested'))).toBe(false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
