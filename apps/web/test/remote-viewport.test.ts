import { describe, expect, test } from 'bun:test'

import { visibleViewport } from '../src/lib/remote-viewport'

describe('the on-screen keyboard', () => {
  test('counts as open whether it covers the window or shrinks it', () => {
    // Safari covers the page; Chrome on Android and the installed app resize the window.
    expect(visibleViewport({ inner: 800, tallest: 800, visual: 460 }, true)).toEqual({
      height: 460,
      keyboardOpen: true,
    })
    expect(visibleViewport({ inner: 460, tallest: 800, visual: 460 }, true)).toEqual({
      height: 460,
      keyboardOpen: true,
    })
  })

  test('a collapsing address bar, a zoomed page and an unfocused page do not', () => {
    expect(visibleViewport({ inner: 744, tallest: 800, visual: 744 }, true).keyboardOpen).toBe(
      false
    )
    expect(visibleViewport({ inner: 800, tallest: 800, visual: 400, scale: 2 }, true)).toEqual({
      height: 800,
      keyboardOpen: false,
    })
    expect(visibleViewport({ inner: 460, tallest: 800 }, false).keyboardOpen).toBe(false)
  })
})
