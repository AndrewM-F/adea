import { afterAll, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

import {
  appearanceSettingsPlacement,
  isWorkspaceScopedSection,
  settingsSectionAlias,
  settingsSectionForWorkspaceSection,
  settingsSectionGroups,
  settingsSectionHash,
  settingsSections,
  workspaceScopedSettingsSections,
  workspaceSettingsSectionFromHash,
  workspaceSettingsSectionLabels,
  workspaceSettingsSections,
} from '../../src/settings-section'

// Section icons are Solid elements, and Solid's browser build decides what it is
// when it is imported: register the DOM before loading the section definitions.
GlobalRegistrator.register()
const { workspaceSettingsSections: defineSections } =
  await import('../../src/workspace-settings-sections')
const { createSignal } = await import('solid-js')
const { render } = await import('solid-js/web')
afterAll(() => GlobalRegistrator.unregister())

describe('Adea settings sections', () => {
  test('Settings holds the workspace sections between Account and Workflows', () => {
    expect(settingsSections).toEqual([
      'account',
      'workspaces',
      'workspace-general',
      'workspace-memory',
      'workspace-connections',
      'agents',
      'input-notifications',
      'privacy-data',
      'integrations',
      'permissions',
    ])
    expect(Object.keys(workspaceScopedSettingsSections)).toEqual([
      'workspace-general',
      'workspace-memory',
      'workspace-connections',
    ])
    expect(isWorkspaceScopedSection('workspace-memory')).toBe(true)
    expect(isWorkspaceScopedSection('workspaces')).toBe(false)
    expect(settingsSectionForWorkspaceSection('connections')).toBe('workspace-connections')
    expect(settingsSectionHash('workspace-general')).toBe('#settings/workspace-general')
  })

  test('the framework Appearance section sits after Account in the Account group', () => {
    expect(appearanceSettingsPlacement).toEqual({ position: 1, group: 'Account' })
    expect(settingsSectionGroups.account).toBe('Account')
  })

  test('groups the sections in their listed order', () => {
    const groups = [...new Set(settingsSections.map((section) => settingsSectionGroups[section]))]
    expect(groups).toEqual(['Account', 'Workspaces', 'Workflows', 'Data & access'])
    expect(settingsSections).not.toContain('updates')
  })

  test('defines one framework section per Adea section, each rendering its own panel', () => {
    const rendered: string[] = []
    const sections = defineSections({
      workspaceName: () => 'Studio',
      render: (section) => {
        rendered.push(section)
        return null
      },
    })
    expect(sections.map(({ id }) => id)).toEqual([...settingsSections])
    for (const section of sections) section.render()
    expect(rendered).toEqual([...settingsSections])
  })

  test('a workspace section names the active workspace and follows it without a rebuild', () => {
    const [workspaceName, setWorkspaceName] = createSignal('Studio')
    const sections = defineSections({ workspaceName, render: () => null })
    const memory = sections.find(({ id }) => id === 'workspace-memory')!
    // The description names the workspace, so the panel draws it instead of the
    // framework's frozen copy of the section.
    expect(memory.description).toBeUndefined()
    const host = document.createElement('div')
    const dispose = render(() => memory.render(), host)
    expect(host.textContent).toContain('Notes for agents working in Studio.')
    setWorkspaceName('Lab')
    expect(host.textContent).toContain('Notes for agents working in Lab.')
    dispose()
  })
})

describe('retired settings deep links', () => {
  test('the retired workspace-settings links land on the matching Workspaces section', () => {
    expect(settingsSectionAlias('#workspace-settings/memory')).toBe('workspace-memory')
    expect(settingsSectionAlias('#workspace-settings')).toBe('workspace-general')
    expect(settingsSectionAlias('#workspace-settings/not-a-section')).toBe('workspace-general')
    expect(settingsSectionAlias('#settings/workspace')).toBe('workspace-general')
    expect(settingsSectionAlias('#settings/connections')).toBe('workspace-connections')
  })

  test('leaves canonical Settings links to the framework', () => {
    for (const hash of ['', '#settings', '#settings/account', '#settings/privacy-data', '#dev'])
      expect(settingsSectionAlias(hash)).toBeUndefined()
  })

  test('lists General, Memory and Connections in order', () => {
    expect(workspaceSettingsSections).toEqual(['general', 'memory', 'connections'])
    expect(
      workspaceSettingsSections.map((section) => workspaceSettingsSectionLabels[section])
    ).toEqual(['General', 'Memory', 'Connections'])
  })

  test('maps the retired app Settings links onto the matching section', () => {
    expect(workspaceSettingsSectionFromHash('#settings/workspace')).toBe('general')
    expect(workspaceSettingsSectionFromHash('#settings/memory')).toBe('memory')
    expect(workspaceSettingsSectionFromHash('#settings/skills')).toBeUndefined()
    expect(workspaceSettingsSectionFromHash('#settings/connections')).toBe('connections')
  })

  test('leaves app Settings and unrelated hashes alone', () => {
    for (const hash of [
      '',
      '#settings',
      '#settings/account',
      '#settings/privacy-data',
      '#settings/constructor',
      '#settings/memory/extra',
      '#workspace-settingsx',
      '#dev-center',
    ])
      expect(workspaceSettingsSectionFromHash(hash)).toBeUndefined()
  })
})
