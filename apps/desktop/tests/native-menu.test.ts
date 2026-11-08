// The macOS application menu is what gives the window its standard key
// equivalents. It carries roles only, so nothing in it needs a command routed
// to the page, and a host that cannot install one never takes the shell down.
import { describe, expect, test } from 'bun:test'

import {
  DESKTOP_MENU_OPEN_SETTINGS_EVENT,
  installStandardApplicationMenu,
  menuActionHandler,
  menuVariantFrom,
  OPEN_SETTINGS_MENU_ACTION,
  standardApplicationMenu,
  type NativeMenuItem,
} from '../shell/src/native-menu'

const rolesOf = (items: readonly NativeMenuItem[]): string[] =>
  items.flatMap((item) =>
    'role' in item && item.role ? [item.role] : 'submenu' in item ? rolesOf(item.submenu ?? []) : []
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

  test('every item is a role or a separator, except Settings… which the page handles', () => {
    const actions: string[] = []
    const walk = (items: readonly NativeMenuItem[]): void => {
      for (const item of items) {
        if ('submenu' in item && item.submenu) walk(item.submenu)
        else if ('action' in item && item.action) actions.push(item.action)
        else expect('type' in item || 'role' in item).toBe(true)
      }
    }
    walk(standardApplicationMenu('Adea', 'darwin', 'full')!)
    expect(actions).toEqual([OPEN_SETTINGS_MENU_ACTION])
  })

  test('the app menu has About and Settings… with the Cmd+, accelerator, ahead of Hide and Quit', () => {
    const app = standardApplicationMenu('Adea', 'darwin', 'full')![0]!
    const items = 'submenu' in app ? (app.submenu ?? []) : []
    const names = items.map((item) =>
      'role' in item ? item.role : 'action' in item ? item.action : 'separator'
    )
    expect(names).toEqual([
      'about',
      'separator',
      OPEN_SETTINGS_MENU_ACTION,
      'separator',
      'hide',
      'hideOthers',
      'showAll',
      'separator',
      'quit',
    ])
    expect(items[0]).toEqual({ role: 'about', label: 'About Adea' })
    expect(items[2]).toEqual({
      label: 'Settings…',
      action: OPEN_SETTINGS_MENU_ACTION,
      accelerator: ',',
    })
  })

  test('choosing Settings… reaches the handler; other clicks and a host without events do not', () => {
    let click: ((event: unknown) => void) | undefined
    const actions: string[] = []
    installStandardApplicationMenu({
      applicationMenu: {
        setApplicationMenu: () => undefined,
        on: (_name, handler) => void (click = handler),
      },
      name: 'Adea',
      platform: 'darwin',
      log: () => undefined,
      onAction: (action) => void actions.push(action),
    })
    click?.({ data: { action: OPEN_SETTINGS_MENU_ACTION } })
    click?.({ data: {} })
    click?.(null)
    click?.({ data: { action: '' } })
    expect(actions).toEqual([OPEN_SETTINGS_MENU_ACTION])
    // A host with no event hook still installs the menu.
    expect(
      installStandardApplicationMenu({
        applicationMenu: { setApplicationMenu: () => undefined },
        name: 'Adea',
        platform: 'darwin',
        log: () => undefined,
        onAction: () => undefined,
      })
    ).toBe(true)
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

  test('an invalid menu configuration logs and leaves the host running', () => {
    const lines: string[] = []
    let installed = false
    expect(
      installStandardApplicationMenu({
        applicationMenu: { setApplicationMenu: () => void (installed = true) },
        name: '',
        platform: 'darwin',
        log: (line) => lines.push(line),
      })
    ).toBe(false)
    expect(installed).toBe(false)
    expect(lines[0]).toStartWith('application menu unavailable:')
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

  test('Settings… uses the bare key Electrobun expects, with Cmd implied', () => {
    // A spelled-out chord ("Cmd+,") is not the form the framework's own menu writes; the app froze on it.
    const accelerators: unknown[] = []
    const walk = (items: readonly NativeMenuItem[]) => {
      for (const item of items) {
        if ('accelerator' in item) accelerators.push(item.accelerator)
        if ('submenu' in item && item.submenu) walk(item.submenu)
      }
    }
    walk(standardApplicationMenu('Adea', 'darwin', 'full')!)
    expect(accelerators).toEqual([','])
  })

  test('choosing Settings… returns to the native loop before anything is done about it', () => {
    const calls: string[] = []
    const queued: (() => void)[] = []
    const handle = menuActionHandler({
      publish: (event, payload) => void calls.push(`publish:${event}:${payload}`),
      log: (line) => void calls.push(`log:${line}`),
      defer: (task) => void queued.push(task),
    })
    handle('something-else')
    expect(queued).toHaveLength(0)
    handle(OPEN_SETTINGS_MENU_ACTION)
    // Nothing has reached the page while the native callback is still on the stack.
    expect(calls).toEqual([])
    expect(queued).toHaveLength(1)
    queued[0]!()
    expect(calls).toEqual([`publish:${DESKTOP_MENU_OPEN_SETTINGS_EVENT}:null`])
  })

  test('a page that cannot be told is logged, never thrown into the native callback', () => {
    const calls: string[] = []
    menuActionHandler({
      publish: () => {
        throw new Error('no subscribers')
      },
      log: (line) => void calls.push(line),
      defer: (task) => task(),
    })(OPEN_SETTINGS_MENU_ACTION)
    expect(calls).toEqual(['could not open Settings: Error: no subscribers'])
  })

  test('the product menu carries standard roles only: no action, no custom key equivalent', () => {
    const custom: unknown[] = []
    const walk = (items: readonly NativeMenuItem[]) => {
      for (const item of items) {
        if ('action' in item || 'accelerator' in item) custom.push(item)
        if ('submenu' in item && item.submenu) walk(item.submenu)
      }
    }
    walk(standardApplicationMenu('Adea', 'darwin')!)
    expect(custom).toEqual([])
    expect(menuVariantFrom(undefined)).toBe('roles-only')
  })

  test('the bisect variants drop the accelerator, the item, or the whole menu', () => {
    const find = (variant: 'full' | 'no-accelerator' | 'roles-only' | 'none') => {
      const items: NativeMenuItem[] = []
      const walk = (menu: readonly NativeMenuItem[]) => {
        for (const item of menu) {
          if ('action' in item) items.push(item)
          if ('submenu' in item && item.submenu) walk(item.submenu)
        }
      }
      walk(standardApplicationMenu('Adea', 'darwin', variant) ?? [])
      return items
    }
    expect(find('full')).toEqual([
      { label: 'Settings…', action: OPEN_SETTINGS_MENU_ACTION, accelerator: ',' },
    ])
    expect(find('no-accelerator')).toEqual([
      { label: 'Settings…', action: OPEN_SETTINGS_MENU_ACTION },
    ])
    expect(find('roles-only')).toEqual([])
    expect(standardApplicationMenu('Adea', 'darwin', 'none')).toBeUndefined()
    expect(rolesOf(standardApplicationMenu('Adea', 'darwin', 'roles-only')!)).toContain('copy')
    expect(menuVariantFrom('full')).toBe('full')
    expect(menuVariantFrom('anything else')).toBe('roles-only')
  })
})
