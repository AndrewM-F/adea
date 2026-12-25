// The browser pane's fast path, one pure module at a time: the input coalescer, the optimistic
// scroll and its reconciliation, the latency readout, and the page popup and control messages.
import { describe, expect, test } from 'bun:test'
import { encodeCbor } from '@adea-ai/types/dev-runtime-browser'
import type { BrowserVideoPage } from '@adea-ai/types/dev-runtime'

import {
  coalesceInto,
  createInputCoalescer,
  PANE_BATCH_EVENTS_MAX,
  PANE_CONTINUOUS_FLUSH_MS,
  pasteParts,
  type PaneInputBatch,
  type PaneInputEvent,
} from '../src/browser/browser-input-coalescer'
import { createLatencyTracker, median, streamStatsLabel } from '../src/browser/browser-latency'
import { pagePopupFrom } from '../src/browser/browser-page-popup'
import {
  createScrollPredictor,
  predictedShift,
  scrollLimit,
} from '../src/browser/browser-scroll-prediction'
import {
  LEAVE_PAGE_MS,
  connectingSpinnerLabel,
  createPageExit,
  installLabel,
  pageTakesKey,
} from '../src/browser/browser-viewport'
import { controlMessage } from '../src/browser/browser-viewport-stream'

const move = (x: number, y: number, b = 0): PaneInputEvent => ({ t: 'move', x, y, b, m: 0 })
const wheel = (dy: number, m = 0): PaneInputEvent => ({ t: 'wheel', x: 5, y: 5, dx: 0, dy, m })
const down: PaneInputEvent = { t: 'down', x: 1, y: 2, button: 0, b: 1, n: 1, m: 0 }
const up: PaneInputEvent = { t: 'up', x: 1, y: 2, button: 0, b: 0, n: 1, m: 0 }

function harness(maxEvents?: number) {
  const sent: PaneInputBatch[] = []
  const frames: (() => void)[] = []
  let clock = 1000
  const coalescer = createInputCoalescer({
    send: (batch) => sent.push(batch),
    schedule: (run) => {
      frames.push(run)
      return () => {
        const at = frames.indexOf(run)
        if (at >= 0) frames.splice(at, 1)
      }
    },
    now: () => clock,
    ...(maxEvents ? { maxEvents } : {}),
  })
  const runFrame = (advance = 17) => {
    clock += advance
    const run = frames.shift()
    run?.()
  }
  return { sent, frames, coalescer, runFrame, advance: (ms: number) => (clock += ms) }
}

describe('pasted text', () => {
  test('parts hold whole characters within the byte bound, and a paste too long says so', () => {
    expect(pasteParts('')).toEqual({ parts: [], cut: false })
    expect(pasteParts('hello')).toEqual({ parts: ['hello'], cut: false })
    const { parts, cut } = pasteParts('a😀'.repeat(2000))
    expect(cut).toBe(false)
    expect(parts.join('')).toBe('a😀'.repeat(2000))
    for (const part of parts) {
      expect(Buffer.byteLength(part)).toBeLessThanOrEqual(3000)
      expect(part.isWellFormed()).toBe(true)
    }
    const long = pasteParts('x'.repeat(1_000_000))
    expect(long.cut).toBe(true)
    expect(long.parts.join('')).toHaveLength(480_000)
  })
})

