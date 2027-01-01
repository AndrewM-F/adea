import { afterEach, expect, test } from 'bun:test'

import type { DevRuntimeService } from '@adea-ai/dev-view/platform'
import { createEffect, createRoot, flush } from 'solid-js'
import { findApp } from '@adea-ai/app-sdk/registry'
import { appPackageFailureCopy } from '@adea-ai/workspace-ui/app-packages'
import { createDesktopAppPackages } from '../src/lib/desktop-app-packages'

const originalWindow = (globalThis as { window?: unknown }).window
const originalDocument = (globalThis as { document?: unknown }).document
afterEach(() => {
  ;(globalThis as { window?: unknown }).window = originalWindow
  ;(globalThis as { document?: unknown }).document = originalDocument
})

/** The App Library's service over a shell whose folder picker answers `picked`. */
function serviceWithPicker(picked: unknown) {
  const calls: unknown[][] = []
  ;(globalThis as { window?: unknown }).window = {
    __adeaDesktop: {
      invoke: async (command: string, args?: unknown) => {
        calls.push([command, args])
        return command === 'desktop_folder_pick' ? picked : { command }
      },
      listen: async () => () => undefined,
    },
  }
  return { calls, service: createDesktopAppPackages({} as DevRuntimeService) }
}

test('Choose folder and Share say what is missing on a Linux desktop with no file chooser', async () => {
  const { calls, service } = serviceWithPicker({ paths: [], chooserMissing: true })
  await expect(service.stageFolder!()).rejects.toThrow('chooser_missing')
  await expect(service.exportApp!('dev.me.notes')).rejects.toThrow('chooser_missing')
  expect(calls.map(([command]) => command)).toEqual(['desktop_folder_pick', 'desktop_folder_pick'])
  expect(appPackageFailureCopy('chooser_missing')).toContain('Install zenity')
})

test('a cancelled folder pick does nothing, and a picked folder is staged', async () => {
  const cancelled = serviceWithPicker({ paths: [] })
  expect(await cancelled.service.stageFolder!()).toBeUndefined()
  const picked = serviceWithPicker({ paths: ['/home/me/notes'] })
  await picked.service.stageFolder!()
  expect(picked.calls).toContainEqual(['app_packages_stage_folder', { path: '/home/me/notes' }])
})

const loadable = (version: string, frame?: string) => ({
  id: 'dev.me.notes',
  version,
  name: 'Notes',
  sdk: 1,
  url: `/__apps/dev.me.notes/${version}/app/main.js`,
  base: `/__apps/dev.me.notes/${version}/`,
  grants: [],
  runtime: 'frame',
  ...(frame ? { frame } : {}),
})

test('an update whose new version does not load leaves nothing of the old one, whose files are gone', async () => {
  const descriptor = {
    id: 'dev.me.notes',
    name: 'Notes',
    description: 'Notes',
    main: true,
    surface: 'dev',
    layout: { sidebar: false, utilities: false },
  }
  let served = [loadable('1.0.0', '/__apps/dev.me.notes/1.0.0/__frame')]
  ;(globalThis as { window?: unknown }).window = {
    __adeaDesktop: {
      invoke: async (command: string) =>
        command === 'app_packages_loadable'
          ? served
          : command === 'app_packages_storage_get'
            ? { version: '1.0.0', descriptor }
            : undefined,
      listen: async () => () => undefined,
    },
  }
  // No app here has a stylesheet to take away.
  ;(globalThis as { document?: unknown }).document = {
    head: { querySelectorAll: () => [] },
  }
  const service = createDesktopAppPackages({} as DevRuntimeService)
  expect(await service.load()).toEqual(['dev.me.notes'])
  expect(findApp('dev.me.notes')?.name).toBe('Notes')

  served = [loadable('1.1.0')]
  expect(await service.load()).toEqual([])
  expect(findApp('dev.me.notes')).toBeUndefined()
})

