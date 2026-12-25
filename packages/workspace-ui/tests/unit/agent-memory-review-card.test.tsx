// What an Agent proposed to remember, as a card in the chat it proposed it in: another topic with the
// same Agent never shows it, an older read never brings back what was decided, and a proposal decided
// elsewhere leaves the card instead of being refused forever.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { ApiAgentMemoryEntry } from '@adea-ai/api-client'

GlobalRegistrator.register()

const { createSignal } = await import('solid-js')
const { recordedTitles, clearRecordedToasts } = await import('./toast-recorder')
const { render } = await import('@solidjs/web')
const { AgentMemoryReviewCard } = await import('../../src/agent-memory-review-card')
const { agentMemoryDecided, agentMemoryDecisions, agentMemoryService } =
  await import('../../src/agent-memory-service')
const { promisesSettled, until } = await import('./until')
type Service = import('../../src/agent-memory-section').AgentMemoryService
type View = import('../../src/agent-memory-section').AgentMemoryView

const mounted: (() => void)[] = []
afterEach(() => {
  for (const dispose of mounted.splice(0)) dispose()
  document.body.innerHTML = ''
  clearRecordedToasts()
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const proposal = (id: string, text: string, channelId: string): ApiAgentMemoryEntry => ({
  id,
  agentId: 'agent-ada',
  text,
  createdAt: '2026-12-14',
  revision: 1,
  status: 'pending',
  source: { kind: 'conversation', available: true, channelId },
})
const refuse = async () => {
  throw new Error('not used')
}

function mount(service: Partial<Service>) {
  const [channelId, setChannelId] = createSignal('topic-1')
  const [turn, setTurn] = createSignal({ intentId: 'one', state: 'running' })
  const host = document.createElement('div')
  document.body.append(host)
  mounted.push(
    render(
      () => (
        <AgentMemoryReviewCard
          service={{
            list: refuse,
            save: refuse,
            forget: refuse,
            edit: refuse,
            review: refuse,
            reset: refuse,
            ...service,
          }}
          agentId="agent-ada"
          agentName="Ada"
          channelId={channelId()}
          refreshKey={`${turn().intentId}:${turn().state}`}
        />
      ),
      host
    )
  )
  const button = (label: string) =>
    [...host.querySelectorAll('button')].find((item) => item.textContent?.trim() === label)
  return { host, button, setChannelId, setTurn }
}

test('another topic with the same Agent does not show this topic’s proposals', async () => {
  let reads = 0
  const view = mount({
    list: () => {
      reads += 1
      return reads === 1
        ? Promise.resolve({ memory: [], proposals: [proposal('p1', 'Tea, not coffee', 'topic-1')] })
        : Promise.reject(new Error('offline'))
    },
  })
  await until(() => view.host.textContent!.includes('Tea, not coffee'), 'the proposal')
  view.setChannelId('topic-2')
  await until(() => reads === 2, 'the second read')
  await promisesSettled()
  expect(view.host.textContent).not.toContain('Tea, not coffee')
})

test('a read asked for before a decision does not bring the proposal back', async () => {
  const before = { memory: [], proposals: [proposal('p1', 'Tea, not coffee', 'topic-1')] }
  let answerLate!: (view: View) => void
  let reads = 0
  const view = mount({
    list: () => {
      reads += 1
      return reads === 1
        ? Promise.resolve(before)
        : new Promise<View>((resolve) => (answerLate = resolve))
    },
    review: async () => ({ memory: [], proposals: [] }),
  })
  await until(() => view.host.textContent!.includes('Tea, not coffee'), 'the proposal')
  view.setTurn({ intentId: 'one', state: 'completed' })
  await until(() => reads === 2, 'the second read')
  view.button('Reject')!.click()
  await until(() => !view.host.textContent!.includes('Tea, not coffee'), 'rejected')
  answerLate(before)
  await promisesSettled()
  expect(view.host.textContent).not.toContain('Tea, not coffee')
})

test('a proposal decided elsewhere leaves the card once it is refused', async () => {
  let proposals = [proposal('p1', 'Tea, not coffee', 'topic-1')]
  const view = mount({
    list: async () => ({ memory: [], proposals }),
    review: async () => {
      throw Object.assign(new Error('stale'), { status: 409 })
    },
  })
  await until(() => view.button('Save') !== undefined, 'the proposal')
  proposals = []
  view.button('Save')!.click()
  await until(() => recordedTitles().length > 0, 'the failure')
  await promisesSettled()
  expect(view.host.textContent).not.toContain('Tea, not coffee')
})

test('a poll that reports the same turn state reads no memory again', async () => {
  let reads = 0
  const view = mount({
    list: async () => {
      reads += 1
      return { memory: [], proposals: [] }
    },
  })
  await promisesSettled()
  expect(reads).toBe(1)
  view.setTurn({ intentId: 'one', state: 'running' })
  await promisesSettled()
  expect(reads).toBe(1)
  view.setTurn({ intentId: 'one', state: 'completed' })
  await promisesSettled()
  expect(reads).toBe(2)
})

test('deciding a proposal moves on to the next, then to the message field', async () => {
  let proposals = [
    proposal('p1', 'Tea, not coffee', 'topic-1'),
    proposal('p2', 'Ships on Friday', 'topic-1'),
  ]
  const field = document.createElement('textarea')
  field.id = 'composer-topic-1'
  document.body.append(field)
  const view = mount({
    list: async () => ({ memory: [], proposals }),
    review: async (_agent, id) => {
      proposals = proposals.filter((entry) => entry.id !== id)
      return { memory: [], proposals }
    },
  })
  const named = (name: string) =>
    view.host.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`)
  await until(() => named('Save: Tea, not coffee') !== null, 'buttons that say what they save')
  const save = named('Save: Tea, not coffee')!
  save.focus()
  save.click()
  await until(() => document.activeElement === named('Reject: Ships on Friday'), 'the next one')
  named('Reject: Ships on Friday')!.click()
  await until(() => document.activeElement === field, 'the message field')
})

const fact = (id: string, text: string) => ({
  id,
  text,
  status: 'pending',
  revision: 1,
  source: { channelId: 'chat' },
})
const mountCard = (service: object, refreshKey: () => string) => {
  const container = document.createElement('div')
  document.body.append(container)
  const dispose = render(
    () => (
      <AgentMemoryReviewCard
        service={service as AgentMemoryService}
        agentId="octy"
        agentName="Octy"
        channelId="chat"
        refreshKey={refreshKey()}
      />
    ),
    container
  )
  const buttons = (label: string) =>
    [...container.querySelectorAll('button')].filter((item) => item.textContent === label)
  return { container, buttons, dispose }
}

test('a read sent before an answer does not bring the answered fact back', async () => {
  const [key, setKey] = createSignal('running')
  let late!: () => void
  let reads = 0
  const view = mountCard(
    {
      list: () => {
        reads += 1
        const both = { memory: [], proposals: [fact('a', 'Likes tea'), fact('b', 'Lives in Oslo')] }
        return reads === 1
          ? Promise.resolve(both)
          : new Promise((resolve) => (late = () => resolve(both)))
      },
      review: async () => ({ memory: [], proposals: [fact('b', 'Lives in Oslo')] }),
    },
    key
  )
  try {
    await promisesSettled()
    setKey('completed')
    await promisesSettled()
    view.buttons('Save')[0]!.click()
    await promisesSettled()
    expect(view.container.textContent).not.toContain('Likes tea')
    late()
    await promisesSettled()
    expect(view.container.textContent).not.toContain('Likes tea')
    expect(view.container.textContent).toContain('Lives in Oslo')
  } finally {
    view.dispose()
  }
})

test('a fact answered in another window leaves the card when answering it here fails', async () => {
  let waiting = [fact('a', 'Likes tea')]
  const view = mountCard(
    {
      list: async () => ({ memory: [], proposals: waiting }),
      review: async () => {
        throw new Error('revision conflict')
      },
    },
    () => 'completed'
  )
  try {
    await promisesSettled()
    waiting = []
    view.buttons('Save')[0]!.click()
    await promisesSettled()
    expect(view.container.textContent).not.toContain('Likes tea')
  } finally {
    view.dispose()
  }
})

test('a new fact keeps the focus on the one being answered', async () => {
  const [key, setKey] = createSignal('running')
  let waiting = [fact('b', 'Lives in Oslo')]
  const view = mountCard(
    {
      list: async () => ({ memory: [], proposals: waiting.map((entry) => ({ ...entry })) }),
    },
    key
  )
  try {
    await promisesSettled()
    const reject = view.buttons('Reject')[0]!
    reject.focus()
    waiting = [fact('a', 'Likes tea'), ...waiting]
    setKey('completed')
    await promisesSettled()
    expect(view.buttons('Reject')).toHaveLength(2)
    expect(document.activeElement === reject).toBe(true)
  } finally {
    view.dispose()
  }
})

test('a double click on Save keeps one fact, not the next that moves under it', async () => {
  let waiting = [fact('a', 'Likes tea'), fact('b', 'Lives in Oslo')]
  const reviewed: string[] = []
  const view = mountCard(
    {
      list: async () => ({ memory: [], proposals: waiting }),
      review: async (_agent: string, id: string) => {
        reviewed.push(id)
        waiting = waiting.filter((entry) => entry.id !== id)
        return { memory: [], proposals: waiting }
      },
    },
    () => 'completed'
  )
  try {
    await promisesSettled()
    for (const detail of [1, 2]) {
      view.buttons('Save')[0]!.dispatchEvent(new MouseEvent('click', { bubbles: true, detail }))
      await promisesSettled()
    }
    expect(reviewed).toEqual(['a'])
  } finally {
    view.dispose()
  }
})

test('a proposal decided in Needs you leaves the card at once, and one decided here is told', async () => {
  let kept = [proposal('p1', 'Tea, not coffee', 'topic-1'), proposal('p2', 'Metric', 'topic-1')]
  const client = {
    listAgentMemory: async () => ({ memory: [], proposals: kept }),
    reviewAgentMemory: async (_workspace: string, _agent: string, id: string) => {
      kept = kept.filter((entry) => entry.id !== id)
      return { memory: [], proposals: kept }
    },
  }
  const view = mount(agentMemoryService(client as never, () => 'w1'))
  await until(() => view.host.textContent!.includes('Tea, not coffee'), 'the proposals')
  // Needs you sends its answer with the client itself.
  await client.reviewAgentMemory('w1', 'agent-ada', 'p1')
  agentMemoryDecided()
  await until(() => !view.host.textContent!.includes('Tea, not coffee'), 'the decided one to go')
  expect(view.host.textContent).toContain('Metric')

  const before = agentMemoryDecisions()
  view.button('Save')!.click()
  await until(() => !view.host.textContent!.includes('Metric'), 'the other one to go')
  expect(agentMemoryDecisions()).toBeGreaterThan(before)
})
