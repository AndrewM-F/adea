import { describe, expect, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import { createDesktopAuthCallbackChannel } from './auth-callback-channel'
import { createAdeaElectrobunApp } from './electrobun-app'

type Trace = { events: unknown[]; disposed: number }

// Behavioral oracle transcribed from pinned Electrobun 2.0.1
// api/sdks/main/index.ts:137-145. The production adapter is compared against
// this executable behavior for both the regular main process and bridge mode.
function originalEntryApp(
  emitter: EventEmitter,
  bridge: { on(name: string, handler: (payload: unknown) => void): () => void } | null
) {
  return {
    on(name: string, handler: (payload: unknown) => void) {
      if (bridge) return bridge.on(name, handler)
      emitter.on(name, (event: { data: unknown }) => handler(event.data))
      return () => {}
    },
  }
}

function runMainPath(appFactory: typeof originalEntryApp | typeof createAdeaElectrobunApp): Trace {
  const emitter = new EventEmitter()
  const trace: Trace = { events: [], disposed: 0 }
  const app = appFactory(emitter as never, null)
  const dispose = app.on('open-url', (payload) => trace.events.push(payload))
  emitter.emit('open-url', { data: { url: 'adea://auth/callback?code=one' } })
  dispose()
  trace.disposed = emitter.listenerCount('open-url')
  return trace
}

describe('Adea Electrobun app entry compatibility', () => {
  test('ordinary main-process startup and open-url delivery match the pinned entry behavior', () => {
    expect(runMainPath(createAdeaElectrobunApp)).toEqual(runMainPath(originalEntryApp))
    expect(runMainPath(createAdeaElectrobunApp)).toEqual({
      events: [{ url: 'adea://auth/callback?code=one' }],
      disposed: 1,
    })
  })

  test('callback channel buffers the original entry payload before attach and clears it on dispose', () => {
    const emitter = new EventEmitter()
    const app = createAdeaElectrobunApp(emitter as never, null)
    const channel = createDesktopAuthCallbackChannel(app)
    emitter.emit('open-url', { data: { url: 'adea://auth/callback?code=cold' } })
    const received: string[] = []
    channel.attach((url) => received.push(url))
    expect(received).toEqual(['adea://auth/callback?code=cold'])
    channel.dispose()
    emitter.emit('open-url', { data: { url: 'adea://auth/callback?code=late' } })
    expect(received).toEqual(['adea://auth/callback?code=cold'])
    // Electrobun's original main-process branch also returns a no-op disposer.
    expect(emitter.listenerCount('open-url')).toBe(1)
  })

  test('supported bridge selection and disposer match the pinned entry behavior', () => {
    const emitter = new EventEmitter()
    const trace: unknown[] = []
    let unsubscribeCount = 0
    const bridge = {
      on(name: string, handler: (payload: unknown) => void) {
        expect(name).toBe('open-url')
        handler({ url: 'adea://auth/callback?code=bridge' })
        return () => {
          unsubscribeCount += 1
        }
      },
    }
    const expected = originalEntryApp(emitter, bridge)
    const actual = createAdeaElectrobunApp(emitter as never, bridge)
    const expectedDispose = expected.on('open-url', (payload) => trace.push(payload))
    const actualDispose = actual.on('open-url', (payload) => trace.push(payload))
    expectedDispose()
    actualDispose()
    expect(trace).toEqual([
      { url: 'adea://auth/callback?code=bridge' },
      { url: 'adea://auth/callback?code=bridge' },
    ])
    expect(unsubscribeCount).toBe(2)
    expect(emitter.listenerCount('open-url')).toBe(0)
  })
})
