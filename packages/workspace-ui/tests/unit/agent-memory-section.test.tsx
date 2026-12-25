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

  const forget = [...host.querySelectorAll('button[aria-label^="Forget: "]')].find((entry) =>
    entry.getAttribute('aria-label')?.startsWith('Forget: The launch')
  ) as HTMLButtonElement
  forget.click()
  await until(() => !host.textContent?.includes('The launch is on Friday'), 'forgotten fact')
  expect(entries.map((entry) => entry.text)).toEqual(['Prefers short answers'])
})

test('text typed while a fact is saved stays for the next one', async () => {
  const saved = Promise.withResolvers<ReturnType<typeof view>>()
  const texts: string[] = []
  const host = mount({
    ...service({ memory: [], proposals: [] }),
    save: (_agentId: string, text: string) => {
      texts.push(text)
      return saved.promise
    },
  })
  await until(() => button('Remember something') !== undefined, 'the section')
  button('Remember something')!.click()
  await until(() => host.querySelector('textarea') !== null, 'draft field')
  const typeFact = (text: string) => {
    host.querySelector('textarea')!.value = text
    host.querySelector('textarea')!.dispatchEvent(new Event('input', { bubbles: true }))
  }
  typeFact('Prefers short answers')
  await until(() => button('Remember')?.disabled === false, 'Remember enabled')
  button('Remember')!.click()
  await until(() => texts.length === 1, 'the save on its way')
  typeFact('Works in Lisbon')
  saved.resolve(
    view([{ id: 'm1', agentId: 'agent-ada', text: texts[0]!, createdAt: '2026-12-14' }])
  )
  await until(() => host.textContent?.includes('Prefers short answers') ?? false, 'new fact')
  expect(host.querySelector('textarea')?.value).toBe('Works in Lisbon')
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

const fact = (text: string, revision = 1): ApiAgentMemoryEntry => ({
  id: 'm1',
  agentId: 'agent-ada',
  text,
  createdAt: '2026-12-14',
  revision,
  status: 'active',
  source: { kind: 'user', available: true },
})
const type = (field: HTMLTextAreaElement, text: string) => {
  field.value = text
  field.dispatchEvent(new Event('input', { bubbles: true }))
}

test('memory that could not be read offers another try', async () => {
  let refuse = true
  const inner = service({ memory: [fact('Prefers short replies')], proposals: [] })
  const host = mount({
    ...inner,
    list: async () => {
      if (refuse) throw new Error('offline')
      return inner.list()
    },
  })
  await until(() => button('Try again') !== undefined, 'the retry')
  expect(host.querySelector('[aria-label="Loading memory"]')).toBeNull()
  refuse = false
  button('Try again')!.click()
  await until(() => host.textContent?.includes('Prefers short replies') ?? false, 'the fact')
})

const editFact = () =>
  document.querySelector<HTMLButtonElement>('button[aria-label^="Edit: "]') ?? undefined

test('an edit refused because the fact changed elsewhere can be saved on the next try', async () => {
  const state = { memory: [fact('Launch on Friday')], proposals: [] as ApiAgentMemoryEntry[] }
  const inner = service(state)
  const host = mount({
    ...inner,
    edit: async (agentId, entryId, text, revision) => {
      if (state.memory[0]!.revision !== revision)
        throw Object.assign(new Error('stale'), { code: 'memory_stale_revision', status: 409 })
      return inner.edit(agentId, entryId, text, revision)
    },
  })
  await until(() => editFact() !== undefined, 'the fact')
  // Another window edits it.
  state.memory = [fact('Launch on Monday', 2)]
  editFact()!.click()
  const field = () => host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Fact"]')
  await until(() => field() !== null, 'editor')
  type(field()!, 'Launch on Tuesday')
  await until(() => button('Save')?.disabled === false, 'Save enabled')
  button('Save')!.click()
  await until(() => recordedTitles().length > 0, 'refused')
  expect(recordedTitles()).toEqual(['This fact changed. Check the newer text, then save again.'])
  // The newer text shows beside what was typed, so a second Save never replaces it unseen.
  await until(() => host.textContent?.includes('Now: Launch on Monday') ?? false, 'newer text')
  await until(() => button('Save')?.disabled === false, 'Save enabled again')
  expect(field()!.value).toBe('Launch on Tuesday')
  button('Save')!.click()
  await until(() => field() === null, 'saved')
  expect(state.memory[0]!.text).toBe('Launch on Tuesday')
})

test('a fact typed while another is being saved is kept', async () => {
  const state = { memory: [] as ApiAgentMemoryEntry[], proposals: [] as ApiAgentMemoryEntry[] }
  const inner = service(state)
  let answer!: () => void
  const held = new Promise<void>((resolve) => (answer = resolve))
  const host = mount({
    ...inner,
    save: async (agentId: string, text: string) => {
      await held
      return inner.save(agentId, text)
    },
  })
  await until(() => button('Remember something')?.disabled === false, 'loaded')
  button('Remember something')!.click()
  await until(() => host.querySelector('textarea') !== null, 'draft field')
  type(host.querySelector('textarea')!, 'Prefers tea')
  await until(() => button('Remember')?.disabled === false, 'Remember enabled')
  button('Remember')!.click()
  await until(() => button('Remember')?.disabled === true, 'saving')
  type(host.querySelector('textarea')!, 'Lives in Lisbon')
  answer()
  await until(() => host.textContent?.includes('Prefers tea') ?? false, 'saved')
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(host.querySelector('textarea')?.value).toBe('Lives in Lisbon')
})

const proposed = (id: string, text: string, channelId: string): ApiAgentMemoryEntry =>
  ({
    id,
    agentId: 'agent-ada',
    text,
    createdAt: '2026-12-14T00:00:00.000Z',
    status: 'pending',
    revision: 1,
    source: { kind: 'conversation', channelId, available: true },
  }) as unknown as ApiAgentMemoryEntry

const mountCard = async (list: () => Promise<ReturnType<typeof view>>, channel = () => 'c1') => {
  const { AgentMemoryReviewCard } = await import('../../src/agent-memory-review-card')
  const reviewed: string[] = []
  const root = document.createElement('div')
  document.body.append(root)
  mounted.push(
    render(
      () => (
        <AgentMemoryReviewCard
          service={
            {
              list,
              review: async (_agentId: string, entryId: string) => {
                reviewed.push(entryId)
                throw new Error('AGENT_MEMORY_REVISION_CONFLICT')
              },
            } as never
          }
          agentId="agent-ada"
          agentName="Ada"
          channelId={channel()}
          refreshKey=""
        />
      ),
      root
    )
  )
  return reviewed
}

test('a proposal already reviewed on another device leaves the chat when its answer is refused', async () => {
  let proposals = [proposed('p1', 'Likes tea', 'c1')]
  const reviewed = await mountCard(async () => view([], proposals))
  await until(() => button('Save') !== undefined, 'the proposal')
  proposals = []
  button('Save')!.click()
  await until(() => button('Save') === undefined, 'the reviewed proposal to go')
  expect(reviewed).toEqual(['p1'])
})

test('another chat with the same Agent never shows this chat’s proposals', async () => {
  const { createSignal } = await import('solid-js')
  const [channel, setChannel] = createSignal('c1')
  let reads = 0
  await mountCard(
    () =>
      ++reads === 1
        ? Promise.resolve(view([], [proposed('p1', 'Likes tea', 'c1')]))
        : Promise.reject(new Error('offline')),
    channel
  )
  await until(() => document.body.textContent?.includes('Likes tea') === true, 'the proposal')
  setChannel('c2')
  await until(() => reads === 2, 'the read for the other chat')
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(document.body.textContent).not.toContain('Likes tea')
})
