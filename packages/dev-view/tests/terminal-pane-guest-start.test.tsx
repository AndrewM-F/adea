// Dec 12 feedback: a new Sandbox session's animation stopped as the sandbox was made, and an empty
// terminal sat there for seconds while `sbx exec` reached the guest and its shell drew the banner.
// A new Sandbox pane keeps the sandbox's start animation over its terminal until the guest's shell
// is ready (its first prompt), then shows the banner and prompt, and a harness launched there is
// not hidden: the person sees the whale and the prompt, then the harness takes over. The DOM is
// registered before the components load because Solid's browser build decides what it is when it
// is imported.
import { afterAll, afterEach, beforeEach, describe, expect, jest, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { DevStreamFrame } from '@adea-ai/types/dev-runtime'

import { createGuestStartWait } from '../src/terminal/guest-start-wait'
import type { TerminalStreamHandlers, TerminalStreamSocket } from '../src/terminal/transport'

GlobalRegistrator.register()
// happy-dom has no font loading; the terminal waits on it before measuring glyphs.
if (!('fonts' in document))
  Object.defineProperty(document, 'fonts', {
    configurable: true,
    value: { check: () => true, load: async () => [] },
  })

const { render } = await import('@solidjs/web')
const { TerminalPane } = await import('../src/terminal/terminal-pane')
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
const encoder = new TextEncoder()
const event = (kind: string, payload: string) => `\x1b]6974;${kind};${payload}\x07`

async function until(check: () => boolean, what: string): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (check()) return
    await settle(10)
  }
  throw new Error(`timed out waiting for ${what}`)
}

function timers() {
  const pending = new Map<number, () => void>()
  let next = 0
  return {
    setTimer: (run: () => void) => {
      pending.set(++next, run)
      return next
    },
    clearTimer: (timer: unknown) => {
      pending.delete(timer as number)
    },
    /** Runs the newest timer still set. */
    fireLatest: () => {
      const id = [...pending.keys()].at(-1)
      if (id === undefined) return
      const run = pending.get(id)!
      pending.delete(id)
      run()
    },
    count: () => pending.size,
  }
}

describe('the guest start wait', () => {
  test("ends at the wrapper's first prompt, never at a pause in the banner", () => {
    const clock = timers()
    let done = 0
    const wait = createGuestStartWait({ onDone: () => done++, ...clock })
    wait.output()
    wait.shellEvent('S')
    // The banner paused, but the wrapper spoke: only its prompt ends the wait.
    expect(clock.count()).toBe(1)
    wait.output()
    expect(clock.count()).toBe(1)
    wait.shellEvent('P')
    expect(done).toBe(0)
    wait.shellEvent('A')
    expect(done).toBe(1)
    wait.shellEvent('A')
    expect(done).toBe(1)
    expect(clock.count()).toBe(0)
  })

  test('a guest shell without the wrapper is ready once its output pauses', () => {
    const clock = timers()
    let done = 0
    const wait = createGuestStartWait({ onDone: () => done++, ...clock })
    wait.output()
    wait.output()
    clock.fireLatest()
    expect(done).toBe(1)
  })

  test('the longest wait ends it, and a pane going away ends nothing', () => {
    const clock = timers()
    let done = 0
    createGuestStartWait({ onDone: () => done++, ...clock })
    clock.fireLatest()
    expect(done).toBe(1)
    const other = createGuestStartWait({ onDone: () => done++, ...clock })
    other.dispose()
    expect(clock.count()).toBe(0)
    expect(done).toBe(1)
  })
})

function mount(props: { guestStarting?: boolean; launchingHarness?: boolean }) {
  let handlers: TerminalStreamHandlers | undefined
  const connect = (next: TerminalStreamHandlers): TerminalStreamSocket => {
    handlers = next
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
  let sequence = 0
  const container = document.createElement('div')
  document.body.appendChild(container)
  const dispose = render(
    () => (
      <TerminalPane
        connect={connect}
        fromSequence="0"
        heartbeatMode="server_only"
        guestStarting={props.guestStarting}
        launchingHarness={props.launchingHarness}
      />
    ),
    container
  )
  const pane = () => container.querySelector<HTMLElement>('.dev-terminal-pane')!
  return {
    ready: () => until(() => handlers !== undefined, 'the stream'),
    output: (text: string) =>
      handlers!.onFrame({
        type: 'data',
        sequence: String(sequence++),
        bytes: encoder.encode(text),
      } as DevStreamFrame),
    waiting: () => pane().hasAttribute('data-guest-starting'),
    whale: () => container.querySelector('[data-terminal-guest-starting] [data-sandbox-whale]'),
    covered: () => pane().hasAttribute('data-launching'),
    rows: () => container.querySelector('.xterm-rows')?.textContent ?? '',
    done: () => {
      dispose()
      container.remove()
    },
  }
}

test('a new Sandbox pane keeps the whale until its guest shell draws its prompt', async () => {
  const pane = mount({ guestStarting: true, launchingHarness: true })
  await pane.ready()
  await settle()
  expect(pane.waiting()).toBe(true)
  expect(pane.whale()).not.toBeNull()
  // The harness launch does not hide the guest's banner and prompt.
  expect(pane.covered()).toBe(false)
  pane.output('Docker whale banner\r\n' + event('S', 'bash;adea'))
  await settle(200)
  expect(pane.waiting()).toBe(true)
  pane.output(event('P', '/home/agent/repo') + event('A', ''))
  await until(() => !pane.waiting(), 'the guest prompt')
  expect(pane.whale()).toBeNull()
  await until(() => pane.rows().includes('Docker whale banner'), 'the banner')
  pane.done()
})

test('a full-screen program ends the wait at once', async () => {
  const pane = mount({ guestStarting: true })
  await pane.ready()
  pane.output(event('S', 'bash;adea') + '\x1b[?1049h')
  await until(() => !pane.waiting(), 'the alternate screen')
  pane.done()
})

test('an ordinary terminal never waits', async () => {
  const pane = mount({})
  await pane.ready()
  await settle()
  expect(pane.waiting()).toBe(false)
  expect(pane.whale()).toBeNull()
  pane.done()
})
