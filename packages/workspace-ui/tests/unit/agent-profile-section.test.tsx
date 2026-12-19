/**
 * An Agent's Profile and Skills in its Customize dialog: a change is previewed (inherited parts,
 * a skill changed since it was turned on) before Save, the save carries the preview it showed and
 * the revision the dialog opened, and a stale revision reloads instead of overwriting.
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

const { recordedTitles, clearRecordedToasts } = await import('./toast-recorder')
const { render } = await import('@solidjs/web')
const { AgentProfileSection } = await import('../../src/agent-profile-section')
const { affectedLine, effectiveLines } = await import('../../src/agent-profile-model')
const { until } = await import('./until')

const mounted: (() => void)[] = []
afterEach(() => {
  for (const dispose of mounted.splice(0)) dispose()
  document.body.innerHTML = ''
  clearRecordedToasts()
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

function viewAt(revision: number, instructions: string | null): ApiAgentProfileView {
  return {
    agentId: 'agent-ada',
    revision,
    settings: {
      instructions,
      skills: [{ id: 's-review', name: 'GitLab review', digest: 'd1' }],
      model: null,
      effort: null,
      runsOn: { kind: 'default' },
    },
    effective: {
      instructions,
      model: { source: 'workspace', providerModel: 'claude-opus-5-5', state: 'ready' },
      effort: { source: 'host', state: 'ready' },
      runsOn: { source: 'default', kind: 'this_machine', name: 'This machine', state: 'ready' },
      skills: [{ id: 's-review', name: 'GitLab review', state: 'changed' }],
    },
    affected: { conversations: 2, running: 1 },
    options: {
      skills: [
        { id: 's-review', name: 'GitLab review', state: 'ready' },
        { id: 's-notes', name: 'Release notes', state: 'ready' },
      ],
      skillsAvailable: true,
      models: [],
      modelsAvailable: true,
      workspaceModel: { providerModel: 'haiku' },
      machines: [],
      defaultMachine: 'This machine',
    },
  }
}

test('previews a change, then saves exactly that preview over the opened revision', async () => {
  let current = viewAt(3, null)
  let reads = 0
  const previews: ApiAgentProfileDraft[] = []
  const saves: ApiAgentProfileSaveInput[] = []
  let conflictNext = true
  const service = {
    read: async () => {
      reads++
      return current
    },
    preview: async (_agentId: string, draft: ApiAgentProfileDraft) => {
      previews.push(draft)
      return {
        revision: current.revision,
        settings: { ...current.settings, instructions: draft.instructions },
        effective: { ...current.effective, instructions: draft.instructions },
        affected: current.affected,
        previewDigest: `digest-${previews.length}`,
      }
    },
    save: async (_agentId: string, input: ApiAgentProfileSaveInput) => {
      saves.push(input)
      if (conflictNext) {
        conflictNext = false
        // Another window saved first.
        current = viewAt(4, 'Saved elsewhere')
        throw Object.assign(new Error('conflict'), { code: 'agent_profile_conflict' })
      }
      current = viewAt(current.revision + 1, input.draft.instructions)
      return current
    },
  }
  const host = document.createElement('div')
  document.body.append(host)
  mounted.push(render(() => <AgentProfileSection agent={agent} service={service} />, host))

  await until(
    () => host.textContent?.includes('Skills on for Ada · 1 of 2 installed') ?? false,
    'skills heading'
  )
  expect(host.textContent).toContain('GitLab review')
  expect(host.textContent).not.toContain('Before you save')

  const textarea = host.querySelector<HTMLTextAreaElement>('textarea:not([aria-hidden])')!
  textarea.value = 'Cite sources.'
  textarea.dispatchEvent(new Event('input', { bubbles: true }))
  await until(() => host.textContent?.includes('Before you save') ?? false, 'preview shown')
  await until(() => button('Save profile')?.disabled === false, 'save enabled after preview')
  // The model reads as the picker names it, never as its raw id.
  expect(host.textContent).toContain('Claude Opus 5.5 · inherited')
  expect(host.textContent).not.toContain('claude-opus-5-5')
  expect(host.textContent).toContain('GitLab review (changed since turned on)')
  expect(host.textContent).toContain('Next turn in 2 chats. 1 running turn keeps its settings.')

  button('Save profile')!.click()
  await until(
    () => recordedTitles().includes('These settings changed elsewhere. Showing the latest.'),
    'conflict toast'
  )
  expect(saves[0]).toMatchObject({ expectedRevision: 3, previewDigest: 'digest-1' })
  await until(() => textarea.isConnected === false || reads === 2, 'reloaded')
  expect(reads).toBe(2)

  const reloaded = host.querySelector<HTMLTextAreaElement>('textarea:not([aria-hidden])')!
  await until(() => reloaded.value === 'Saved elsewhere', 'latest settings shown')
  reloaded.value = 'Short answers.'
  reloaded.dispatchEvent(new Event('input', { bubbles: true }))
  await until(() => button('Save profile')?.disabled === false, 'save enabled again')
  button('Save profile')!.click()
  await until(() => recordedTitles().includes("Ada's profile was saved"), 'saved toast')
  expect(saves[1]).toMatchObject({
    expectedRevision: 4,
    previewDigest: `digest-${previews.length}`,
    draft: { instructions: 'Short answers.', skillIds: ['s-review'] },
  })
})

test('the preview names what is inherited and what is missing', () => {
  const lines = effectiveLines({
    instructions: null,
    model: { source: 'agent', providerModel: 'opus', state: 'unavailable' },
    effort: { source: 'agent', level: 'high', state: 'ready' },
    runsOn: { source: 'default', kind: 'machine', machineId: 'm', name: 'Studio', state: 'ready' },
    skills: [
      { id: 'a', name: 'Notes', state: 'on' },
      { id: 'b', name: 'Review', state: 'missing' },
    ],
  })
  expect(lines).toEqual([
    { label: 'Model', value: 'Opus · not available', problem: true },
    { label: 'Effort', value: 'High', problem: false },
    { label: 'Runs on', value: 'Studio · inherited', problem: false },
    { label: 'Skills', value: 'Notes, Review (not installed)', problem: true },
  ])
})

test('the running count reads in the singular for one turn', () => {
  expect(affectedLine({ conversations: 1, running: 0 })).toBe('Next turn in 1 chat.')
  expect(affectedLine({ conversations: 2, running: 1 })).toBe(
    'Next turn in 2 chats. 1 running turn keeps its settings.'
  )
  expect(affectedLine({ conversations: 3, running: 2 })).toBe(
    'Next turn in 3 chats. 2 running turns keep their settings.'
  )
})
