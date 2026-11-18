import { afterAll, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

import { settingsSectionGroups, settingsSectionLabels } from '../../src/settings-section'

// Section icons are Solid elements: register the DOM before loading the section definitions.
GlobalRegistrator.register()
const { startSurfaceSettings, startSurfaceSettingsSections, workspaceSettingsSections } =
  await import('../../src/workspace-settings-sections')
afterAll(() => GlobalRegistrator.unregister())

const rendered: string[] = []
const build = (hasPermissions: boolean) =>
  startSurfaceSettings({
    hasPermissions,
    render: (section) => {
      rendered.push(section)
      return section
    },
  })

describe('Settings on the start surface', () => {
  test('lists only the device sections that need no workspace', () => {
    expect(build(true).map((section) => section.id)).toEqual([
      'keyboard',
      'device-sync',
      'permissions',
    ])
    expect([...startSurfaceSettingsSections]).toEqual(['keyboard', 'device-sync', 'permissions'])
  })

  test('leaves Permissions out when the host has no permissions service', () => {
    expect(build(false).map((section) => section.id)).toEqual(['keyboard', 'device-sync'])
  })

  test('names, groups and describes each section as the full dialog does', () => {
    const full = workspaceSettingsSections({ workspaceName: () => '', render: () => null })
    for (const section of build(true)) {
      const same = full.find((candidate) => candidate.id === section.id)!
      expect(section.label).toBe(settingsSectionLabels[section.id as 'keyboard'])
      expect(section.group).toBe(settingsSectionGroups[section.id as 'keyboard'])
      expect(section.description).toBe(same.description)
    }
  })

  test('each section renders its own panel', () => {
    rendered.length = 0
    for (const section of build(true)) section.render()
    expect(rendered).toEqual(['keyboard', 'device-sync', 'permissions'])
  })
})
