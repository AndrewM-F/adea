import { describe, expect, test } from 'bun:test'
import { createRoot, createSignal, flush } from 'solid-js'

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

// Writes happen outside the root: Solid 2 forbids writing a signal from inside an owned scope.
function mount(initial: readonly ActivityRow[]) {
  const [source, setSource] = createSignal<readonly ActivityRow[]>(initial)
  const { rows, dispose } = createRoot((disposeRoot) => ({
    rows: createActivityRowList(source),
    dispose: disposeRoot,
  }))
  return { rows, dispose, update: (next: readonly ActivityRow[]) => (setSource(next), flush()) }
}

describe('createActivityRowList', () => {
  test('a re-read keeps each row by id and updates only what changed', () => {
    const { rows, update, dispose } = mount([row('a'), row('b')])
    const [firstA, firstB] = rows()
    update([row('a', { elapsedMs: 2_000 }), row('b', { state: 'awaiting_input', attention: true })])
    const [nextA, nextB] = rows()
    expect(nextA).toBe(firstA)
    expect(nextB).toBe(firstB)
    expect(nextA!.elapsedMs).toBe(2_000)
    expect(nextB!.state).toBe('awaiting_input')
    dispose()
  })

  test('order follows the source; removed rows go and new rows appear', () => {
    const { rows, update, dispose } = mount([row('a'), row('b')])
    const firstB = rows()[1]
    update([row('b'), row('c')])
    expect(rows().map((item) => item.id)).toEqual(['b', 'c'])
    expect(rows()[0]).toBe(firstB)
    update([])
    expect(rows()).toHaveLength(0)
    dispose()
  })
})
