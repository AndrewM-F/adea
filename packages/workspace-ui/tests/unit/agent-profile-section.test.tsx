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
    () =>
      recordedTitles().includes(
        'These settings changed elsewhere. Your changes are kept: check them, then save again.'
      ),
    'conflict toast'
  )
  expect(saves[0]).toMatchObject({ expectedRevision: 3, previewDigest: 'digest-1' })
  await until(() => textarea.isConnected === false || reads === 2, 'reloaded')
  expect(reads).toBe(2)

  const reloaded = host.querySelector<HTMLTextAreaElement>('textarea:not([aria-hidden])')!
  // What the person typed is still there, and can be saved over the latest.
  expect(reloaded.value).toBe('Cite sources.')
  await until(() => previews.length === 2, 'the kept text previewed again')
  expect(previews[1]).toMatchObject({ instructions: 'Cite sources.' })
  await until(() => button('Save profile')?.disabled === false, 'the kept text ready to save')
  reloaded.value = 'Short answers.'
  reloaded.dispatchEvent(new Event('input', { bubbles: true }))
  await until(() => previews.length === 3, 'the new text previewed')
  await until(() => button('Save profile')?.disabled === false, 'save enabled again')
  button('Save profile')!.click()
  await until(() => recordedTitles().includes("Ada's profile was saved"), 'saved toast')
  expect(saves[1]).toMatchObject({
    expectedRevision: 4,
    previewDigest: `digest-${previews.length}`,
    draft: { instructions: 'Short answers.', skillIds: ['s-review'] },
  })
})

