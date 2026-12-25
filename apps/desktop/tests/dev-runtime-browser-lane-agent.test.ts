/*
 * The page agent script run against a scripted DOM: it runs in frames as well as the main frame,
 * and mirrors Chrome's `auto` cursor (an I-beam on a glyph of selectable text).
 */
import { afterEach, describe, expect, test } from 'bun:test'

import {
  popupChoice,
  LANE_AGENT_BINDING,
  LANE_AGENT_SCRIPT,
  parseLaneAgentReport,
} from '../shell/src/dev-runtime/browser/lane-agent'

class FakeElement {
  parentElement: FakeElement | null = null
  isContentEditable = false
  constructor(
    readonly style: Record<string, string> = {},
    readonly link = false
  ) {}
  closest(selector: string): FakeElement | null {
    if (selector === 'a[href]') return this.link ? this : null
    return selector.includes('select') && this instanceof FakeSelect ? this : null
  }
  getRootNode = () => ({})
}
class FakeInput extends FakeElement {}
class FakeTextArea extends FakeElement {}
class FakeSelect extends FakeElement {
  size = 0
  selectedIndex = 0
  options = [{ label: 'one', parentElement: null }]
  focus() {}
  getBoundingClientRect = () => ({ x: 1, y: 2, width: 30, height: 4 })
}
class FakeOptGroup extends FakeElement {}
class FakeEvent {
  constructor(readonly type = '') {}
}

/** The globals the agent script leaves behind, by name. */
const AGENT_GLOBAL = '__adeaLaneAgent'
const COMMIT_GLOBAL = '__adeaLaneCommit'
const SELECTION_GLOBAL = '__adeaLaneSelection'

type Glyph = { left: number; right: number; top: number; bottom: number }

/** One text node of `data` whose characters sit at `glyphs`, and the caret at `offset`. */
function agentWorld(options: {
  top: boolean
  caret?: { data: string; offset: number; glyphs: Glyph[] }
}) {
  const reports: Record<string, unknown>[] = []
  const listeners = new Map<string, ((event: unknown) => void)[]>()
  const body = new FakeElement()
  const textNode = options.caret ? { nodeType: 3, data: options.caret.data } : undefined
  let range = { start: 0 }
  let clock = 1_000_000
  const document = {
    body,
    documentElement: new FakeElement(),
    readyState: 'complete',
    activeElement: null,
    fullscreenElement: undefined as FakeElement | undefined,
    exitFullscreen: async () => {
      document.fullscreenElement = undefined
    },
    addEventListener(type: string, listener: (event: unknown) => void) {
      listeners.set(type, [...(listeners.get(type) ?? []), listener])
    },
    caretPositionFromPoint: () =>
      textNode ? { offsetNode: textNode, offset: options.caret!.offset } : null,
    createRange: () => ({
      setStart: (_node: unknown, start: number) => {
        range = { start }
      },
      setEnd: () => undefined,
      getClientRects: () => {
        const glyph = options.caret?.glyphs[range.start]
        return glyph ? [glyph] : []
      },
    }),
  }
  const window = {} as Record<string, unknown>
  window.top = options.top ? window : {}
  const globals = {
    window,
    document,
    navigator: { platform: 'Linux' },
    Element: FakeElement,
    HTMLInputElement: FakeInput,
    HTMLTextAreaElement: FakeTextArea,
    HTMLSelectElement: FakeSelect,
    HTMLOptGroupElement: FakeOptGroup,
    getComputedStyle: (element: FakeElement) => ({
      cursor: 'auto',
      userSelect: 'auto',
      overflowY: 'visible',
      backgroundColor: 'rgb(1, 2, 3)',
      ...element.style,
    }),
    getSelection: () => '',
    addEventListener: () => undefined,
    performance: { now: () => clock },
    setTimeout,
    WeakRef,
    Event: FakeEvent,
  }
  ;(globalThis as Record<string, unknown>)[LANE_AGENT_BINDING] = (payload: string) =>
    reports.push(parseLaneAgentReport(payload) as unknown as Record<string, unknown>)
  const names = Object.keys(globals)
  new Function(...names, LANE_AGENT_SCRIPT)(
    ...names.map((name) => globals[name as keyof typeof globals])
  )
  /** An event as the document sees it: `target` is the outermost component, the path is whole. */
  const fire = (type: string, path: FakeElement[], more: Record<string, unknown> = {}) => {
    for (const listener of listeners.get(type) ?? [])
      listener({
        target: path.at(-1),
        composedPath: () => path,
        preventDefault: () => undefined,
        ...more,
      })
  }
  const move = (target: FakeElement, x = 5, y = 5) =>
    fire('mousemove', [target], { clientX: x, clientY: y })
  return { document, reports, fire, move, body, advance: (ms: number) => (clock += ms) }
}

