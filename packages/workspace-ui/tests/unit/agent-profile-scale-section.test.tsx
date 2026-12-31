/**
 * A large profile (many installed skills, models and machines) keeps its exact order, statuses,
 * actions and preview while managing and editing it; the section reads the lists without quadratic
 * per-row scans.
 */
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type {
  ApiAgentProfileDraft,
  ApiAgentProfileSaveInput,
  ApiAgentProfileView,
} from '@adea-ai/api-client'
import type { AgentSummary } from '@adea-ai/types'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { AgentProfileSection } = await import('../../src/agent-profile-section')
const { until } = await import('./until')

const mounted: (() => void)[] = []
afterEach(() => {
  for (const dispose of mounted.splice(0)) dispose()
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const agent = { id: 'agent-ada', name: 'Ada', profileSettings: true } as AgentSummary

const button = (label: string) =>
  [...document.querySelectorAll('button')].find(
    (candidate) =>
      candidate.textContent?.trim() === label || candidate.getAttribute('aria-label') === label
  )

function largeView(revision = 1): ApiAgentProfileView {
  const options = Array.from({ length: 160 }, (_, index) => ({
    id: `s-${index}`,
    name: `Skill ${String(index).padStart(3, '0')}`,
    description: `Installs tool ${index}`,
    state: index === 7 ? ('invalid' as const) : ('ready' as const),
  }))
  const positions: number[] = []
  for (let index = 0; positions.length < 23; index++) {
    if (index !== 7) positions.push(index)
  }
  const settingsSkills = [
    ...positions.map((position, index) => ({
      id: `s-${position}`,
      name: `Skill ${String(position).padStart(3, '0')}`,
      digest: `digest-${index}`,
    })),
    { id: 's-old', name: 'Old removed skill', digest: 'digest-old' },
  ]
  const effectiveSkills = [
    ...positions.map((position) => ({
      id: `s-${position}`,
      name: `Skill ${String(position).padStart(3, '0')}`,
      state: position === 2 ? ('changed' as const) : ('on' as const),
    })),
    { id: 's-old', name: 'Old removed skill', state: 'missing' as const },
  ]
  return {
    agentId: 'agent-ada',
    revision,
    settings: {
      instructions: null,
      skills: settingsSkills,
      model: { connectionRef: 'c-1', providerModel: 'family-1' },
      effort: 'high',
      runsOn: { kind: 'machine', machineId: 'machine-4' },
    },
    effective: {
      instructions: null,
      model: { source: 'agent', providerModel: 'family-1', state: 'ready' },
      effort: { source: 'agent', level: 'high', state: 'ready' },
      runsOn: {
        source: 'agent',
        kind: 'machine',
        machineId: 'machine-4',
        name: 'Studio 4',
        state: 'ready',
      },
      skills: effectiveSkills,
    },
    affected: { conversations: 4, running: 1 },
    options: {
      skills: options,
      skillsAvailable: true,
      models: Array.from({ length: 80 }, (_, index) => ({
        connectionRef: `c-${index % 3}`,
        provider: index % 2 === 0 ? 'openai' : 'anthropic',
        providerModel: `family-${index}`,
        ready: true,
        thinkingLevels: ['low', 'high'],
      })),
      modelsAvailable: true,
      workspaceModel: { providerModel: 'family-0', thinkingLevel: 'low' },
      machines: Array.from({ length: 24 }, (_, index) => ({
        id: `machine-${index}`,
        name: `Studio ${index}`,
        usable: index % 6 !== 0,
      })),
      defaultMachine: 'This machine',
    },
  }
}

test('a large profile lists every skill in order and keeps edits and preview exact', async () => {
  const view = largeView()
  const previews: ApiAgentProfileDraft[] = []
  const service = {
    read: async () => view,
    preview: async (_agentId: string, draft: ApiAgentProfileDraft) => {
      previews.push(draft)
      return {
        revision: view.revision,
        settings: { ...view.settings, instructions: draft.instructions },
        effective: { ...view.effective, instructions: draft.instructions },
        affected: view.affected,
        previewDigest: `digest-${previews.length}`,
      }
    },
    save: async (_agentId: string, _input: ApiAgentProfileSaveInput) => view,
  }
  const host = document.createElement('div')
  document.body.append(host)
  mounted.push(render(() => <AgentProfileSection agent={agent} service={service} />, host))

  await until(
    () => host.textContent?.includes('Skills on for Ada · 24 of 160 installed') ?? false,
    'large profile'
  )
  expect(host.textContent).toContain('Family 1')
  expect(host.textContent).toContain('Studio 4')
  expect(host.textContent).toContain('Old removed skill')

  button('Manage')!.click()
  await until(
    () => host.querySelector('[aria-label="Skill 000 on for Ada"]') !== null,
    'skill rows'
  )

  const switches = () =>
    [...host.querySelectorAll<HTMLInputElement>('input[role="switch"]')].map((element) =>
      element.getAttribute('aria-label')
    )
  const labels = switches()
  expect(labels).toHaveLength(161)
  expect(labels[0]).toBe('Skill 000 on for Ada')
  expect(labels[1]).toBe('Skill 001 on for Ada')
  expect(labels[159]).toBe('Skill 159 on for Ada')
  expect(labels[160]).toBe('Old removed skill on for Ada')
  expect(
    host.querySelector<HTMLInputElement>('[aria-label="Skill 007 on for Ada"]')!.disabled
  ).toBe(true)
  const oldSwitch = host.querySelector<HTMLInputElement>(
    '[aria-label="Old removed skill on for Ada"]'
  )!
  expect(oldSwitch.disabled).toBe(false)
  expect(host.textContent).toContain('Not installed')

  const renew = button('Use new version of Skill 002')!
  expect(renew).toBeDefined()
  expect(host.textContent).toContain('Changed since you turned it on')
  renew.click()
  await until(() => button('Use new version of Skill 002') === undefined, 'renew action')

  const field = host.querySelector<HTMLTextAreaElement>('textarea:not([aria-hidden])')!
  field.value = 'Use the workspace conventions.'
  field.dispatchEvent(new Event('input', { bubbles: true }))
  await until(() => host.textContent?.includes('Before you save') ?? false, 'preview panel')
  await until(() => previews.length === 1, 'first preview')
  expect(previews[0]).toMatchObject({
    instructions: 'Use the workspace conventions.',
    renewSkillIds: ['s-2'],
  })
  await until(() => button('Save profile')?.disabled === false, 'saved preview')
  expect(host.textContent).toContain('Skill 002 (changed since turned on)')
  expect(host.textContent).toContain('Old removed skill (not installed)')

  host.querySelector<HTMLInputElement>('[aria-label="Skill 000 on for Ada"]')!.click()
  await until(() => previews.length === 2, 'toggle preview')
  expect(previews[1]!.skillIds).not.toContain('s-0')
  expect(previews[1]!.skillIds).toHaveLength(23)
})
