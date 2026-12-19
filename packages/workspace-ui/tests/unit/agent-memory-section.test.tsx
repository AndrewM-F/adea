/**
 * An Agent's memory in its Customize dialog (#440): facts are listed with where each came from, a
 * new fact is saved once per draft (a retry reuses its key), Forget removes one fact, a proposal is
 * saved (as edited) or rejected at the revision shown, and Reset asks first and names its scope.
 */
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { ApiAgentMemoryEntry, ApiAgentMemoryReview } from '@adea-ai/api-client'
import type { AgentSummary } from '@adea-ai/types'

GlobalRegistrator.register()

const { recordedTitles, clearRecordedToasts } = await import('./toast-recorder')
const { render } = await import('@solidjs/web')
const { AgentMemorySection } = await import('../../src/agent-memory-section')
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

const agent = {
  id: 'agent-ada',
  name: 'Ada',
  keepsMemory: true,
} as AgentSummary

const button = (label: string) =>
  [...document.querySelectorAll('button')].find(
    (candidate) =>
      candidate.textContent?.trim() === label || candidate.getAttribute('aria-label') === label
  )

const view = (memory: ApiAgentMemoryEntry[], proposals: ApiAgentMemoryEntry[] = []) => ({
  memory,
  proposals,
})

function service(state: { memory: ApiAgentMemoryEntry[]; proposals: ApiAgentMemoryEntry[] }) {
  const calls: string[] = []
  return {
    calls,
    list: async () => view(state.memory, state.proposals),
    save: async (_agentId: string, text: string) => {
      state.memory = [
        ...state.memory,
        { id: `m${state.memory.length + 9}`, agentId: 'agent-ada', text, createdAt: '2026-12-14' },
      ]
      return view(state.memory, state.proposals)
    },
    forget: async (_agentId: string, entryId: string) => {
      state.memory = state.memory.filter((entry) => entry.id !== entryId)
      return view(state.memory, state.proposals)
    },
    edit: async (_agentId: string, entryId: string, text: string, revision: number) => {
      calls.push(`edit:${entryId}:${revision}:${text}`)
      state.memory = state.memory.map((entry) =>
        entry.id === entryId ? { ...entry, text, revision: revision + 1 } : entry
      )
      return view(state.memory, state.proposals)
    },
    review: async (_agentId: string, entryId: string, review: ApiAgentMemoryReview) => {
      calls.push(`${review.decision}:${entryId}:${review.expectedRevision}:${review.text ?? ''}`)
      const proposal = state.proposals.find((entry) => entry.id === entryId)!
      state.proposals = state.proposals.filter((entry) => entry.id !== entryId)
      if (review.decision === 'accept')
        state.memory = [
          ...state.memory,
          { ...proposal, text: review.text ?? proposal.text, status: 'active' },
        ]
      return view(state.memory, state.proposals)
    },
    reset: async (agentId: string) => {
      calls.push(`reset:${agentId}`)
      state.memory = []
      state.proposals = []
      return view([], [])
    },
  }
}

function mount(memory: ReturnType<typeof service>) {
  const host = document.createElement('div')
  document.body.append(host)
  mounted.push(render(() => <AgentMemorySection agent={agent} service={memory} />, host))
  return host
}

test('lists, saves and forgets an Agent’s facts, once per draft', async () => {
  let entries: ApiAgentMemoryEntry[] = [
    { id: 'm1', agentId: 'agent-ada', text: 'The launch is on Friday', createdAt: '2026-12-14' },
  ]
  const keys: string[] = []
  let failNextSave = true
  const memory = {
    ...service({ memory: [], proposals: [] }),
    list: async () => view(entries),
    save: async (_agentId: string, text: string, requestId: string) => {
      keys.push(requestId)
      if (failNextSave) {
        failNextSave = false
        throw new Error('offline')
      }
      entries = [...entries, { id: 'm2', agentId: 'agent-ada', text, createdAt: '2026-12-14' }]
      return view(entries)
    },
    forget: async (_agentId: string, entryId: string) => {
      entries = entries.filter((entry) => entry.id !== entryId)
      return view(entries)
    },
  }
  const host = mount(memory)

  await until(() => host.textContent?.includes('The launch is on Friday') ?? false, 'saved fact')
  // A fact from an older host has no recorded source, and says so.
  expect(host.textContent).toContain('Source not recorded')

  button('Remember something')!.click()
  await until(() => host.querySelector('textarea') !== null, 'draft field')
  const textarea = host.querySelector('textarea')!
  textarea.value = 'Prefers short answers'
  textarea.dispatchEvent(new Event('input', { bubbles: true }))
  await until(() => button('Remember')?.disabled === false, 'Remember enabled')
  button('Remember')!.click()
  await until(
    () => recordedTitles().includes('Memory could not be updated. Try again.'),
    'save error toast'
  )
  expect(host.textContent).not.toContain('could not be updated')
  button('Remember')!.click()
  await until(() => host.textContent?.includes('Prefers short answers') ?? false, 'new fact')
  expect(keys).toHaveLength(2)
  expect(keys[0]).toBe(keys[1])
  expect(host.querySelector('textarea')).toBeNull()

  const forget = [...host.querySelectorAll('button[aria-label="Forget"]')][0] as HTMLButtonElement
  forget.click()
  await until(() => !host.textContent?.includes('The launch is on Friday'), 'forgotten fact')
  expect(entries.map((entry) => entry.text)).toEqual(['Prefers short answers'])
})

