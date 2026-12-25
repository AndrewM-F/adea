// adea#348 (Q36): after a quit and relaunch, the reattached shell's replayed history was garbled at
// wrapped prompts. The replay started while the terminal font was still loading, so it wrapped at
// the fallback font's columns. The pane now attaches once the font has loaded (and the renderer
// has settled), never later than ATTACH_SETTLE_MAX_MS. The DOM is registered before the
// components load because Solid's browser build decides what it is when it is imported.
import { afterAll, afterEach, beforeEach, expect, jest, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { DevStreamFrame } from '@adea-ai/types/dev-runtime'

import type { TerminalStreamHandlers, TerminalStreamSocket } from '../src/terminal/transport'

GlobalRegistrator.register()

let fontLoaded = false
const fontWaiters: (() => void)[] = []
Object.defineProperty(document, 'fonts', {
  configurable: true,
  value: {
    check: () => fontLoaded,
    load: () =>
      new Promise<FontFace[]>((resolve) => {
        fontWaiters.push(() => resolve([]))
      }),
  },
})

const { render } = await import('@solidjs/web')
const { TerminalPane, ATTACH_SETTLE_MAX_MS } = await import('../src/terminal/terminal-pane')
const { pause } = await import('./until')

// Timers run on a fake clock that `pause` moves, so nothing here waits in real time.
beforeEach(() => {
  jest.useFakeTimers()
})
afterEach(() => {
  jest.useRealTimers()
})

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const settle = (ms = 30) => pause(ms)

function mount() {
  let connects = 0
  const connect = (next: TerminalStreamHandlers): TerminalStreamSocket => {
    connects += 1
    queueMicrotask(() =>
      next.onFrame({
        type: 'opened',
        protocol: 'terminal-bytes-v1',
        generation: 1,
        nextSequence: '0',
      } as DevStreamFrame)
    )
    return { bufferedAmount: 0, open: true, send: () => undefined, close: () => undefined }
  }
  const container = document.createElement('div')
  // The terminal reads its font from the surface's computed style.
  container.style.fontFamily = 'JetBrains Mono, monospace'
  container.style.fontSize = '14px'
  document.body.appendChild(container)
  const dispose = render(
    () => <TerminalPane connect={connect} fromSequence="0" heartbeatMode="server_only" />,
    container
  )
  return {
    connects: () => connects,
    done: () => {
      dispose()
      container.remove()
    },
  }
}

test('a reattached pane replays only once its terminal font has loaded', async () => {
  fontLoaded = false
  fontWaiters.length = 0
  const pane = mount()
  await settle(60)
  expect(fontWaiters.length).toBeGreaterThan(0)
  expect(pane.connects()).toBe(0)
  fontLoaded = true
  for (const finish of fontWaiters.splice(0)) finish()
  await settle(60)
  expect(pane.connects()).toBe(1)
  pane.done()
})

test('a font that never loads holds the attach only up to the bound', async () => {
  fontLoaded = false
  fontWaiters.length = 0
  const pane = mount()
  await settle(60)
  expect(pane.connects()).toBe(0)
  await settle(ATTACH_SETTLE_MAX_MS)
  expect(pane.connects()).toBe(1)
  pane.done()
})

test('a pane whose font is ready attaches straight away', async () => {
  fontLoaded = true
  const pane = mount()
  await settle(60)
  expect(pane.connects()).toBe(1)
  pane.done()
})
