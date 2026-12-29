import { describe, expect, test } from 'bun:test'
import { createAppFocus } from '../shell/src/app-focus'

function setup() {
  const events: string[] = []
  const focus = createAppFocus({
    initial: 'main',
    onFocus: () => events.push('focus'),
    onLeave: () => events.push('leave'),
  })
  return { events, focus }
}

describe('app focus', () => {
  test('stays in front when the window that lost focus reports late', () => {
    const { events, focus } = setup()
    focus.focused('pop-out')
    focus.blurred('main')
    focus.focused('main')
    focus.blurred('pop-out')
    expect(focus.isFocused()).toBe(true)
    expect(events).toEqual(['focus', 'focus'])
  })

  test('comes back to the front when the blur reports first', () => {
    const { events, focus } = setup()
    focus.blurred('main')
    expect(focus.isFocused()).toBe(false)
    focus.focused('pop-out')
    expect(focus.isFocused()).toBe(true)
    expect(events).toEqual(['leave', 'focus'])
  })

  test('leaves once for another program', () => {
    const { events, focus } = setup()
    focus.blurred('main')
    focus.blurred('main')
    expect(focus.isFocused()).toBe(false)
    expect(events).toEqual(['leave'])
  })

  test('leaves when the window in front closes without a blur, and not for another window', () => {
    const { events, focus } = setup()
    focus.closed('pop-out')
    expect(focus.isFocused()).toBe(true)
    focus.focused('pop-out')
    focus.closed('pop-out')
    expect(focus.isFocused()).toBe(false)
    expect(events).toEqual(['focus', 'leave'])
  })
})
