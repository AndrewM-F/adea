// Home's reads laid over what is shown: a source that could not be read keeps what it had.
import { describe, expect, test } from 'bun:test'
import type { HomeDevSnapshot } from '@adea-ai/dev-view/home-sources'
import { mergeHomeDev, readAgentProposals } from '../src/lib/home-data'

const dev: HomeDevSnapshot = {
  running: [{ id: 's1', title: 'Usage store refactor', status: 'Working' }],
  attention: [
    { id: 'session:s2', who: 'Claude Code', title: 'Fix', runtimeSessionId: 's2', projectId: 'p1' },
  ],
  pullRequests: { state: 'disconnected', provider: 'gitlab' },
  targets: new Map([
    ['s1', { kind: 'session', runtimeSessionId: 's1', projectId: 'p1' }],
    ['s2', { kind: 'session', runtimeSessionId: 's2', projectId: 'p1' }],
    ['gl:a!1', { kind: 'url', url: 'https://gitlab.com/a/-/merge_requests/1' }],
  ]),
}

describe('reading the sessions again', () => {
  // A read whose sessions could not be listed names none of them, not an empty list.
  const failed: HomeDevSnapshot = { targets: new Map() }

  test('a read that failed keeps what was shown, open or closed', () => {
    for (const attentionOnly of [false, true]) {
      const kept = mergeHomeDev(dev, failed, attentionOnly)
      expect(kept.attention).toBe(dev.attention)
      expect(kept.running).toBe(dev.running)
      expect(kept.pullRequests).toBe(dev.pullRequests)
      expect(kept.targets.get('s2')).toEqual(dev.targets.get('s2')!)
    }
  })

  test('a read that found nothing waiting clears Needs you', () => {
    const read: HomeDevSnapshot = { running: [], attention: [], targets: new Map() }
    expect(mergeHomeDev(dev, read, true)).toMatchObject({ attention: [], running: dev.running })
    expect(mergeHomeDev(dev, read, false)).toMatchObject({ attention: [], running: [] })
    expect(mergeHomeDev(undefined, read, true)).toBe(read)
  })
})

const fact = (id: string) => ({ id, text: `Fact ${id}`, revision: 1 })

test('an Agent whose memory read failed keeps what it last proposed; the others are read', async () => {
  const failing = new Set<string>()
  const lists: Record<string, ReturnType<typeof fact>[]> = { a: [fact('m1')], b: [fact('m2')] }
  const client = {
    listAgentMemory: async (_workspaceId: string, agentId: string) => {
      if (failing.has(agentId)) throw new Error('offline')
      return { proposals: lists[agentId] }
    },
  } as never
  const agents = [
    { id: 'a', name: 'Octy' },
    { id: 'b', name: 'Remy' },
  ]
  const first = await readAgentProposals(client, 'w1', agents, () => [])
  expect(first.map(({ agentName, entry }) => [agentName, entry.id])).toEqual([
    ['Octy', 'm1'],
    ['Remy', 'm2'],
  ])
  failing.add('a')
  lists.b = []
  const second = await readAgentProposals(client, 'w1', agents, () => first)
  expect(second.map(({ entry }) => entry.id)).toEqual(['m1'])
})
