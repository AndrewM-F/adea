// The macOS application menu is what gives the window its standard key
// equivalents. It carries roles only, so nothing in it needs a command routed
// to the page, and a host that cannot install one never takes the shell down.
import { describe, expect, test } from 'bun:test'

import {
  installStandardApplicationMenu,
  standardApplicationMenu,
  type NativeMenuItem,
} from '../shell/src/native-menu'

const rolesOf = (items: readonly NativeMenuItem[]): string[] =>
  items.flatMap((item) =>
    'role' in item ? [item.role] : 'submenu' in item ? rolesOf(item.submenu) : []
  )

describe('native application menu', () => {
  test('macOS gets the standard application, Edit, View and Window menus', () => {
    const menu = standardApplicationMenu('Adea', 'darwin')!
    expect(menu.map((item) => ('label' in item ? item.label : ''))).toEqual([
      'Adea',
      'Edit',
      'View',
      'Window',
    ])
    expect(rolesOf(menu)).toEqual(
      expect.arrayContaining(['quit', 'undo', 'redo', 'cut', 'copy', 'paste', 'selectAll'])
    )
  })

  test('every item is a role or a separator, so none needs a command routed to the page', () => {
    const walk = (items: readonly NativeMenuItem[]): void => {
      for (const item of items) {
        if ('submenu' in item) walk(item.submenu)
        else expect('type' in item || 'role' in item).toBe(true)
        expect('action' in item).toBe(false)
      }
    }
    walk(standardApplicationMenu('Adea', 'darwin')!)
  })

  test('other platforms keep the window without a native menu', () => {
    expect(standardApplicationMenu('Adea', 'linux')).toBeUndefined()
    expect(standardApplicationMenu('Adea', 'win32')).toBeUndefined()
  })

  test('installs on macOS and reports that it did', () => {
    const installed: unknown[] = []
    const ok = installStandardApplicationMenu({
      applicationMenu: { setApplicationMenu: (menu) => void installed.push(menu) },
      name: 'Adea',
      platform: 'darwin',
      log: () => undefined,
    })
    expect(ok).toBe(true)
    expect(installed).toHaveLength(1)
  })

  test('a host without an application menu, or one that refuses, logs and carries on', () => {
    const lines: string[] = []
    for (const applicationMenu of [
      undefined,
      {
        setApplicationMenu: () => {
          throw new Error('refused')
        },
      },
    ]) {
      expect(
        installStandardApplicationMenu({
          applicationMenu,
          name: 'Adea',
          platform: 'darwin',
          log: (line) => lines.push(line),
        })
      ).toBe(false)
    }
    expect(lines).toHaveLength(2)
    expect(lines.every((line) => line.startsWith('application menu unavailable'))).toBe(true)
  })

  test('no menu is installed where there is none to fill', () => {
    let called = false
    expect(
      installStandardApplicationMenu({
        applicationMenu: { setApplicationMenu: () => void (called = true) },
        name: 'Adea',
        platform: 'linux',
        log: () => undefined,
      })
    ).toBe(false)
    expect(called).toBe(false)
  })
})