test('loading twice at once describes and registers an app once', async () => {
  let reading = 0
  let most = 0
  ;(globalThis as { window?: unknown }).window = {
    __adeaDesktop: {
      invoke: async (command: string) => {
        if (command !== 'app_packages_loadable') return undefined
        most = Math.max(most, ++reading)
        await Promise.resolve()
        reading -= 1
        return []
      },
      listen: async () => () => undefined,
    },
  }
  const service = createDesktopAppPackages({} as DevRuntimeService)
  await Promise.all([service.load(), service.load()])
  expect(most).toBe(1)
})

test('an app installed while its App Library was closed is handed to the rail to turn on', async () => {
  let served: unknown[] = [{ ...loadable('1.0.0'), justInstalled: true }]
  ;(globalThis as { window?: unknown }).window = {
    __adeaDesktop: {
      invoke: async (command: string) => (command === 'app_packages_loadable' ? served : undefined),
      listen: async () => () => undefined,
    },
  }
  ;(globalThis as { document?: unknown }).document = { head: { querySelectorAll: () => [] } }
  const service = createDesktopAppPackages({} as DevRuntimeService)
  await service.load()
  flush()
  expect(service.justInstalled!()).toEqual(['dev.me.notes'])

  served = [loadable('1.0.0')]
  await service.load()
  flush()
  expect(service.justInstalled!()).toEqual([])
})

test('an app installed again is handed to the rail again, though the list of ids is the same', async () => {
  const served = [{ ...loadable('1.0.0'), justInstalled: true }]
  ;(globalThis as { window?: unknown }).window = {
    __adeaDesktop: {
      invoke: async (command: string) => (command === 'app_packages_loadable' ? served : undefined),
      listen: async () => () => undefined,
    },
  }
  ;(globalThis as { document?: unknown }).document = { head: { querySelectorAll: () => [] } }
  const service = createDesktopAppPackages({} as DevRuntimeService)
  const shown: string[] = []
  const dispose = createRoot((stop) => {
    createEffect(
      () => service.justInstalled!(),
      (ids) => void shown.push(...ids)
    )
    return stop
  })
  const load = async () => {
    await service.load()
    await new Promise((resolve) => setTimeout(resolve, 0))
    flush()
  }

  await load()
  await load()
  dispose()

  expect(shown).toEqual(['dev.me.notes', 'dev.me.notes'])
})

test('an app given Full access, or taken back into its sandbox, or allowed more, runs that way at once', async () => {
  const frame = '/__apps/dev.me.notes/2.0.0/__frame'
  const descriptor = {
    id: 'dev.me.notes',
    name: 'Notes',
    description: 'Notes',
    main: true,
    surface: 'dev',
    layout: { sidebar: false, utilities: false },
  }
  let served: unknown[] = [loadable('2.0.0', frame)]
  ;(globalThis as { window?: unknown }).window = {
    __adeaDesktop: {
      invoke: async (command: string) =>
        command === 'app_packages_loadable'
          ? served
          : command === 'app_packages_storage_get'
            ? { version: '2.0.0', descriptor }
            : undefined,
      listen: async () => () => undefined,
    },
  }
  ;(globalThis as { document?: unknown }).document = { head: { querySelectorAll: () => [] } }
  const service = createDesktopAppPackages({} as DevRuntimeService)
  await service.load()
  const framed = findApp('dev.me.notes')
  expect(framed).toBeDefined()

  // Its module can't be read here: what must not happen is that the framed one stays.
  served = [
    { ...loadable('2.0.0'), runtime: 'page', url: '/__apps/dev.me.notes/2.0.0/app/main.js' },
  ]
  expect(await service.load()).toEqual([])

  served = [loadable('2.0.0', frame)]
  expect(await service.load()).toEqual(['dev.me.notes'])

  // Its frames ask for what they were granted when they are made.
  const before = findApp('dev.me.notes')
  served = [{ ...loadable('2.0.0', frame), grants: ['clipboard-write'] }]
  await service.load()
  expect(findApp('dev.me.notes')).not.toBe(before)
})
