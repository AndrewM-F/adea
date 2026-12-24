// Session history's earlier generations (adea#488): stopping an agent, or starting it again, moves
// its session to a new generation, and the prompts before that belong to the one it left.
import { describe, expect, test } from 'bun:test'
import type { RuntimeEvent } from '@adea-ai/types/dev-runtime'

import { EARLIER_GENERATIONS_MAX, withEarlierPrompts } from '../src/history/all-sessions-scan'

const eventOf = (generation: number, kind: RuntimeEvent['kind'] = 'turn.user_input') =>
  ({ eventId: `${kind}-${generation}`, seq: '1', generation, kind }) as RuntimeEvent
const windowOf = (events: RuntimeEvent[]) => ({ events, bounded: false, confirmed: true })
const earlierReader = (held: Record<number, RuntimeEvent[]>, bounded = false) => {
  const reads: number[] = []
  return {
    reads,
    read: async (generation: number) => {
      reads.push(generation)
      return { events: held[generation] ?? [], bounded }
    },
  }
}

describe('withEarlierPrompts', () => {
  const end = eventOf(4, 'run.cancelled')
  const prompt = eventOf(2)

  test('reads back to the newest earlier generation that holds a prompt, and no further', async () => {
    const { read, reads } = earlierReader({ 1: [eventOf(1)], 2: [prompt], 3: [] })
    const result = await withEarlierPrompts(windowOf([end]), 4, read)
    expect(reads).toEqual([3, 2])
    expect(result).toEqual({ events: [prompt, end], bounded: false, confirmed: true })
  })

  test('reads nothing earlier when the window has a prompt, or could not be read', async () => {
    const { read, reads } = earlierReader({})
    const held = windowOf([eventOf(4)])
    expect(await withEarlierPrompts(held, 4, read)).toBe(held)
    expect(await withEarlierPrompts(undefined, 4, read)).toBeUndefined()
    expect(reads).toEqual([])
  })

  test('says so when the earlier generation was cut short, and gives up after a few', async () => {
    const cut = earlierReader({ 3: [prompt] }, true)
    expect((await withEarlierPrompts(windowOf([]), 4, cut.read))?.bounded).toBe(true)
    const none = earlierReader({})
    await withEarlierPrompts(windowOf([]), 40, none.read)
    expect(none.reads).toHaveLength(EARLIER_GENERATIONS_MAX)
  })

  test('an older host that refuses an earlier generation leaves the window as it is', async () => {
    let reads = 0
    const result = await withEarlierPrompts(windowOf([end]), 4, async () => {
      reads += 1
      throw new Error('refused')
    })
    expect([result, reads]).toEqual([windowOf([end]), 1])
  })
})
