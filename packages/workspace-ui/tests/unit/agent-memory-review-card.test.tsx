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
