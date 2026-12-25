// The size a pane reports to its terminal: the one its box fits, whether it draws at that size or,
// while another view sets the size, at the host's.
import { afterAll, expect, mock, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { DevStreamFrame } from '@adea-ai/types/dev-runtime'

import type { TerminalStreamHandlers } from '../src/terminal/transport'

GlobalRegistrator.register()
Object.defineProperty(document, 'fonts', {
  configurable: true,
  value: { check: () => true, load: async () => [] },
})
// happy-dom lays nothing out: a pane shows, and `resized` stands for the browser's own word.
for (const side of ['clientWidth', 'clientHeight'])
  Object.defineProperty(HTMLElement.prototype, side, { configurable: true, get: () => 500 })
const observers = new Set<() => void>()
globalThis.ResizeObserver = class {
  constructor(private readonly heard: () => void) {}
  observe() {
    observers.add(this.heard)
  }
  unobserve() {}
  disconnect() {
    observers.delete(this.heard)
  }
} as unknown as typeof ResizeObserver
const resized = () => {
  for (const heard of observers) heard()
}
/** The browser's word on whether the grid is on screen; xterm draws and measures only while it is. */
const watchers = new Set<(entries: { isIntersecting: boolean }[]) => void>()
globalThis.IntersectionObserver = window.IntersectionObserver = class {
  constructor(private readonly heard: (entries: { isIntersecting: boolean }[]) => void) {}
  observe() {
    watchers.add(this.heard)
  }
  unobserve() {}
  disconnect() {
    watchers.delete(this.heard)
  }
} as unknown as typeof IntersectionObserver
const onScreen = (isIntersecting: boolean) => {
  for (const heard of watchers) heard([{ isIntersecting }])
}

type Size = { cols: number; rows: number }
type Sized = Size & { resize(cols: number, rows: number): void }
let box: Size = { cols: 100, rows: 30 }
let grid: Sized | undefined
void mock.module('@xterm/addon-fit', () => ({
  FitAddon: class {
    activate(terminal: Sized) {
      grid = terminal
    }
    dispose() {}
    proposeDimensions = () => box
    fit = () => grid!.resize(box.cols, box.rows)
  },
}))

const { render } = await import('@solidjs/web')
const { createSignal, flush } = await import('solid-js')
const { TerminalPane } = await import('../src/terminal/terminal-pane')

afterAll(async () => {
  await GlobalRegistrator.unregister()
})
const settle = (ms = 250) => new Promise((resolve) => setTimeout(resolve, ms))

function mount(mayResize = true) {
  const sent: string[] = []
  const [enabled, setEnabled] = createSignal(mayResize)
  const [hostGrid, setHostGrid] = createSignal<Size>()
  const connect = ({ onFrame }: TerminalStreamHandlers) => {
    queueMicrotask(() =>
      onFrame({
        type: 'opened',
        protocol: 'terminal-bytes-v1',
        generation: 1,
        nextSequence: '0',
      } as DevStreamFrame)
    )
    return {
      bufferedAmount: 0,
      open: true,
      close: () => {},
      send: (frame: DevStreamFrame) => {
        if (frame.type === 'resize') sent.push(`${frame.cols}x${frame.rows}`)
      },
    }
  }
  const container = document.createElement('div')
  document.body.append(container)
  const dispose = render(
    () => (
      <TerminalPane
        connect={connect}
        fromSequence="0"
        resizeEnabled={enabled()}
        {...(hostGrid() ? { hostGrid: hostGrid()! } : {})}
      />
    ),
    container
  )
  return {
    sent,
    setEnabled,
    setHostGrid,
    container,
    async size(cols: number, rows: number) {
      box = { cols, rows }
      resized()
      await settle()
    },
    done() {
      dispose()
      container.remove()
    },
  }
}

test('a pane that fits its box reports each size once', async () => {
  box = { cols: 100, rows: 30 }
  const pane = mount()
  await settle()
  expect(pane.sent).toEqual(['100x30'])
  await pane.size(80, 30)
  await pane.size(80, 30)
  await pane.size(100, 30)
  expect(pane.sent).toEqual(['100x30', '80x30', '100x30'])
  expect([grid!.cols, grid!.rows]).toEqual([100, 30])
  pane.done()
})

test('a pane that may not resize fits quietly, and tells its size once it may', async () => {
  box = { cols: 100, rows: 30 }
  const pane = mount(false)
  await settle()
  await pane.size(70, 20)
  expect(pane.sent).toEqual([])
  pane.setEnabled(true)
  flush()
  await settle()
  expect(pane.sent).toEqual(['70x20'])
  pane.done()
})

test("another view's size is drawn, and the size of the box is still what is reported", async () => {
  box = { cols: 100, rows: 30 }
  const pane = mount()
  await settle()
  pane.setHostGrid({ cols: 40, rows: 10 })
  flush()
  await settle()
  expect([grid!.cols, grid!.rows]).toEqual([40, 10])
  expect(pane.sent).toEqual(['100x30'])
  await pane.size(90, 25)
  expect([grid!.cols, grid!.rows]).toEqual([40, 10])
  expect(pane.sent).toEqual(['100x30', '90x25'])
  pane.setHostGrid(undefined)
  flush()
  await settle()
  expect([grid!.cols, grid!.rows]).toEqual([90, 25])
  expect(pane.sent).toEqual(['100x30', '90x25'])
  pane.done()
})

// Bug hunt 2026-12-25: a build ended while its session was not on show, the window got another size
// meanwhile, and coming back its last lines were below the view. xterm had scrolled by the measures
// it had before it left the page.
test('a pane back on the page fits only once xterm draws again', async () => {
  box = { cols: 100, rows: 30 }
  const pane = mount()
  await settle()
  pane.container.remove()
  onScreen(false)
  await pane.size(80, 20)
  document.body.append(pane.container)
  await pane.size(80, 20)
  expect([grid!.cols, grid!.rows]).toEqual([100, 30])
  onScreen(true)
  await settle()
  expect([grid!.cols, grid!.rows]).toEqual([80, 20])
  expect(pane.sent).toEqual(['100x30', '80x20'])
  pane.done()
})
