import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { createFrameFocusRescue, workspaceDocumentTitle } =
  await import('../src/lib/workspace-frame-focus')

// The rescue looks again on every frame; the test draws them.
let frames: (FrameRequestCallback | undefined)[] = []
const draw = (count = 1) => {
  for (let at = 0; at < count; at += 1) {
    const due = frames
    frames = []
    for (const callback of due) callback?.(performance.now())
  }
}
// happy-dom lays nothing out: hidden here means inside `hidden`.
const visible = function (this: Element) {
  return this.isConnected && !this.closest('[hidden]')
}

let rescue: ReturnType<typeof createFrameFocusRescue>
let view: HTMLElement
const button = (parent: Element) => parent.appendChild(document.createElement('button'))

beforeEach(() => {
  frames = []
  globalThis.requestAnimationFrame = (callback) => frames.push(callback)
  globalThis.cancelAnimationFrame = (id) => {
    frames[id - 1] = undefined
  }
  Object.defineProperty(HTMLElement.prototype, 'checkVisibility', {
    configurable: true,
    value: visible,
  })
  view = document.body.appendChild(document.createElement('section'))
  view.tabIndex = -1
  rescue = createFrameFocusRescue()
})
afterEach(() => {
  rescue.dispose()
  document.body.replaceChildren()
})
afterAll(() => GlobalRegistrator.unregister())

describe('the document title', () => {
  test('names the view before its workspace', () => {
    expect(workspaceDocumentTitle('Dev view', 'Acme')).toBe('Dev view | Acme | ADEA')
    expect(workspaceDocumentTitle('Home', undefined)).toBe('Home | ADEA')
  })
})

describe('focus after a view or sidebar leaves the frame', () => {
  test('moves to the new view once the old one is gone', () => {
    const old = document.body.appendChild(document.createElement('div'))
    button(old).focus()
    rescue.rescue(() => view)
    // Still on screen (a sidebar sliding out): nothing moves yet.
    draw(3)
    expect(document.activeElement).toBe(old.firstElementChild)
    old.remove()
    draw()
    expect(document.activeElement).toBe(view)
  })

  test('moves when the old view stays mounted but hidden', () => {
    const old = document.body.appendChild(document.createElement('div'))
    button(old).focus()
    old.hidden = true
    rescue.rescue(() => view)
    draw()
    expect(document.activeElement).toBe(view)
  })

  test('moves when a closed sidebar stays mounted but inert', () => {
    const old = document.body.appendChild(document.createElement('div'))
    const row = button(old)
    row.focus()
    old.setAttribute('inert', '')
    // The browser drops focus from inert content; happy-dom leaves it.
    row.blur()
    rescue.rescue(() => view)
    draw()
    expect(document.activeElement).toBe(view)
  })

  test('leaves focus on a control the frame still shows', () => {
    const rail = button(document.body)
    rail.focus()
    rescue.rescue(() => view)
    draw(5)
    expect(document.activeElement).toBe(rail)
  })

  test('does nothing before anything was focused, so Tab still starts at the skip link', () => {
    rescue.rescue(() => view)
    draw(5)
    expect(document.activeElement).toBe(document.body)
  })

  test('waits for the dialog that made the change to close', () => {
    const palette = document.body.appendChild(document.createElement('div'))
    palette.setAttribute('role', 'dialog')
    const search = button(palette)
    search.focus()
    rescue.rescue(() => view)
    draw(5)
    expect(document.activeElement).toBe(search)
    search.blur()
    palette.remove()
    draw()
    expect(document.activeElement).toBe(view)
  })
})
