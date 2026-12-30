// adea#346: a pane switch after a relaunch now and then showed the previous terminal's picture
// while the new xterm held the DOM and the input. adea#348 (Q36): a reattached shell's replayed
// history was wrapped at the fallback font's width. These cover the pane's repaint and the gate
// that holds the replay until the grid has its real cells.
import { expect, test } from 'bun:test'

import {
  createAttachGate,
  createTaskCoalescer,
  createTerminalRepaint,
  describeTerminalPaint,
} from '../src/terminal/terminal-paint'

function fakeFrames() {
  const queue = new Map<number, () => void>()
  let next = 1
  return {
    frames: {
      request: (callback: () => void) => {
        const handle = next++
        queue.set(handle, callback)
        return handle
      },
      cancel: (handle: number) => {
        queue.delete(handle)
      },
    },
    pending: () => queue.size,
    run: () => {
      const callbacks = [...queue.values()]
      queue.clear()
      for (const callback of callbacks) callback()
    },
  }
}

function fakeTerminal(rows = 24) {
  const refreshed: [number, number][] = []
  const styles = new Map<string, string>()
  const element = {
    style: {
      setProperty: (name: string, value: string) => styles.set(name, value),
      removeProperty: (name: string) => {
        styles.delete(name)
        return ''
      },
    },
  } as unknown as HTMLElement
  return {
    terminal: {
      rows,
      refresh: (start: number, end: number) => refreshed.push([start, end]),
      element,
    },
    refreshed,
    styles,
  }
}

test('a repaint redraws every row and holds a no-op transform for one frame', () => {
  const frames = fakeFrames()
  const { terminal, refreshed, styles } = fakeTerminal(30)
  const repaint = createTerminalRepaint({
    terminal,
    frames: frames.frames,
    isDisposed: () => false,
  })
  repaint.request()
  expect(refreshed).toEqual([])
  frames.run()
  expect(refreshed).toEqual([[0, 29]])
  expect(styles.get('transform')).toBe('translateZ(0)')
  frames.run()
  expect(styles.has('transform')).toBe(false)
  repaint.dispose()
})

test('repaints asked for in one frame draw once', () => {
  const frames = fakeFrames()
  const { terminal, refreshed } = fakeTerminal()
  const repaint = createTerminalRepaint({
    terminal,
    frames: frames.frames,
    isDisposed: () => false,
  })
  repaint.request()
  repaint.request()
  repaint.request()
  frames.run()
  expect(refreshed).toHaveLength(1)
  repaint.dispose()
})

test('a disposed pane never repaints, and disposal drops a held transform', () => {
  const frames = fakeFrames()
  const { terminal, refreshed, styles } = fakeTerminal()
  let disposed = false
  const repaint = createTerminalRepaint({
    terminal,
    frames: frames.frames,
    isDisposed: () => disposed,
  })
  repaint.request()
  frames.run()
  expect(styles.has('transform')).toBe(true)
  repaint.dispose()
  expect(styles.has('transform')).toBe(false)
  expect(frames.pending()).toBe(0)
  disposed = true
  repaint.request()
  frames.run()
  expect(refreshed).toHaveLength(1)
})

function fakeTimers() {
  const timers = new Map<number, () => void>()
  let next = 1
  return {
    setTimer: (callback: () => void) => {
      const handle = next++
      timers.set(handle, callback)
      return handle
    },
    clearTimer: (handle: unknown) => {
      timers.delete(handle as number)
    },
    fire: () => {
      const callbacks = [...timers.values()]
      timers.clear()
      for (const callback of callbacks) callback()
    },
    count: () => timers.size,
  }
}

test('the stream starts once the font and the renderer are both settled, once', () => {
  const timers = fakeTimers()
  let starts = 0
  const gate = createAttachGate({
    waitFor: ['font', 'renderer'],
    start: () => starts++,
    maxWaitMs: 1000,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  })
  gate.ready('renderer')
  expect(starts).toBe(0)
  gate.ready('font')
  expect(starts).toBe(1)
  expect(timers.count()).toBe(0)
  gate.ready('font')
  timers.fire()
  expect(starts).toBe(1)
})

test('a font that never arrives holds the stream only up to the bound', () => {
  const timers = fakeTimers()
  let starts = 0
  const gate = createAttachGate({
    waitFor: ['font', 'renderer'],
    start: () => starts++,
    maxWaitMs: 1000,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  })
  gate.ready('renderer')
  timers.fire()
  expect(starts).toBe(1)
  expect(gate.started()).toBe(true)
  gate.ready('font')
  expect(starts).toBe(1)
})

test('a pane gone before the gate opens never starts its stream', () => {
  const timers = fakeTimers()
  let starts = 0
  const gate = createAttachGate({
    waitFor: ['font'],
    start: () => starts++,
    maxWaitMs: 1000,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  })
  gate.dispose()
  expect(timers.count()).toBe(0)
  gate.ready('font')
  expect(starts).toBe(0)
})

test('a flood of scroll notifications coalesces into one update per task', async () => {
  let runs = 0
  const coalescer = createTaskCoalescer(() => runs++)
  for (let i = 0; i < 10_000; i++) coalescer.schedule()
  expect(runs).toBe(0)
  await Promise.resolve()
  expect(runs).toBe(1)
  coalescer.schedule()
  coalescer.schedule()
  await Promise.resolve()
  expect(runs).toBe(2)
  coalescer.dispose()
  coalescer.schedule()
  await Promise.resolve()
  expect(runs).toBe(2)
})

test('a disabled coalescer drops its schedules and a queued run that turns disabled', async () => {
  let runs = 0
  let enabled = false
  const coalescer = createTaskCoalescer(() => runs++, { enabled: () => enabled })
  coalescer.schedule()
  await Promise.resolve()
  expect(runs).toBe(0)
  enabled = true
  coalescer.schedule()
  enabled = false
  await Promise.resolve()
  expect(runs).toBe(0)
  enabled = true
  coalescer.schedule()
  coalescer.schedule()
  await Promise.resolve()
  expect(runs).toBe(1)
  coalescer.dispose()
})

test('the paint diagnostic counts xterms and canvases on the page', () => {
  const counts: Record<string, number> = { '.xterm': 1, '.xterm canvas': 2 }
  const document = {
    querySelectorAll: (selector: string) => ({ length: counts[selector] ?? 0 }),
  } as unknown as Pick<Document, 'querySelectorAll'>
  expect(describeTerminalPaint(document, 'webgl')).toBe('xterms=1 canvases=2 renderer=webgl')
})
