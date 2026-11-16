import { describe, expect, test } from 'bun:test'
import { createRoot, createSignal } from 'solid-js'

import type { ActivityRow } from '../src/resources/activity-model'
import { createActivityRowList } from '../src/resources/activity-rows'

const row = (id: string, patch: Partial<ActivityRow> = {}): ActivityRow => ({
  id,
  runtimeSessionId: 'session-1',
  agent: 'Agent',
  state: 'working',
  attention: false,
  running: true,
  elapsedMs: 1_000,
  ...patch,
})

describe('createActivityRowList', () => {
  test('a re-read keeps each row by id and updates only what changed', () => {
    createRoot((dispose) => {
      const [source, setSource] = createSignal<readonly ActivityRow[]>([row('a'), row('b')])
      const rows = createActivityRowList(source)
      const [firstA, firstB] = rows()
      setSource([
        row('a', { elapsedMs: 2_000 }),
        row('b', { state: 'awaiting_input', attention: true }),
      ])
      const [nextA, nextB] = rows()
      expect(nextA).toBe(firstA)
      expect(nextB).toBe(firstB)
      expect(nextA!.elapsedMs).toBe(2_000)
      expect(nextB!.state).toBe('awaiting_input')
      dispose()
    })
  })

  test('order follows the source; removed rows go and new rows appear', () => {
    createRoot((dispose) => {
      const [source, setSource] = createSignal<readonly ActivityRow[]>([row('a'), row('b')])
      const rows = createActivityRowList(source)
      const firstB = rows()[1]
      setSource([row('b'), row('c')])
      expect(rows().map((item) => item.id)).toEqual(['b', 'c'])
      expect(rows()[0]).toBe(firstB)
      setSource([])
      expect(rows()).toHaveLength(0)
      dispose()
    })
  })
})
