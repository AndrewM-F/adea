import { listLeaves } from '@adea-ai/ui/components/layout/split-layout'
import { describe, expect, test } from 'bun:test'

import { classifyStorageKey } from '../../src/account-storage'
import { readRoamAddress, withRoamAddress } from '../../src/roam/views/address'
import {
  decodeLayout,
  encodeLayout,
  focusedPane,
  isFull,
  layoutKey,
  newLayout,
  openAddress,
  splitBeside,
  updatePane,
} from '../../src/roam/views/layout'

const at = (thing: string) => ({ workspace: 'ses_1', thing })
const shown = (layout: ReturnType<typeof newLayout>) =>
  listLeaves(layout.center).map(({ address }) => address?.thing)
const pin = (layout: ReturnType<typeof newLayout>) =>
  updatePane(layout, layout.focusedLeafId, (pane) => ({ ...pane, pinned: true }))

describe('opening views', () => {
  test('reuses an unpinned pane, keeps a pinned one, and focuses a view already open', () => {
    let layout = openAddress(newLayout(), at('a'))!
    layout = openAddress(layout, at('b'))!
    expect(shown(layout)).toEqual(['b'])
    layout = openAddress(pin(layout), at('c'))!
    expect(shown(layout)).toEqual(['b', 'c'])
    layout = openAddress(layout, at('b'))!
    expect(shown(layout)).toEqual(['b', 'c'])
    expect(focusedPane(layout).address).toEqual(at('b'))
  })

  test('says so when every pane is pinned and there is no room', () => {
    let layout = pin(newLayout(at('0')))
    for (let index = 1; index < 8; index += 1) layout = pin(openAddress(layout, at(String(index)))!)
    expect(isFull(layout)).toBe(true)
    expect(openAddress(layout, at('more'))).toBeUndefined()
    expect(splitBeside(layout, layout.focusedLeafId, 'row')).toBeUndefined()
    expect(focusedPane(openAddress(layout, at('3'))!).address).toEqual(at('3'))
  })
})

describe('the kept arrangement', () => {
  test('comes back with its panes, pins and focus, and names nothing it shows', () => {
    const layout = openAddress(pin(newLayout(at('a'))), at('b'))!
    const back = decodeLayout(encodeLayout(layout))!
    expect(back.center).toEqual(layout.center)
    expect(back.focusedLeafId).toBe(layout.focusedLeafId)
  })

  test('is one per person and workspace', () => {
    expect(new Set([layoutKey('a', 'w'), layoutKey('b', 'w'), layoutKey('a', 'v')]).size).toBe(3)
    expect(classifyStorageKey(layoutKey('a', 'w'))).toBe('account')
    expect(layoutKey('a:b', 'c')).not.toBe(layoutKey('a', 'b:c'))
  })

  test('is dropped when it cannot be read', () => {
    const leaf = { kind: 'leaf', id: 'x', address: null, pinned: false }
    for (const saved of [
      null,
      '',
      '{',
      '[]',
      '{"center":null}',
      JSON.stringify({ center: { ...leaf, address: { workspace: 1 } } }),
      JSON.stringify({ center: { kind: 'split', id: 's', direction: 'row', children: [leaf] } }),
      JSON.stringify({
        center: { kind: 'split', id: 's', direction: 'row', ratio: 0.5, children: [leaf, leaf] },
      }),
    ])
      expect(decodeLayout(saved)).toBeUndefined()
  })
})

describe('links', () => {
  test('carry a view beside the other parameters and read back the same', () => {
    for (const address of [{ workspace: 'ses_1' }, at('th/1'), { workspace: 'a b', thing: '%' }]) {
      const search = withRoamAddress('view=agent&workspace=w', address)
      expect(readRoamAddress(search)).toEqual(address)
      expect(new URLSearchParams(search).get('view')).toBe('agent')
      expect(withRoamAddress(search, undefined)).toBe('view=agent&workspace=w')
    }
  })

  test('that are malformed name no view', () => {
    for (const search of ['', 'roam=', 'roam=/x', 'roam=a/', 'roam=a/b/c', 'roam=a/%25E0'])
      expect(readRoamAddress(search)).toBeUndefined()
    expect(readRoamAddress(`roam=${'x'.repeat(300)}`)).toBeUndefined()
  })
})