describe('input coalescer', () => {
  test('moves fold into the newest position; wheels add their deltas', () => {
    const queue: PaneInputEvent[] = []
    coalesceInto(queue, move(1, 1))
    coalesceInto(queue, move(2, 3))
    coalesceInto(queue, wheel(10))
    coalesceInto(queue, wheel(15))
    expect(queue).toEqual([move(2, 3), { t: 'wheel', x: 5, y: 5, dx: 0, dy: 25, m: 0 }])
  })

  test('a move with other buttons or a wheel with other modifiers is its own event', () => {
    const queue: PaneInputEvent[] = []
    coalesceInto(queue, move(1, 1, 0))
    coalesceInto(queue, move(2, 2, 1))
    coalesceInto(queue, wheel(10, 0))
    coalesceInto(queue, wheel(10, 2))
    expect(queue).toHaveLength(4)
  })

  test('continuous events wait for the display frame and go out as one batch', () => {
    const { sent, coalescer, runFrame, frames } = harness()
    coalescer.push(move(1, 1))
    coalescer.push(move(2, 2))
    coalescer.push(wheel(5))
    expect(sent).toEqual([])
    expect(frames).toHaveLength(1)
    runFrame()
    expect(sent).toEqual([{ kind: 'batch', seq: 1, events: [move(2, 2), wheel(5)] }])
  })

  test('a press goes out at once, after what was queued before it, never dropped or reordered', () => {
    const { sent, coalescer, frames } = harness()
    coalescer.push(move(1, 1))
    coalescer.push(down)
    coalescer.push(move(3, 3))
    coalescer.push(move(4, 4))
    coalescer.push(up)
    expect(sent.map((batch) => batch.events)).toEqual([
      [move(1, 1), down],
      [move(4, 4), up],
    ])
    expect(sent.map((batch) => batch.seq)).toEqual([1, 2])
    // The frame scheduled for the first move was cancelled by the flush.
    expect(frames).toHaveLength(0)
  })

  test('moves after a press are not folded into moves before it', () => {
    const queue: PaneInputEvent[] = []
    coalesceInto(queue, move(1, 1))
    coalesceInto(queue, down)
    coalesceInto(queue, move(2, 2))
    expect(queue).toEqual([move(1, 1), down, move(2, 2)])
  })

  test('a display faster than 60 Hz waits a frame instead of sending twice in 16 ms', () => {
    const { sent, coalescer, runFrame, frames } = harness()
    coalescer.push(move(1, 1))
    runFrame(PANE_CONTINUOUS_FLUSH_MS + 1)
    expect(sent).toHaveLength(1)
    coalescer.push(move(2, 2))
    runFrame(8)
    expect(sent).toHaveLength(1)
    expect(frames).toHaveLength(1)
    runFrame(9)
    expect(sent).toHaveLength(2)
  })

  test('a long run is split into batches the lane accepts, numbered in order', () => {
    const { sent, coalescer } = harness(3)
    for (let key = 0; key < 7; key += 1)
      coalescer.push({ t: 'text', text: String(key) } as PaneInputEvent)
    // Text is discrete: each flushes at once.
    expect(sent.map((batch) => batch.seq)).toEqual([1, 2, 3, 4, 5, 6, 7])
    const big = harness(3)
    for (let x = 0; x < 7; x += 1) big.coalescer.push(move(x, 0, x % 2))
    big.runFrame()
    expect(big.sent.map((batch) => batch.events.length)).toEqual([3, 3, 1])
    expect(big.sent.map((batch) => batch.seq)).toEqual([1, 2, 3])
    expect(PANE_BATCH_EVENTS_MAX).toBe(64)
  })

  test('dispose drops the queue and sends nothing more', () => {
    const { sent, coalescer, frames } = harness()
    coalescer.push(move(1, 1))
    coalescer.dispose()
    coalescer.push(down)
    expect(sent).toEqual([])
    expect(frames).toHaveLength(0)
  })
})

const page = (overrides: Partial<BrowserVideoPage> = {}): BrowserVideoPage => ({
  scrollX: 0,
  scrollY: 0,
  scale: 1,
  contentWidth: 800,
  contentHeight: 3000,
  ...overrides,
})
const viewport = { width: 800, height: 600 }

