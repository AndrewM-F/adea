import { afterEach, expect, test } from 'bun:test'

import type { DevRuntimeService } from '@adea-ai/dev-view/platform'
import { appPackageFailureCopy } from '@adea-ai/workspace-ui/app-packages'
import { createDesktopAppPackages } from '../src/lib/desktop-app-packages'

const originalWindow = (globalThis as { window?: unknown }).window
afterEach(() => {
  ;(globalThis as { window?: unknown }).window = originalWindow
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