test('shows where each fact came from, and when its source no longer opens', async () => {
  const today = new Date().toISOString()
  const host = mount(
    service({
      memory: [
        {
          id: 'm1',
          agentId: 'agent-ada',
          text: 'Prefers short replies',
          createdAt: '2026-11-30T12:00:00.000Z',
          revision: 1,
          status: 'active',
          source: { kind: 'user', available: true },
        },
        {
          id: 'm2',
          agentId: 'agent-ada',
          text: 'Andrew owns the GitLab group',
          createdAt: today,
          revision: 1,
          status: 'active',
          source: { kind: 'conversation', available: false },
        },
      ],
      proposals: [
        {
          id: 'p1',
          agentId: 'agent-ada',
          text: 'Design reviews are on Fridays',
          createdAt: today,
          revision: 1,
          status: 'pending',
          source: { kind: 'task', available: true, taskId: 't1', title: 'Review the wireframes' },
        },
      ],
    })
  )
  await until(() => host.textContent?.includes('Waiting for your review') ?? false, 'review list')
  expect(host.textContent).toContain('From task Review the wireframes · today')
  expect(host.textContent).toContain('What Ada knows')
  expect(host.textContent).toContain('You told Ada · Nov 30')
  expect(host.textContent).toContain('Source no longer available · today')
})

test('reviews a proposal: edit then save applies the edited text at the revision shown', async () => {
  const state = {
    memory: [] as ApiAgentMemoryEntry[],
    proposals: [
      {
        id: 'p1',
        agentId: 'agent-ada',
        text: 'Reviews on Friday',
        createdAt: '2026-12-14',
        revision: 1,
        status: 'pending' as const,
        source: { kind: 'conversation' as const, available: true, title: 'Planning' },
      },
      {
        id: 'p2',
        agentId: 'agent-ada',
        text: 'Wrong guess',
        createdAt: '2026-12-14',
        revision: 3,
        status: 'pending' as const,
        source: { kind: 'conversation' as const, available: true, title: 'Planning' },
      },
    ],
  }
  const memory = service(state)
  const host = mount(memory)
  await until(() => host.textContent?.includes('Wrong guess') ?? false, 'proposals')

  // Reject: the proposal is gone and never became a fact.
  const rows = () => [...host.querySelectorAll('[role="listitem"]')]
  const rowOf = (text: string) => rows().find((row) => row.textContent?.includes(text))!
  const inRow = (text: string, label: string) =>
    [...rowOf(text).querySelectorAll('button')].find(
      (candidate) => candidate.textContent?.trim() === label
    ) as HTMLButtonElement
  inRow('Wrong guess', 'Reject').click()
  await until(() => !host.textContent?.includes('Wrong guess'), 'rejected')
  expect(state.memory).toEqual([])

  inRow('Reviews on Friday', 'Edit').click()
  await until(() => host.querySelector('textarea[aria-label="Fact"]') !== null, 'editor')
  const field = host.querySelector('textarea[aria-label="Fact"]') as HTMLTextAreaElement
  field.value = 'Design reviews are on Fridays at 2 PM'
  field.dispatchEvent(new Event('input', { bubbles: true }))
  await until(() => button('Save')?.disabled === false, 'Save enabled')
  button('Save')!.click()
  await until(() => !host.textContent?.includes('Waiting for your review'), 'saved')
  expect(memory.calls).toEqual([
    'reject:p2:3:',
    'accept:p1:1:Design reviews are on Fridays at 2 PM',
  ])
  expect(state.memory.map((entry) => entry.text)).toEqual(['Design reviews are on Fridays at 2 PM'])
})

test('Reset memory asks first, states its scope, and confirms with a toast', async () => {
  const memory = service({
    memory: [
      {
        id: 'm1',
        agentId: 'agent-ada',
        text: 'Prefers short replies',
        createdAt: '2026-12-14',
        revision: 1,
        status: 'active',
        source: { kind: 'user', available: true },
      },
    ],
    proposals: [],
  })
  const host = mount(memory)
  await until(() => button('Reset memory…') !== undefined, 'reset button')
  button('Reset memory…')!.click()
  await until(
    () => document.body.textContent?.includes('Ada forgets 1 fact, in all of its chats') ?? false,
    'reset confirmation'
  )
  expect(document.body.textContent).toContain('Other agents keep their memory.')
  expect(memory.calls).toEqual([])
  button('Reset memory')!.click()
  await until(() => recordedTitles().includes("Ada's memory was reset"), 'reset toast')
  expect(memory.calls).toEqual(['reset:agent-ada'])
  expect(host.textContent).not.toContain('Prefers short replies')
})
