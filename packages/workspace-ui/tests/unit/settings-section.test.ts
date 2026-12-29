import { afterAll, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

import {
  appearanceSettingsPlacement,
  currentSettingsHash,
  isMachineScopedSection,
  isWorkspaceScopedSection,
  settingsSectionForWorkspaceSection,
  orderSettingsPages,
  settingsSectionHash,
  settingsSections,
  workspaceScopedSettingsSections,
  workspaceSettingsSectionLabels,
  workspaceSettingsSections,
} from '../../src/settings-section'

// Section icons are Solid elements, and Solid's browser build decides what it is
// when it is imported: register the DOM before loading the section definitions.
GlobalRegistrator.register()
await import('../fixtures/built-in-apps')
const { settingsPageContributions } = await import('@adea-ai/app-sdk/registry')
const { workspaceSettingsSections: defineSections } =
  await import('../../src/workspace-settings-sections')
const { createSignal, flush } = await import('solid-js')
const { render } = await import('@solidjs/web')
afterAll(() => GlobalRegistrator.unregister())

const page = (key: string) => settingsPageContributions().find((entry) => entry.key === key)!
const groupOf = (key: string) => page(key).group
const labelOf = (key: string) => page(key).label

describe('Adea settings sections', () => {
  test('Settings holds the workspace sections between Account and Automations', () => {
    expect(settingsSections).toEqual([
      'account',
      'machines',
      'machine-execution',
      'machine-agents',
      'machine-providers',
      'machine-octy',
      'machine-connections',
      'machine-permissions',
      'workspaces',
      'workspace-general',
      'workspace-machines',
      'workspace-overrides',
      'workspace-memory',
      'agents',
      'source-control',
      'input-notifications',
      'voice',
      'prompts',
      'keyboard',
      'top-bar',
      'terminal',
      'code',
      'privacy-data',
      'device-sync',
      'archived-sessions',
    ])
    expect(Object.keys(workspaceScopedSettingsSections)).toEqual([
      'workspace-general',
      'workspace-machines',
      'workspace-overrides',
      'workspace-memory',
    ])
    expect(isWorkspaceScopedSection('workspace-memory')).toBe(true)
    expect(isWorkspaceScopedSection('workspaces')).toBe(false)
    expect(settingsSectionForWorkspaceSection('overrides')).toBe('workspace-overrides')
    expect(settingsSectionHash('workspace-general')).toBe('#settings/workspace-general')
  })

  test('the Appearance group sits below Agents & input with Top bar above Global, Terminal and Code', () => {
    expect(appearanceSettingsPlacement).toEqual({
      position: settingsSections.indexOf('terminal'),
      group: 'Appearance',
      label: 'Global',
    })
    expect(groupOf('account')).toBe('Account')
    expect(groupOf('top-bar')).toBe('Appearance')
    expect(labelOf('top-bar')).toBe('Top bar')
    expect(groupOf('terminal')).toBe('Appearance')
    expect(groupOf('code')).toBe('Appearance')
    expect(settingsSections.indexOf('top-bar')).toBe(settingsSections.indexOf('keyboard') + 1)
    expect(settingsSections.indexOf('terminal')).toBe(settingsSections.indexOf('top-bar') + 1)
    expect(settingsSections.indexOf('code')).toBe(settingsSections.indexOf('terminal') + 1)
  })

  test('Sync sits in Data & access, after Privacy & data', () => {
    expect(groupOf('device-sync')).toBe('Data & access')
    expect(labelOf('device-sync')).toBe('Sync')
    expect(settingsSections.indexOf('device-sync')).toBe(
      settingsSections.indexOf('privacy-data') + 1
    )
  })

  test('Archived sessions closes Data & access', () => {
    expect(groupOf('archived-sessions')).toBe('Data & access')
    expect(labelOf('archived-sessions')).toBe('Archived sessions')
    expect(settingsSections.at(-1)).toBe('archived-sessions')
  })

  test('the Machines group sits near the top, after Account, and holds the setup pages', () => {
    const machinePages = [
      'machines',
      'machine-execution',
      'machine-agents',
      'machine-providers',
      'machine-octy',
      'machine-connections',
      'machine-permissions',
    ] as const
    expect(settingsSections.filter((section) => isMachineScopedSection(section))).toEqual([
      ...machinePages,
    ])
    for (const section of machinePages) expect(groupOf(section)).toBe('Machines')
    expect(labelOf('machines')).toBe('Your machines')
    expect(labelOf('machine-execution')).toBe('Execution')
    expect(labelOf('machine-providers')).toBe('Providers')
    expect(labelOf('machine-octy')).toBe('Octy')
    expect(labelOf('machine-connections')).toBe('Connections')
    expect(isMachineScopedSection('workspace-machines')).toBe(false)
    expect(settingsSectionHash('machine-execution')).toBe('#settings/machine-execution')
  })

  test('Source control sits in Agents & input, after Agents', () => {
    expect(groupOf('source-control')).toBe('Agents & input')
    expect(labelOf('source-control')).toBe('Source control')
    expect(settingsSections.indexOf('source-control')).toBe(settingsSections.indexOf('agents') + 1)
  })

  test('Voice sits in Agents & input, after Input & notifications', () => {
    expect(groupOf('voice')).toBe('Agents & input')
    expect(labelOf('voice')).toBe('Voice')
    expect(settingsSections.indexOf('voice')).toBe(
      settingsSections.indexOf('input-notifications') + 1
    )
  })

  test('groups the sections in their listed order', () => {
    const groups = [
      ...new Set(orderSettingsPages(settingsPageContributions()).map((entry) => entry.group)),
    ]
    expect(groups).toEqual([
      'Account',
      'Machines',
      'Workspaces',
      'Agents & input',
      'Appearance',
      'Data & access',
    ])
    expect(settingsSections).not.toContain('updates')
  })

  test('defines one framework section per Adea section, each rendering its own panel', () => {
    const rendered: string[] = []
    const sections = defineSections({
      workspaceName: () => 'Studio',
      render: (section) => {
        rendered.push(section.key)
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
    flush()
    expect(host.textContent).toContain('Notes for agents working in Lab.')
    dispose()
  })

  test('a workspace without a name yet still reads as a sentence', () => {
    const sections = defineSections({ workspaceName: () => '  ', render: () => null })
    const memory = sections.find(({ id }) => id === 'workspace-memory')!
    const host = document.createElement('div')
    const dispose = render(() => memory.render(), host)
    expect(host.textContent).toContain('Notes for agents working in this workspace.')
    dispose()
  })
})

describe('workspace settings sections', () => {
  test('lists General, Machines, Overrides and Memory in order', () => {
    expect(workspaceSettingsSections).toEqual(['general', 'machines', 'overrides', 'memory'])
    expect(
      workspaceSettingsSections.map((section) => workspaceSettingsSectionLabels[section])
    ).toEqual(['General', 'Machines', 'Overrides', 'Memory'])
  })

  test('a link to a page that moved to Machines opens its replacement', () => {
    expect(currentSettingsHash('#settings/workspace-providers')).toBe('#settings/machine-providers')
    expect(currentSettingsHash('#settings/workspace-connections')).toBe(
      '#settings/machine-connections'
    )
    expect(currentSettingsHash('#settings/workspace-machines')).toBe('#settings/workspace-machines')
    expect(currentSettingsHash('#other')).toBe('#other')
  })

  test("a short link to a tab of the old workspace dialog opens that tab's page", () => {
    expect(
      ['workspace', 'memory', 'connections', 'skills'].map((id) =>
        currentSettingsHash(`#settings/${id}`)
      )
    ).toEqual([
      '#settings/workspace-general',
      '#settings/workspace-memory',
      '#settings/machine-connections',
      '#settings/workspace-overrides',
    ])
    expect(currentSettingsHash('#settings/constructor')).toBe('#settings/constructor')
  })
})

test('the Machines navigation dot follows the waiting approval count', () => {
  const [count, setCount] = createSignal(0)
  const root = document.createElement('div')
  document.body.append(root)
  const dispose = render(
    () =>
      defineSections({
        workspaceName: () => 'Desk',
        machineApprovalCount: count,
        render: () => null,
      }).find((section) => section.id === 'machines')?.icon,
    root
  )
  try {
    expect(root.querySelector('[data-slot="machine-approvals"]')).toBeNull()
    setCount(2)
    flush()
    const mark = root.querySelector('[data-slot="machine-approvals"]')
    // The dot, never a number; the count is said in words.
    expect(mark?.querySelector('[data-slot="dot-badge"]')?.textContent).toBe('')
    expect(mark?.querySelector('.visually-hidden')?.textContent).toBe('2 pending machine approvals')
    setCount(0)
    flush()
    expect(root.querySelector('[data-slot="machine-approvals"]')).toBeNull()
  } finally {
    dispose()
    root.remove()
  }
})
