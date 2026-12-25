/**
 * The card for what an Agent proposed to remember (#440) reads that Agent's memory when a turn's
 * state changes, and not on every poll of a running turn, which hands it an equal key each time.
 */
import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { AgentMemoryService } from '../../src/agent-memory-section'

GlobalRegistrator.register()

const { createSignal } = await import('solid-js')
const { render } = await import('@solidjs/web')
const { AgentMemoryReviewCard } = await import('../../src/agent-memory-review-card')

afterAll(async () => {
  await GlobalRegistrator.unregister()
})
const settle = async () => {
  for (let index = 0; index < 8; index += 1) await new Promise((resolve) => setTimeout(resolve, 0))
}

test('a poll that reports the same turn state reads no memory again', async () => {
  const [turn, setTurn] = createSignal({ intentId: 'one', state: 'running' })
  const read: string[] = []
  const service = {
    list: async (agentId: string) => {
      read.push(agentId)
      return { memory: [], proposals: [] }
    },
  } as unknown as AgentMemoryService
  const container = document.createElement('div')
  document.body.append(container)
  const dispose = render(
    () => (
      <AgentMemoryReviewCard
        service={service}
        agentId="octy"
        agentName="Octy"
        channelId="chat"
        refreshKey={`${turn().intentId}:${turn().state}`}
      />
    ),
    container
  )
  try {
    await settle()
    expect(read).toEqual(['octy'])
    for (let poll = 0; poll < 5; poll += 1) {
      setTurn({ intentId: 'one', state: 'running' })
      await settle()
    }
    expect(read).toEqual(['octy'])
    setTurn({ intentId: 'one', state: 'completed' })
    await settle()
    expect(read).toEqual(['octy', 'octy'])
  } finally {
    dispose()
  }
})
