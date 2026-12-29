import { afterAll, afterEach, beforeEach, describe, expect, jest, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register({ url: 'https://octy.test/tasks', width: 400, height: 800 })

const { visibleViewport, watchVisibleViewport } = await import('../src/lib/remote-viewport')

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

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

const nothing = () => {}
const focus = (id: string) => document.getElementById(id)?.focus()
const resize = (height: number) => {
  Object.defineProperty(window, 'innerHeight', { value: height, configurable: true })
  window.dispatchEvent(new Event('resize'))
}

describe('the keyboard and the page around it', () => {
  let stop = nothing
  let reports: boolean[] = []

  beforeEach(() => {
    jest.useFakeTimers()
    document.body.innerHTML =
      '<input id="title" /><input id="notes" /><button id="add">Add</button>'
    reports = []
    stop = watchVisibleViewport((open) => void reports.push(open))
    focus('title')
    resize(460)
  })
  afterEach(() => {
    stop()
    resize(800)
    jest.useRealTimers()
  })

  test('a tap on a button lands before the page moves', () => {
    expect(reports.at(-1)).toBe(true)
    focus('add')
    expect(reports.at(-1)).toBe(true)
    jest.advanceTimersByTime(1_000)
    expect(reports.at(-1)).toBe(false)
  })

  test('going to another field keeps the keyboard open throughout', () => {
    focus('notes')
    jest.advanceTimersByTime(1_000)
    expect(reports.slice(reports.indexOf(true))).not.toContain(false)
  })

  test('closing the keyboard gives the room back at once', () => {
    resize(800)
    expect(reports.at(-1)).toBe(false)
  })

  test('nothing is reported after the page is gone', () => {
    focus('add')
    stop()
    const before = reports.length
    jest.advanceTimersByTime(1_000)
    expect(reports).toHaveLength(before)
  })
})
