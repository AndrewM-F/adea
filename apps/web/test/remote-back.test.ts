import { describe, expect, test } from 'bun:test'

import { isPlainClick, noteRemotePage, previousRemotePage } from '../src/lib/remote-back'

const step = (index: number) => ({ __TSR_index: index })

describe('the way back in Octy', () => {
  test('knows the page one step back, also after a page took another one’s place', () => {
    noteRemotePage(step(4), '/tasks')
    noteRemotePage(step(5), '/tasks/wsp_1/thr_1')
    expect(previousRemotePage(step(5))).toBe('/tasks')
    noteRemotePage(step(5), '/tasks/wsp_1/thr_2')
    expect(previousRemotePage(step(5))).toBe('/tasks')
    expect(previousRemotePage(step(6))).toBe('/tasks/wsp_1/thr_2')
  })

  test('knows nothing about the pages before this load', () => {
    expect(previousRemotePage(step(40))).toBeUndefined()
    expect(previousRemotePage(undefined)).toBeUndefined()
  })

  test('leaves a click for another tab to the browser', () => {
    const click = { button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false }
    expect(isPlainClick(click as MouseEvent)).toBe(true)
    expect(isPlainClick({ ...click, metaKey: true } as MouseEvent)).toBe(false)
    expect(isPlainClick({ ...click, button: 1 } as MouseEvent)).toBe(false)
  })
})