test('Discard and Use new version leave the page, and focus goes to the settings beside them', async () => {
  const view = viewAt(1, null)
  const service = {
    read: async () => view,
    preview: async () => ({ ...view, previewDigest: 'digest' }),
    save: async () => view,
  }
  const host = document.createElement('div')
  document.body.append(host)
  mounted.push(render(() => <AgentProfileSection agent={agent} service={service} />, host))
  await until(() => button('Manage') !== undefined, 'the profile')
  button('Manage')!.click()
  await until(() => button('Use new version of GitLab review') !== undefined, 'the changed skill')
  button('Use new version of GitLab review')!.focus()
  button('Use new version of GitLab review')!.click()
  await until(
    () => document.activeElement?.getAttribute('aria-label') === 'GitLab review on for Ada',
    'focus on the skill’s switch'
  )
  await until(() => button('Discard') !== undefined, 'the preview')
  button('Discard')!.focus()
  button('Discard')!.click()
  await until(
    () => host.querySelector('section')!.contains(document.activeElement),
    'focus on the profile'
  )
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

/** A service over one saved view whose reads, previews and saves a test can hold or refuse. */
function profileService(patch: Partial<Parameters<typeof AgentProfileSection>[0]['service']> = {}) {
  let current = viewAt(1, null)
  return {
    read: async () => current,
    preview: async (_agentId: string, draft: ApiAgentProfileDraft) => ({
      revision: current.revision,
      settings: { ...current.settings, instructions: draft.instructions },
      effective: { ...current.effective, instructions: draft.instructions },
      affected: current.affected,
      previewDigest: `digest-${draft.instructions}`,
    }),
    save: async (_agentId: string, input: ApiAgentProfileSaveInput) =>
      (current = viewAt(current.revision + 1, input.draft.instructions)),
    ...patch,
  }
}
function mountSection(service: ReturnType<typeof profileService>) {
  const host = document.createElement('div')
  document.body.append(host)
  mounted.push(render(() => <AgentProfileSection agent={agent} service={service} />, host))
  const field = () => host.querySelector<HTMLTextAreaElement>('textarea:not([aria-hidden])')
  const type = (text: string) => {
    field()!.value = text
    field()!.dispatchEvent(new Event('input', { bubbles: true }))
  }
  return { host, field, type }
}

test('instructions typed while a save is in flight are kept', async () => {
  const inner = profileService()
  let answer!: () => void
  const held = new Promise<void>((resolve) => (answer = resolve))
  let saves = 0
  const view = mountSection({
    ...inner,
    save: async (agentId, input) => {
      if (++saves === 1) await held
      return inner.save(agentId, input)
    },
  })
  await until(() => view.field() !== null, 'loaded')
  view.type('Cite')
  await until(() => button('Save profile')?.disabled === false, 'previewed')
  button('Save profile')!.click()
  await until(() => saves === 1, 'saving')
  view.type('Cite sources.')
  answer()
  await until(() => recordedTitles().includes("Ada's profile was saved"), 'saved')
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(view.field()!.value).toBe('Cite sources.')
  // What was typed since is unsaved, and saves next over the new revision.
  await until(() => button('Save profile')?.disabled === false, 'previewed again')
  button('Save profile')!.click()
  await until(() => button('Save profile') === undefined, 'saved again')
  expect(view.field()!.value).toBe('Cite sources.')
})

test('a profile that could not be read offers another try', async () => {
  let refuse = true
  const inner = profileService()
  const view = mountSection({
    ...inner,
    read: async () => {
      if (refuse) throw new Error('offline')
      return inner.read()
    },
  })
  await until(() => button('Try again') !== undefined, 'the retry')
  expect(view.host.querySelector('[aria-label="Loading profile"]')).toBeNull()
  refuse = false
  button('Try again')!.focus()
  button('Try again')!.click()
  await until(() => view.field() !== null, 'loaded')
  await until(() => view.host.contains(document.activeElement), 'focus in the profile')
})

test('a preview that failed can be run again, so the draft can still be saved', async () => {
  let refuse = true
  const inner = profileService()
  const view = mountSection({
    ...inner,
    preview: async (agentId, draft) => {
      if (refuse) throw new Error('offline')
      return inner.preview(agentId, draft)
    },
  })
  await until(() => view.field() !== null, 'loaded')
  view.type('Cite sources.')
  await until(() => button('Try again') !== undefined, 'the retry')
  expect(view.host.querySelector('[aria-label="Checking these settings"]')).toBeNull()
  refuse = false
  button('Try again')!.focus()
  button('Try again')!.click()
  await until(() => button('Save profile')?.disabled === false, 'previewed')
  await until(() => document.activeElement === button('Save profile'), 'focus on Save')
  expect(view.field()!.value).toBe('Cite sources.')
})

test('a skill that was uninstalled can still be turned off', async () => {
  const view = viewAt(3, null)
  const removed = { id: 's-old', name: 'Old skill', digest: 'digest-old' }
  const drafts: ApiAgentProfileDraft[] = []
  const service = {
    read: async () => ({
      ...view,
      settings: { ...view.settings, skills: [...view.settings.skills, removed] },
      effective: {
        ...view.effective,
        skills: [...view.effective.skills, { ...removed, state: 'missing' as const }],
      },
    }),
    preview: async (_agentId: string, draft: ApiAgentProfileDraft) => {
      drafts.push(draft)
      throw new Error('not needed')
    },
    save: async () => view,
  }
  const host = document.createElement('div')
  document.body.append(host)
  mounted.push(render(() => <AgentProfileSection agent={agent} service={service} />, host))
  await until(() => button('Manage') !== undefined, 'the skills')
  button('Manage')!.click()
  const toggle = () => host.querySelector<HTMLInputElement>('[aria-label="Old skill on for Ada"]')
  await until(() => toggle() !== null, 'its switch')
  expect(host.textContent).toContain('Not installed')
  toggle()!.click()
  await until(() => drafts.length === 1, 'the preview')
  expect(drafts[0]!.skillIds).toEqual(['s-review'])
  // Still listed, so it can be put back before the save.
  expect(toggle()).not.toBeNull()
})

const last = () => document.querySelector<HTMLInputElement>('[aria-label="Skill 24 on for Ada"]')

test('one skill too many is refused in words, and the rest can still be saved', async () => {
  const skills = Array.from({ length: 25 }, (_, index) => ({
    id: `s-${index}`,
    name: `Skill ${index}`,
    state: 'ready' as const,
  }))
  const start = viewAt(1, null)
  const previews: ApiAgentProfileDraft[] = []
  const inner = profileService()
  mountSection({
    ...inner,
    read: async () => ({
      ...start,
      settings: {
        ...start.settings,
        skills: skills.slice(0, 24).map(({ id, name }) => ({ id, name, digest: 'd' })),
      },
      options: { ...start.options, skills },
    }),
    preview: async (agentId, draft) => {
      previews.push(draft)
      // What the host does with more than it keeps.
      if (draft.skillIds.length > 24) throw new Error('invalid_request')
      return inner.preview(agentId, draft)
    },
  })
  await until(() => button('Manage') !== undefined, 'the skills')
  button('Manage')!.click()
  await until(() => last() !== null, 'the list')
  last()!.click()
  await until(() => recordedTitles().length > 0, 'the refusal')
  expect(recordedTitles()).toEqual(['Ada can have up to 24 skills on.'])
  expect(last()!.checked).toBe(false)
  expect(previews).toEqual([])
  // With one off there is room for it.
  document.querySelector<HTMLInputElement>('[aria-label="Skill 0 on for Ada"]')!.click()
  await until(() => last()?.checked === false, 'still off')
  last()!.click()
  await until(() => previews.at(-1)?.skillIds.includes('s-24') ?? false, 'previewed')
  expect(previews.at(-1)!.skillIds).toHaveLength(24)
})