describe('optimistic scroll', () => {
  test('the scroll range is the document less what one frame shows', () => {
    expect(scrollLimit(page(), viewport)).toEqual({ x: 0, y: 2400 })
    expect(scrollLimit(page({ scale: 2 }), viewport)).toEqual({ x: 400, y: 2700 })
    expect(scrollLimit(page({ contentHeight: undefined }), viewport).y).toBe(
      Number.POSITIVE_INFINITY
    )
  })

  test('the shift is the pending delta, clamped to the scroll range', () => {
    expect(predictedShift(page({ scrollY: 100 }), viewport, { x: 0, y: 120 })).toEqual({
      x: 0,
      y: 120,
    })
    // Near the bottom only what is left scrolls.
    expect(predictedShift(page({ scrollY: 2350 }), viewport, { x: 0, y: 200 })).toEqual({
      x: 0,
      y: 50,
    })
    // At the top a scroll up moves nothing.
    expect(predictedShift(page(), viewport, { x: 0, y: -80 })).toEqual({ x: 0, y: 0 })
    // No horizontal range: a sideways wheel moves nothing.
    expect(predictedShift(page(), viewport, { x: 40, y: 0 })).toEqual({ x: 0, y: 0 })
  })

  test('a wheel moves the last frame at once and the frame that shows it takes over in place', () => {
    let clock = 0
    const predictor = createScrollPredictor(() => clock)
    expect(predictor.frame(page({ scrollY: 0, inputSequence: 0 }), viewport)).toEqual({
      x: 0,
      y: 0,
    })
    predictor.sent(1, { x: 0, y: 100 })
    expect(predictor.shift(viewport)).toEqual({ x: 0, y: 100 })
    predictor.sent(2, { x: 0, y: 50 })
    expect(predictor.shift(viewport)).toEqual({ x: 0, y: 150 })
    // A frame showing wheel 1 (the page at 100): wheel 2 is still in flight.
    clock = 30
    const afterFirst = predictor.frame(page({ scrollY: 100, inputSequence: 1 }), viewport)
    expect(afterFirst).toEqual({ x: 0, y: 50 })
    // Drawn position: actual plus shift stays at 150, so nothing snaps back.
    expect(100 + afterFirst.y).toBe(150)
    const afterSecond = predictor.frame(page({ scrollY: 150, inputSequence: 2 }), viewport)
    expect(afterSecond).toEqual({ x: 0, y: 0 })
  })

  test('a frame that predates the wheel keeps the shift; a stale wheel is given up on', () => {
    let clock = 0
    const predictor = createScrollPredictor(() => clock)
    predictor.frame(page({ inputSequence: 4 }), viewport)
    predictor.sent(5, { x: 0, y: 60 })
    expect(predictor.frame(page({ inputSequence: 4 }), viewport)).toEqual({ x: 0, y: 60 })
    clock = 1500
    expect(predictor.shift(viewport)).toEqual({ x: 0, y: 0 })
  })

  test('a wheel the page clamped (already at the bottom) reconciles to no shift', () => {
    const predictor = createScrollPredictor(() => 0)
    predictor.frame(page({ scrollY: 2400, inputSequence: 0 }), viewport)
    predictor.sent(1, { x: 0, y: 300 })
    expect(predictor.shift(viewport)).toEqual({ x: 0, y: 0 })
    expect(predictor.frame(page({ scrollY: 2400, inputSequence: 1 }), viewport)).toEqual({
      x: 0,
      y: 0,
    })
  })

  test('reset and a frame without page state forget every wheel', () => {
    const predictor = createScrollPredictor(() => 0)
    predictor.frame(page({ inputSequence: 0 }), viewport)
    predictor.sent(1, { x: 0, y: 60 })
    predictor.reset()
    expect(predictor.shift(viewport)).toEqual({ x: 0, y: 0 })
    predictor.sent(2, { x: 0, y: 60 })
    expect(predictor.frame(undefined, viewport)).toEqual({ x: 0, y: 0 })
    expect(predictor.shift(viewport)).toEqual({ x: 0, y: 0 })
  })
})

describe('latency readout', () => {
  test('median of an odd and an even count', () => {
    expect(median([])).toBeUndefined()
    expect(median([30, 10, 20])).toBe(20)
    expect(median([40, 10, 30, 20])).toBe(25)
  })

  test('an input is timed to the first frame that reflects it, once', () => {
    const tracker = createLatencyTracker()
    tracker.sent(1, 1000)
    tracker.sent(2, 1010)
    expect(tracker.frame(0, 1020)).toEqual([])
    expect(tracker.frame(1, 1042)).toEqual([42])
    // A later frame reflecting 2 times only 2.
    expect(tracker.frame(2, 1060)).toEqual([50])
    expect(tracker.frame(2, 1080)).toEqual([])
    expect(tracker.stats(1080)).toEqual({ latencyMs: 46, lastLatencyMs: 50, fps: 4 })
  })

  test('a frame without a sequence counts for fps only; an input nothing reflects expires', () => {
    const tracker = createLatencyTracker()
    tracker.sent(1, 0)
    expect(tracker.frame(undefined, 100)).toEqual([])
    expect(tracker.frame(1, 2500)).toEqual([])
    expect(tracker.stats(2500)).toEqual({ fps: 1 })
  })

  test('fps counts the frames of the last second', () => {
    const tracker = createLatencyTracker()
    for (let at = 0; at <= 2000; at += 50) tracker.frame(undefined, at)
    expect(tracker.stats(2000).fps).toBe(21)
    tracker.reset()
    expect(tracker.stats(2000)).toEqual({ fps: 0 })
  })

  test('the readout line', () => {
    expect(streamStatsLabel(undefined)).toBe('No frames yet.')
    expect(streamStatsLabel({ fps: 30 })).toBe('Input to frame: no input yet · 30 fps')
    expect(streamStatsLabel({ fps: 58, latencyMs: 42, lastLatencyMs: 40 })).toBe(
      'Input to frame 42 ms · 58 fps'
    )
  })
})

