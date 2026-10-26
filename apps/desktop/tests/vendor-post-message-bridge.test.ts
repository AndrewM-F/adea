import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { format } from 'node:util'
import { runInNewContext } from 'node:vm'

// Exercise the actual pinned class without importing native.ts: its module-level
// FFI/application startup must not run in a pure worker-message regression test.
const source = readFileSync(
  join(import.meta.dir, '../shell/vendor/electrobun-2.0.1/api/sdks/main/proc/native.ts'),
  'utf8'
)
const start = source.indexOf('class PostMessageBridge {')
const end = source.indexOf('\nconst isCarrotWorker', start)
if (start < 0 || end <= start) throw new Error('pinned PostMessageBridge class boundary changed')
const javascript = new Bun.Transpiler({ loader: 'ts' }).transformSync(source.slice(start, end))

type Bridge = {
  on(name: string, handler: (payload: unknown) => void): () => void
  requestHost<T>(method: string, params?: unknown): Promise<T>
  sendAction(action: string, payload?: unknown): void
}

function workerHarness() {
  let receive: (event: { data: unknown }) => void = () => {
    throw new Error('bridge did not register a worker message listener')
  }
  const errors: unknown[][] = []
  const posted: unknown[][] = []
  const worker = {
    addEventListener(event: string, handler: typeof receive) {
      expect(event).toBe('message')
      receive = handler
    },
    postMessage(...args: unknown[]) {
      posted.push(args)
    },
  }
  const BridgeConstructor = runInNewContext(`${javascript}; PostMessageBridge`, {
    self: worker,
    console: { error: (...args: unknown[]) => errors.push(args) },
  }) as new () => Bridge
  const bridge = new BridgeConstructor()
  return { bridge, errors, posted, message: (data: unknown) => receive({ data }) }
}

for (const name of ['probe:%s', 'probe:%d', 'probe:%j', 'probe:%c', 'probe:%%']) {
  test(`worker event diagnostic preserves literal ${name}, error and routing`, () => {
    const harness = workerHarness()
    const error = new Error('anonymous format canary')
    const payloads: unknown[] = []
    const unsubscribeFailure = harness.bridge.on(name, () => {
      throw error
    })
    const unsubscribeLater = harness.bridge.on(name, (payload) => payloads.push(payload))
    harness.message({ type: 'event', name, payload: { canary: true } })
    expect(harness.errors).toHaveLength(1)
    expect(harness.errors[0]![0]).toBe('[bridge] event handler failed: %s')
    expect(harness.errors[0]![1]).toBe(name)
    expect(harness.errors[0]![2]).toBe(error)
    expect(format(...harness.errors[0]!)).toContain(name)
    expect(payloads).toEqual([{ canary: true }])
    unsubscribeFailure()
    harness.message({ type: 'event', name, payload: { afterFailureDisposal: true } })
    expect(harness.errors).toHaveLength(1)
    expect(payloads).toEqual([{ canary: true }, { afterFailureDisposal: true }])
    unsubscribeLater()
    harness.message({ type: 'event', name, payload: { afterAllDisposal: true } })
    expect(payloads).toHaveLength(2)
  })
}

test('the actual Bun console preserves the literal event name and diagnostic error', () => {
  const script = `
    let receive;
    const self = { addEventListener(_event, handler) { receive = handler; }, postMessage() {} };
    ${javascript}
    const bridge = new PostMessageBridge();
    bridge.on('probe:%s', () => { throw new Error('anonymous-format-canary'); });
    receive({ data: { type: 'event', name: 'probe:%s', payload: null } });
  `
  const result = Bun.spawnSync([process.execPath, '--eval', script])
  expect(result.exitCode).toBe(0)
  const output = new TextDecoder().decode(result.stderr)
  expect(output).toContain('[bridge] event handler failed: probe:%s')
  expect(output).toContain('anonymous-format-canary')
})

test('unregistered or malformed worker events do not invoke handlers or diagnostics', () => {
  const harness = workerHarness()
  const payloads: unknown[] = []
  harness.bridge.on('registered', (payload) => payloads.push(payload))
  for (const message of [null, 'invalid', {}, { type: 'event', name: 'unknown:%s' }]) {
    harness.message(message)
  }
  expect(payloads).toEqual([])
  expect(harness.errors).toEqual([])
})

test('host responses and actions retain their existing worker-message contract', async () => {
  const harness = workerHarness()
  const response = harness.bridge.requestHost('canary', { local: true })
  expect(harness.posted[0]).toEqual([
    { type: 'host-request', requestId: 1, method: 'canary', params: { local: true } },
    [],
  ])
  harness.message({ type: 'host-response', requestId: 1, success: true, payload: { ok: true } })
  expect(await response).toEqual({ ok: true })
  harness.bridge.sendAction('local-canary', { value: 1 })
  expect(harness.posted[1]).toEqual([
    { type: 'action', action: 'local-canary', payload: { value: 1 } },
    [],
  ])
  expect(harness.errors).toEqual([])
})
