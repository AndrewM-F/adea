// Open at login: a per-user LaunchAgent that opens the packaged app. The shell writes or removes
// the file and never runs launchctl, so a toggle cannot start a second copy.
import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  appBundleFromExecutable,
  createLoginItem,
  LOGIN_ITEM_LABEL,
  loginItemPlist,
} from '../shell/src/login-item'

const created: string[] = []
afterEach(() => {
  for (const dir of created.splice(0)) rmSync(dir, { force: true, recursive: true })
})
function home(): string {
  const dir = mkdtempSync(join(tmpdir(), 'adea-login-item-'))
  created.push(dir)
  return dir
}
const BUNDLE = '/Applications/Adea.app'

describe('login item', () => {
  test('finds the app bundle from the packaged executable, and none for a development shell', () => {
    expect(appBundleFromExecutable('/Applications/Adea.app/Contents/MacOS/bun')).toBe(BUNDLE)
    expect(appBundleFromExecutable('/Users/a/.bun/bin/bun')).toBeUndefined()
  })

  test('is unsupported off macOS and outside a packaged app, and refuses a change', () => {
    for (const options of [
      { platform: 'linux', appBundle: BUNDLE },
      { platform: 'darwin', appBundle: undefined },
    ]) {
      const dir = home()
      const item = createLoginItem({ home: dir, ...options })
      expect(item.status()).toEqual({ supported: false, enabled: false })
      expect(() => item.set(true)).toThrow('login_item_unavailable')
      expect(existsSync(join(dir, 'Library'))).toBe(false)
    }
  })

  test('turning it on writes the agent that opens the app; turning it off removes it', () => {
    const dir = home()
    const item = createLoginItem({ home: dir, platform: 'darwin', appBundle: BUNDLE })
    expect(item.status()).toEqual({ supported: true, enabled: false })
    expect(item.set(true)).toEqual({ supported: true, enabled: true })
    const file = join(dir, 'Library', 'LaunchAgents', `${LOGIN_ITEM_LABEL}.plist`)
    const plist = readFileSync(file, 'utf8')
    expect(plist).toBe(loginItemPlist(BUNDLE))
    expect(plist).toContain('<string>/usr/bin/open</string>')
    expect(plist).toContain(`<string>${BUNDLE}</string>`)
    expect(plist).toContain('<key>RunAtLoad</key>')
    expect(plist).not.toContain('KeepAlive')
    expect(item.set(true)).toEqual({ supported: true, enabled: true })
    expect(item.set(false)).toEqual({ supported: true, enabled: false })
    expect(existsSync(file)).toBe(false)
    expect(item.set(false)).toEqual({ supported: true, enabled: false })
  })

  test('an agent that names another app, or is unreadable, reads as off', () => {
    const dir = home()
    const folder = join(dir, 'Library', 'LaunchAgents')
    mkdirSync(folder, { recursive: true })
    writeFileSync(join(folder, `${LOGIN_ITEM_LABEL}.plist`), loginItemPlist('/Old/Adea.app'))
    const item = createLoginItem({ home: dir, platform: 'darwin', appBundle: BUNDLE })
    expect(item.status().enabled).toBe(false)
    expect(item.set(true).enabled).toBe(true)
  })

  test('escapes a bundle path that carries XML characters', () => {
    expect(loginItemPlist('/Apps/A&B <x>.app')).toContain(
      '<string>/Apps/A&amp;B &lt;x&gt;.app</string>'
    )
  })
})
