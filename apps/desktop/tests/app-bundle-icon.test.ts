// An installed app's icon for the renderer: read from the bundle's own `.icns` through fixed argv,
// never from a name that leaves the bundle, and absent rather than wrong when anything fails.
import { afterEach, describe, expect, test } from 'bun:test'

import { appBundleIcon, bundleIconFile, clearAppBundleIcons } from '../shell/src/app-bundle-icon'

afterEach(clearAppBundleIcons)

const bundle = '/Applications/Zed.app'

describe('app bundle icon', () => {
  test('resolves the icon file the bundle declares, with or without the extension', () => {
    const exists = (path: string) => path === `${bundle}/Contents/Resources/Zed.icns`
    expect(bundleIconFile(bundle, { exists, run: () => 'Zed\n' })).toBe(
      `${bundle}/Contents/Resources/Zed.icns`
    )
    expect(bundleIconFile(bundle, { exists, run: () => 'Zed.icns\n' })).toBe(
      `${bundle}/Contents/Resources/Zed.icns`
    )
  })

  test('refuses an icon name that is a path', () => {
    const exists = () => true
    expect(bundleIconFile(bundle, { exists, run: () => '../../../etc/passwd' })).toBeUndefined()
    expect(bundleIconFile(bundle, { exists, run: () => '..' })).toBeUndefined()
  })

  test('scales the icon through sips and returns a PNG data URL, once per bundle', () => {
    const calls: string[][] = []
    const tools = {
      platform: 'darwin',
      exists: () => true,
      run: (file: string, args: readonly string[]) => {
        calls.push([file, ...args])
        return 'Zed'
      },
      read: () => Buffer.from('png'),
    }
    expect(appBundleIcon(bundle, tools)).toBe(
      `data:image/png;base64,${Buffer.from('png').toString('base64')}`
    )
    expect(calls.map((call) => call[0])).toEqual(['/usr/bin/plutil', '/usr/bin/sips'])
    expect(calls[1]).toContain(`${bundle}/Contents/Resources/Zed.icns`)
    appBundleIcon(bundle, tools)
    expect(calls).toHaveLength(2)
  })

  test('has no icon off macOS or when a tool fails', () => {
    expect(appBundleIcon(bundle, { platform: 'linux' })).toBeUndefined()
    expect(
      appBundleIcon(bundle, {
        platform: 'darwin',
        run: () => {
          throw new Error('missing')
        },
      })
    ).toBeUndefined()
  })
})