describe('page popups and control messages', () => {
  test('a select popup is checked and its options kept in order', () => {
    const popup = pagePopupFrom({
      kind: 'popup',
      id: 'p3',
      control: 'select',
      rect: { x: 10, y: 20, width: 100, height: 24 },
      selectedIndex: 1,
      options: [
        { index: 0, label: 'One', disabled: false, group: '' },
        { index: 1, label: 'Two', disabled: true, group: 'G' },
        { label: 'no index' },
        null,
      ],
    })
    expect(popup).toMatchObject({
      id: 'p3',
      control: 'select',
      rect: { x: 10, y: 20, width: 100, height: 24 },
      selectedIndex: 1,
      options: [
        { index: 0, label: 'One', disabled: false, group: '' },
        { index: 1, label: 'Two', disabled: true, group: 'G' },
      ],
    })
    expect(pagePopupFrom({ kind: 'pointer', id: 'p1', control: 'select' })).toBeUndefined()
    expect(pagePopupFrom({ kind: 'popup', id: 4, control: 'select' })).toBeUndefined()
    expect(pagePopupFrom({ kind: 'popup', id: 'p1', control: 'date', rect: 'x' })?.rect).toEqual({
      x: 0,
      y: 0,
      width: 0,
      height: 0,
    })
  })

  test('the native date control gets its ISO value and page constraints unchanged', () => {
    const message = {
      kind: 'popup',
      id: 'date-1',
      control: 'date',
      value: '2026-11-25',
      min: '2026-11-01',
      max: '2026-11-30',
      step: '2',
    }
    expect(pagePopupFrom(message)).toMatchObject({
      control: 'date',
      value: '2026-11-25',
      min: '2026-11-01',
      max: '2026-11-30',
      step: '2',
    })
  })

  test('a control data frame is a CBOR map with a kind', () => {
    expect(controlMessage(encodeCbor({ kind: 'pointer', cursor: 'pointer' }))).toEqual({
      kind: 'pointer',
      cursor: 'pointer',
    })
    expect(controlMessage(encodeCbor({ cursor: 'pointer' }))).toBeUndefined()
    expect(controlMessage(new Uint8Array([0xff, 0x00]))).toBeUndefined()
  })

  test('install progress reads as one line, other phases as none', () => {
    expect(installLabel({ phase: 'downloading', percent: 42 })).toBe('Downloading the browser… 42%')
    expect(installLabel({ phase: 'verifying', percent: 100 })).toBeUndefined()
    expect(connectingSpinnerLabel({ phase: 'verifying', percent: 100 })).toBe(
      'Checking the browser'
    )
    expect(connectingSpinnerLabel({ phase: 'unpacking', percent: 100 })).toBe(
      'Unpacking the browser'
    )
    expect(connectingSpinnerLabel(undefined)).toBe('Opening the page')
    expect(installLabel({ phase: 'failed', percent: 0 })).toBeUndefined()
    expect(installLabel(undefined)).toBeUndefined()
  })
})

const keyEvent = (
  key: string,
  mods: Partial<Record<'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey', boolean>> = {}
) => ({
  key,
  metaKey: false,
  ctrlKey: false,
  altKey: false,
  shiftKey: false,
  ...mods,
})

describe('keys the page takes while the canvas is focused', () => {
  test('plain keys and editing shortcuts go to the page', () => {
    expect(pageTakesKey(keyEvent('a'), true)).toBe(true)
    expect(pageTakesKey(keyEvent('a', { metaKey: true }), true)).toBe(true)
    expect(pageTakesKey(keyEvent('z', { ctrlKey: true }), false)).toBe(true)
    expect(pageTakesKey(keyEvent('ArrowLeft', { metaKey: true, shiftKey: true }), true)).toBe(true)
  })

  test('app shortcuts stay with ADEA', () => {
    expect(pageTakesKey(keyEvent('w', { metaKey: true }), true)).toBe(false)
    expect(pageTakesKey(keyEvent('t', { ctrlKey: true }), false)).toBe(false)
    expect(pageTakesKey(keyEvent('Dead'), true)).toBe(false)
  })

  // The page takes Tab, so without a way out the keyboard is trapped in it (WCAG 2.1.2).
  test("Escape, then Tab, leaves the page; every other Tab is the page's", () => {
    let now = 1000
    const leaves = createPageExit(() => now)
    expect(leaves(keyEvent('Tab'))).toBe(false)
    expect(leaves(keyEvent('Escape'))).toBe(false)
    expect(leaves(keyEvent('Tab'))).toBe(true)
    // Once only, and Shift+Tab leaves backwards.
    expect(leaves(keyEvent('Tab'))).toBe(false)
    leaves(keyEvent('Escape'))
    leaves(keyEvent('Shift', { shiftKey: true }))
    expect(leaves(keyEvent('Tab', { shiftKey: true }))).toBe(true)
    // A key in between, or too long a wait, gives Tab back to the page.
    leaves(keyEvent('Escape'))
    leaves(keyEvent('a'))
    expect(leaves(keyEvent('Tab'))).toBe(false)
    leaves(keyEvent('Escape'))
    now += LEAVE_PAGE_MS + 1
    expect(leaves(keyEvent('Tab'))).toBe(false)
  })
})
