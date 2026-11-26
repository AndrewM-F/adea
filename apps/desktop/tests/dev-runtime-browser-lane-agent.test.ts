/*
 * The page agent script run against a scripted DOM: it runs in frames as well as the main frame,
 * and mirrors Chrome's `auto` cursor (an I-beam on a glyph of selectable text).
 */
import { afterEach, describe, expect, test } from 'bun:test'

import {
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
    return null
  }
}
class FakeInput extends FakeElement {}
class FakeTextArea extends FakeElement {}
class FakeSelect extends FakeElement {}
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
  const document = {
    body,
    documentElement: new FakeElement(),
    readyState: 'complete',
    activeElement: null,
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
    performance: { now: () => 1_000_000 },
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
  const move = (target: FakeElement, x = 5, y = 5) => {
    for (const listener of listeners.get('mousemove') ?? [])
      listener({ target, clientX: x, clientY: y })
  }
  return { reports, move, body }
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
