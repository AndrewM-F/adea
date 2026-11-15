import { describe, expect, test } from 'bun:test'
import type { PaneNode } from '@adea-ai/types/dev-runtime'

import {
  MAX_DEV_TABS,
  addTab,
  closeTab,
  initialTabSet,
  neighborTabId,
  parseTabSet,
  selectTab,
  summarizeTab,
  type DevTabSet,
} from '../src/layout/tabs'

const terminal = (id: string, resourceId?: string): PaneNode => ({
  kind: 'leaf',
  id,
  pane: 'terminal',
  ...(resourceId ? { resourceId } : {}),
})
const split = (first: PaneNode, second: PaneNode): PaneNode => ({
  kind: 'split',
  id: 'split-1',
  direction: 'row',
  ratio: 0.5,
  children: [first, second],
})

describe('Dev tabs', () => {
  test('a new tab opens after the showing one and keeps that one’s layout', () => {
    const first = split(terminal('a', 't1'), terminal('b', 't2'))
    const set = addTab(initialTabSet(), { center: first, focusTargetId: 'b' })
    expect(set.activeId).toBe('tab-2')
    expect(set.tabs).toEqual([{ id: 'tab-1', center: first, focusTargetId: 'b' }, { id: 'tab-2' }])
  })

  test('showing a tab hands back its layout and stows the one on screen', () => {
    const first = terminal('a', 't1')
    const second = terminal('c', 't3')
    const two = addTab(initialTabSet(), { center: first })
    const change = selectTab(two, 'tab-1', { center: second, focusTargetId: 'c' })
    expect(change?.show).toEqual({ center: first })
    expect(change?.set).toEqual({
      activeId: 'tab-1',
      tabs: [{ id: 'tab-1' }, { id: 'tab-2', center: second, focusTargetId: 'c' }],
    })
    expect(selectTab(two, 'tab-2', { center: second })).toBeUndefined()
    expect(selectTab(two, 'nope', { center: second })).toBeUndefined()
  })

  test('closing the showing tab shows its neighbor; the last tab never closes', () => {
    const first = terminal('a', 't1')
    const second = terminal('c', 't3')
    const two = addTab(initialTabSet(), { center: first })
    const closed = closeTab(two, 'tab-2', { center: second })
    expect(closed).toEqual({
      set: { activeId: 'tab-1', tabs: [{ id: 'tab-1' }] },
      closed: second,
      show: { center: first },
    })
    expect(closeTab(closed!.set, 'tab-1', { center: first })).toBeUndefined()
  })

  test('closing a tab that is not showing leaves the screen alone', () => {
    const first = terminal('a', 't1')
    const two = addTab(initialTabSet(), { center: first })
    const closed = closeTab(two, 'tab-1', { center: terminal('c') })
    expect(closed?.show).toBeUndefined()
    expect(closed?.closed).toEqual(first)
    expect(closed?.set).toEqual({ activeId: 'tab-2', tabs: [{ id: 'tab-2' }] })
  })

  test('tabs wrap and stop at the limit', () => {
    let set: DevTabSet = initialTabSet()
    for (let index = 0; index < MAX_DEV_TABS + 3; index += 1)
      set = addTab(set, { center: terminal(`leaf-${index}`) })
    expect(set.tabs).toHaveLength(MAX_DEV_TABS)
    expect(neighborTabId(set, 1)).toBe(set.tabs[0]!.id)
    expect(neighborTabId(initialTabSet(), 1)).toBeUndefined()
  })

  test('a tab is named for its focused pane and counts its panes', () => {
    const center = split(terminal('a'), { kind: 'leaf', id: 'e', pane: 'editor' })
    expect(summarizeTab(center, 'e')).toEqual({ kind: 'editor', panes: 2 })
    expect(summarizeTab(center)).toEqual({ kind: 'terminal', panes: 2 })
  })

  test('a saved set round-trips; anything unreadable is the single tab', () => {
    const two = addTab(initialTabSet(), { center: split(terminal('a', 't1'), terminal('b')) })
    expect(parseTabSet(JSON.stringify(two))).toEqual(two)
    expect(parseTabSet(null)).toEqual(initialTabSet())
    expect(parseTabSet('{')).toEqual(initialTabSet())
    expect(
      parseTabSet(JSON.stringify({ activeId: 'tab-2', tabs: [{ id: 'tab-1' }, { id: 'tab-2' }] }))
    ).toEqual(initialTabSet())
    expect(
      parseTabSet(
        JSON.stringify({
          activeId: 'tab-1',
          tabs: [{ id: 'tab-1' }, { id: 'tab-2', center: { kind: 'leaf', id: 'x', pane: 'web' } }],
        })
      )
    ).toEqual(initialTabSet())
  })
})
