import { describe, expect, test } from 'bun:test'

import { EMPTY_FOCUS_HISTORY, focusBackTarget, noteFocus } from '../src/layout/focus-history'

const all = () => true

describe('focus history (Back to the last pane or tab)', () => {
  test('going back returns to the one before, and back again to where it started', () => {
    let history = noteFocus(EMPTY_FOCUS_HISTORY, 's1', 'a')
    history = noteFocus(history, 's1', 'b')
    expect(focusBackTarget(history, 's1', all)).toBe('a')
    history = noteFocus(history, 's1', 'a')
    expect(focusBackTarget(history, 's1', all)).toBe('b')
  })

  test('nothing to go back to at first, and the same item noted twice changes nothing', () => {
    let history = noteFocus(EMPTY_FOCUS_HISTORY, 's1', 'a')
    expect(focusBackTarget(history, 's1', all)).toBeUndefined()
    history = noteFocus(history, 's1', 'a')
    expect(focusBackTarget(history, 's1', all)).toBeUndefined()
  })

  test('another scope starts over, so a pane of another session is never the target', () => {
    let history = noteFocus(EMPTY_FOCUS_HISTORY, 's1', 'a')
    history = noteFocus(history, 's1', 'b')
    history = noteFocus(history, 's2', 'c')
    expect(focusBackTarget(history, 's2', all)).toBeUndefined()
    expect(focusBackTarget(history, 's1', all)).toBeUndefined()
  })

  test('a closed pane is no target', () => {
    let history = noteFocus(EMPTY_FOCUS_HISTORY, 's1', 'a')
    history = noteFocus(history, 's1', 'b')
    expect(focusBackTarget(history, 's1', (id) => id !== 'a')).toBeUndefined()
  })

  test('a moment with nothing focused keeps the history', () => {
    let history = noteFocus(EMPTY_FOCUS_HISTORY, 's1', 'a')
    history = noteFocus(history, 's1', 'b')
    history = noteFocus(history, 's1', null)
    expect(focusBackTarget(history, 's1', all)).toBe('a')
  })
})