afterEach(() => {
  const scope = globalThis as Record<string, unknown>
  delete scope[LANE_AGENT_BINDING]
  delete scope[AGENT_GLOBAL]
  delete scope[COMMIT_GLOBAL]
  delete scope[SELECTION_GLOBAL]
})

describe('the lane page agent', () => {
  test('runs inside a frame, and only the main frame reports the page background', () => {
    const frame = agentWorld({ top: false })
    const paragraph = new FakeElement()
    paragraph.parentElement = frame.body
    frame.move(paragraph)
    expect(frame.reports).toEqual([{ kind: 'pointer', cursor: 'default', scrollsDocument: true }])
    expect(typeof (globalThis as Record<string, unknown>)[COMMIT_GLOBAL]).toBe('function')

    const scope = globalThis as Record<string, unknown>
    delete scope[AGENT_GLOBAL]
    const main = agentWorld({ top: true })
    expect(main.reports).toEqual([{ kind: 'page', background: 'rgb(1, 2, 3)' }])
  })

  test('a pointer back from another frame reports its cursor again, not on every move', () => {
    const world = agentWorld({ top: false })
    const paragraph = new FakeElement()
    world.move(paragraph)
    world.advance(50)
    world.move(paragraph)
    expect(world.reports).toHaveLength(1)
    // Meanwhile a frame's agent set the I-beam; the page is not told that the pointer came back.
    world.advance(200)
    world.move(paragraph)
    expect(world.reports).toHaveLength(2)
    expect(world.reports.at(-1)).toMatchObject({ cursor: 'default' })
  })

  test('an I-beam on a glyph of text, the arrow beside it, and none where text is not selectable', () => {
    const glyphs = [
      { left: 0, right: 8, top: 0, bottom: 16 },
      { left: 8, right: 16, top: 0, bottom: 16 },
    ]
    const world = agentWorld({
      top: false,
      caret: { data: 'Hi', offset: 1, glyphs },
    })
    const paragraph = new FakeElement()
    world.move(paragraph, 4, 8)
    expect(world.reports.at(-1)).toMatchObject({ cursor: 'text' })

    const scope = globalThis as Record<string, unknown>
    delete scope[AGENT_GLOBAL]
    const beside = agentWorld({
      top: false,
      caret: { data: 'Hi', offset: 2, glyphs },
    })
    beside.move(new FakeElement(), 40, 8)
    expect(beside.reports.at(-1)).toMatchObject({ cursor: 'default' })

    delete scope[AGENT_GLOBAL]
    const unselectable = agentWorld({
      top: false,
      caret: { data: 'Hi', offset: 1, glyphs },
    })
    unselectable.move(new FakeElement({ userSelect: 'none' }), 4, 8)
    expect(unselectable.reports.at(-1)).toMatchObject({ cursor: 'default' })
  })

  test('Escape leaves full screen', () => {
    const { document, fire, body } = agentWorld({ top: true })
    document.fullscreenElement = body
    fire('keydown', [body], { key: 'a' })
    expect(document.fullscreenElement).toBe(body)
    fire('keydown', [body], { key: 'Escape' })
    expect(document.fullscreenElement).toBeUndefined()
  })

  test('a drop-down inside a web component opens, by a click or a key', () => {
    const { reports, fire } = agentWorld({ top: false })
    const path = [new FakeSelect(), new FakeElement()]
    fire('mousedown', path, { button: 0 })
    fire('keydown', path, { key: ' ' })
    expect(reports).toMatchObject([
      { kind: 'popup', id: 'p1', control: 'select', rect: { x: 1, y: 2 } },
      { kind: 'popup', id: 'p2', control: 'select' },
    ])
  })

  test("a field's datalist is offered as the person types, and the pick is set", () => {
    const { reports, fire } = agentWorld({ top: false })
    const input = new FakeInput() as FakeInput & Record<string, unknown>
    const sent: string[] = []
    Object.assign(input, {
      type: 'text',
      value: 'ap',
      isConnected: true,
      list: { options: [{ value: 'Apple' }, { value: 'x1', label: 'Grape' }, { value: 'pear' }] },
      getBoundingClientRect: () => ({ x: 1, y: 2, width: 30, height: 4 }),
      dispatchEvent: (event: FakeEvent) => sent.push(event.type),
    })
    fire('input', [input], { isTrusted: true })
    expect(reports).toEqual([
      {
        kind: 'suggest',
        id: 'p1',
        rect: { x: 1, y: 2, width: 30, height: 4 },
        options: [
          { value: 'Apple', label: '' },
          { value: 'x1', label: 'Grape' },
        ],
      },
    ])
    const commit = (globalThis as Record<string, unknown>)[COMMIT_GLOBAL] as (
      id: string,
      choice: unknown
    ) => boolean
    expect(commit('p1', { index: 1 })).toBe(true)
    expect(input.value).toBe('x1')
    expect(sent).toEqual(['input', 'change'])
    // Leaving the field closes a list that is open, once.
    fire('input', [Object.assign(input, { value: 'p' })], { isTrusted: true })
    fire('focusout', [input])
    fire('focusout', [input])
    expect(reports.slice(2)).toMatchObject([{ kind: 'suggest', id: '', options: [] }])
  })

  test('the field that stops a form says why; one that is only asked about does not', async () => {
    const { reports, fire } = agentWorld({ top: false })
    const field = (focused: boolean) =>
      Object.assign(new FakeInput(), {
        matches: () => focused,
        validationMessage: 'Please fill out this field.',
        getBoundingClientRect: () => ({ x: 1, y: 2, width: 30, height: 4 }),
      })
    const settled = () => new Promise((resolve) => setTimeout(resolve, 1))
    fire('invalid', [field(false)])
    await settled()
    fire('invalid', [field(true)], { defaultPrevented: true })
    await settled()
    expect(reports).toEqual([])
    fire('invalid', [field(true)])
    fire('invalid', [field(false)])
    await settled()
    expect(reports).toMatchObject([{ kind: 'notice', text: 'Please fill out this field.' }])
  })

  test('every time zone of a drop-down can be chosen', () => {
    const { reports, fire } = agentWorld({ top: false })
    const select = new FakeSelect()
    const zones = Intl.supportedValuesOf('timeZone')
    expect(zones.length).toBeGreaterThan(400)
    select.options = zones.map((label) => ({ label, parentElement: null }))
    fire('mousedown', [select], { button: 0 })
    expect(reports[0]?.options).toHaveLength(zones.length)
    expect(popupChoice({ index: zones.length - 1 })).toEqual({ index: zones.length - 1 })
  })

  test('a link keeps the hand and a text field the I-beam, whatever is under the caret', () => {
    const world = agentWorld({ top: false })
    world.move(new FakeElement({}, true))
    expect(world.reports.at(-1)).toMatchObject({ cursor: 'pointer' })
    const scope = globalThis as Record<string, unknown>
    delete scope[AGENT_GLOBAL]
    const field = agentWorld({ top: false })
    const input = new FakeInput()
    ;(input as unknown as { type: string }).type = 'text'
    field.move(input)
    expect(field.reports.at(-1)).toMatchObject({ cursor: 'text' })
  })
})
