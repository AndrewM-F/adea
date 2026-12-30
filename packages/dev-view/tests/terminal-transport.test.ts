// Issue #396 client transport: exactly-once ordered delivery, duplicate and
// gap guards, bounded input queue with backpressure, reconnect backoff,
// heartbeat timeout, suspend/resume, and explicit resync (never a silent
// counter advance). Mechanics adapted from bb's transport with the
// authenticated grant path in place of its URL.
import { afterEach, beforeEach, describe, expect, jest, test } from 'bun:test'

import type { DevStreamFrame } from '@adea-ai/types/dev-runtime'
import {
  createTerminalTransport,
  DEFAULT_TRANSPORT_LIMITS,
  type TerminalAttachContext,
  type TerminalStreamSocket,
} from '../src/terminal/transport'
import { pause } from './until'

// Timers run on a fake clock that `pause` moves, so nothing here waits in real time.
beforeEach(() => {
  jest.useFakeTimers()
})
afterEach(() => {
  jest.useRealTimers()
})

type FakeServer = {
  context: TerminalAttachContext
  frames: DevStreamFrame[]
  closed: Array<{ code: number; reason: string }>
  deliver: (frame: DevStreamFrame) => void
  close: (code: number, reason: string) => void
  bufferedAmount: number
}

type HarnessOptions = {
  generations?: number[]
  sequences?: string[]
  bufferedAmounts?: number[]
  synchronousFrames?: DevStreamFrame[][]
  synchronousSendFrames?: Array<{
    attempt: number
    type: DevStreamFrame['type']
    frame: DevStreamFrame
  }>
  connectFailures?: unknown[]
  heartbeatMode?: 'bidirectional' | 'server_only'
  deferOutputCompletion?: boolean
  grid?: () => Readonly<{ cols: number; rows: number }>
  sendFailures?: Array<{
    attempt: number
    type: DevStreamFrame['type']
    afterDelivery?: boolean
  }>
}

function makeHarness(
  limitOverrides: Partial<typeof DEFAULT_TRANSPORT_LIMITS> = {},
  harnessOptions: HarnessOptions = {}
) {
  let server: FakeServer | null = null
  let connectAttempt = 0
  // Liveness is judged against this clock, which only the test moves. The fake server never
  // sends heartbeats, so on the wall clock a loaded runner could outlive the heartbeat window
  // mid-test and silently swap in a fresh socket. A test about liveness advances it explicitly.
  let clockMs = 0
  const sockets: FakeServer[] = []
  const contexts: TerminalAttachContext[] = []
  const output: Array<{ sequence: string; text: string }> = []
  /** Output and repaint resets, in the order the terminal would see them. */
  const timeline: string[] = []
  const completions: Array<() => void> = []
  const states: string[] = []
  const gaps: Array<{ expected: string; received: string }> = []
  const resyncs: string[] = []
  const overflows: number[] = []
  const errors: Array<{ code: string; retryable: boolean; message: string }> = []

  function connect(
    handlers: {
      onFrame: (frame: DevStreamFrame) => void
      onClose: () => void
    },
    context: TerminalAttachContext
  ): TerminalStreamSocket {
    const attempt = connectAttempt++
    contexts.push(context)
    const connectFailure = harnessOptions.connectFailures?.[attempt]
    if (connectFailure !== undefined) throw connectFailure
    const generation = harnessOptions.generations?.[attempt] ?? 1
    const fake: FakeServer = {
      context,
      frames: [],
      closed: [],
      bufferedAmount: harnessOptions.bufferedAmounts?.[attempt] ?? 0,
      deliver: (frame) => queueMicrotask(() => handlers.onFrame(frame)),
      close: (code, reason) => {
        fake.closed.push({ code, reason })
        queueMicrotask(() => handlers.onClose())
      },
    }
    server = fake
    sockets.push(fake)
    const socket: TerminalStreamSocket = {
      get bufferedAmount() {
        return fake.bufferedAmount
      },
      get open() {
        return true
      },
      send: (frame) => {
        const synchronousFrame = harnessOptions.synchronousSendFrames?.find(
          (candidate) => candidate.attempt === attempt && candidate.type === frame.type
        )
        if (synchronousFrame) handlers.onFrame(synchronousFrame.frame)
        const sendFailure = harnessOptions.sendFailures?.find(
          (candidate) => candidate.attempt === attempt && candidate.type === frame.type
        )
        if (sendFailure?.afterDelivery) fake.frames.push(frame)
        if (sendFailure) throw new Error('fake socket send failed')
        fake.frames.push(frame)
      },
      close: (code, reason) => fake.close(code, reason),
    }
    const immediate = harnessOptions.synchronousFrames?.[attempt]
    const opened: DevStreamFrame = {
      type: 'opened',
      protocol: 'terminal-bytes-v1',
      generation,
      nextSequence: harnessOptions.sequences?.[attempt] ?? context.fromSequence,
    }
    if (immediate) {
      for (const frame of immediate) handlers.onFrame(frame)
    } else {
      queueMicrotask(() => handlers.onFrame(opened))
    }
    return socket
  }

  const transport = createTerminalTransport({
    connect,
    heartbeatMode: harnessOptions.heartbeatMode,
    grid: harnessOptions.grid,
    onOutput: (sequence, bytes, parsed) => {
      const text = new TextDecoder().decode(bytes)
      output.push({ sequence, text })
      timeline.push(`output ${text}`)
      if (harnessOptions.deferOutputCompletion) completions.push(parsed)
      else parsed()
    },
    onRepaint: () => timeline.push('reset'),
    onConnectionState: (state) => states.push(state),
    onConnectionError: (error) => errors.push(error),
    onSequenceGap: (expected, received) => gaps.push({ expected, received }),
    onResyncRequired: (anchor) => resyncs.push(anchor),
    onInputOverflow: (max) => overflows.push(max),
    now: () => clockMs,
    limits: {
      reconnectBaseMs: 4,
      reconnectMaxMs: 8,
      heartbeatIntervalMs: 20,
      heartbeatUnhealthyAfterMs: 60,
      ...limitOverrides,
    },
  })

  return {
    transport,
    advanceClock(ms: number) {
      clockMs += ms
    },
    get server() {
      return server
    },
    sockets,
    contexts,
    output,
    timeline,
    completions,
    states,
    gaps,
    resyncs,
    overflows,
    errors,
  }
}

function data(sequence: string, text: string): DevStreamFrame {
  return { type: 'data', sequence, bytes: new TextEncoder().encode(text) }
}

/** One KiB of output, as the host frames it. */
function kibibyteFrame(index: number): DevStreamFrame {
  return { type: 'data', sequence: String(index), bytes: new Uint8Array(1024).fill(65) }
}

function openedFrame(nextSequence: string): DevStreamFrame {
  return { type: 'opened', protocol: 'terminal-bytes-v1', generation: 1, nextSequence }
}

/** Everything written to the renderer so far, whatever the write boundaries were. */
function outputText(harness: { output: ReadonlyArray<{ text: string }> }): string {
  return harness.output.map((entry) => entry.text).join('')
}

async function waitFor(condition: () => boolean, description: string): Promise<void> {
  const deadline = Date.now() + 1_000
  while (!condition()) {
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${description}`)
    await pause(1)
  }
}

describe('terminal transport', () => {
  test('uses the first authenticated open generation for queued input and resize', async () => {
    const harness = makeHarness()
    harness.transport.start('7')
    expect(harness.contexts).toEqual([{ fromSequence: '7' }])
    expect(harness.transport.write(new TextEncoder().encode('queued'))).toBe(true)
    harness.transport.resize(100, 30)
    expect(harness.server!.frames).toEqual([])

    await pause(5)

    expect(harness.server!.frames).toContainEqual({
      type: 'input',
      sequence: '0',
      generation: 1,
      bytes: new TextEncoder().encode('queued'),
    })
    expect(harness.server!.frames).toContainEqual({
      type: 'resize',
      sequence: '0',
      generation: 1,
      cols: 100,
      rows: 30,
    })
    harness.transport.dispose()
  })

  // #348 Q36: Core replays the screen at the size a viewer attaches with. The pane fits before it
  // starts the stream, so the attach carries that size instead of resizing after the replay.
  test('the attach carries the size the pane reported before it started, and the newest after', async () => {
    const harness = makeHarness()
    harness.transport.resize(100, 30)
    harness.transport.start('0')
    expect(harness.contexts).toEqual([{ fromSequence: '0', size: { cols: 100, rows: 30 } }])
    await pause(5)
    harness.transport.resize(90, 20)
    harness.server!.close(1006, 'network flap')
    await waitFor(() => harness.contexts.length === 2, 'the reconnect')
    expect(harness.contexts[1]).toEqual({
      fromSequence: '0',
      generation: 1,
      size: { cols: 90, rows: 20 },
    })
    harness.transport.dispose()
  })

  test('reconnect supplies the accepted cursor and last verified generation', async () => {
    const harness = makeHarness()
    harness.transport.start('10')
    await pause(5)
    harness.server!.deliver(data('10', 'accepted'))
    await pause(5)
    harness.server!.close(1006, 'network flap')
    await waitFor(() => harness.contexts.length === 2, 'the reconnect')

    expect(harness.contexts[0]).toEqual({ fromSequence: '10' })
    expect(harness.contexts[1]).toEqual({ fromSequence: '11', generation: 1 })
    harness.transport.dispose()
  })

  test('synchronous replay is acknowledged after connect returns its socket', async () => {
    const harness = makeHarness(
      {},
      {
        synchronousFrames: [
          [
            {
              type: 'opened',
              protocol: 'terminal-bytes-v1',
              generation: 4,
              nextSequence: '0',
            },
            data('0', 'synchronous replay'),
          ],
        ],
      }
    )
    harness.transport.start('0')

    expect(harness.output.map((entry) => entry.text)).toEqual(['synchronous replay'])
    // Acks are batched for a few milliseconds.
    await pause(20)
    expect(harness.sockets[0]!.frames).toContainEqual({
      type: 'ack',
      throughSequence: '0',
      availableCreditBytes: new TextEncoder().encode('synchronous replay').byteLength,
    })
    harness.transport.dispose()
  })

  test('stale socket frames and closes cannot affect the replacement connection', async () => {
    const harness = makeHarness()
    harness.transport.start('0')
    await pause(5)
    const stale = harness.sockets[0]!
    stale.close(1006, 'network flap')
    await waitFor(
      () => harness.sockets.length === 2 && harness.transport.snapshot().state === 'open',
      'the replacement connection'
    )
    expect(harness.sockets).toHaveLength(2)

    stale.deliver(data('0', 'must be ignored'))
    stale.close(1006, 'late old close')
    await pause(10)

    expect(harness.output).toEqual([])
    expect(harness.transport.snapshot().nextOutputSeq).toBe('0')
    expect(harness.transport.snapshot().state).toBe('open')
    expect(harness.sockets).toHaveLength(2)
    harness.transport.dispose()
  })

  test('a new authenticated generation resets the output cursor before accepting data', async () => {
    const harness = makeHarness({}, { generations: [3, 4], sequences: ['0', '0'] })
    harness.transport.start('0')
    await waitFor(() => harness.transport.snapshot().state === 'open', 'initial stream open')
    harness.sockets[0]!.deliver(data('0', 'generation three'))
    await waitFor(() => harness.output.length === 1, 'first generation output')
    harness.sockets[0]!.close(1006, 'network flap')
    await waitFor(
      () => harness.contexts.length === 2 && harness.transport.snapshot().state === 'open',
      'reconnected stream open'
    )

    expect(harness.contexts[1]).toEqual({ fromSequence: '1', generation: 3 })
    expect(harness.transport.snapshot().state).toBe('open')
    expect(harness.transport.snapshot().nextOutputSeq).toBe('0')
    harness.sockets[1]!.deliver(data('0', 'generation four'))
    await waitFor(() => harness.output.length === 2, 'new generation output')
    expect(harness.output.map((entry) => entry.text)).toEqual([
      'generation three',
      'generation four',
    ])
    expect(harness.transport.snapshot().nextOutputSeq).toBe('1')
    expect(harness.transport.write(new Uint8Array([1]))).toBe(true)
    expect(harness.sockets[1]!.frames).toContainEqual({
      type: 'input',
      sequence: '0',
      generation: 4,
      bytes: new Uint8Array([1]),
    })
    harness.transport.dispose()
  })

  // Bug hunt 2026-12-25: the restarted terminal's shell was drawn over the old one's screen and
  // kept its modes (an alternate screen, mouse reports).
  test('a new generation starts on a cleared screen', async () => {
    const harness = makeHarness({}, { generations: [3, 4], sequences: ['0', '0'] })
    harness.transport.start('0')
    await waitFor(() => harness.transport.snapshot().state === 'open', 'initial stream open')
    harness.sockets[0]!.deliver(data('0', 'old shell'))
    await waitFor(() => harness.output.length === 1, 'first generation output')
    harness.sockets[0]!.close(1006, 'network flap')
    await waitFor(
      () => harness.contexts.length === 2 && harness.transport.snapshot().state === 'open',
      'reconnected stream open'
    )
    harness.sockets[1]!.deliver(data('0', 'new shell'))
    await waitFor(() => harness.output.length === 2, 'new generation output')
    expect(harness.timeline).toEqual(['output old shell', 'reset', 'output new shell'])
    harness.transport.dispose()
  })

  test('a changed generation drops queued old-generation input but keeps the fresh stream usable', async () => {
    const full = 2 * 1024 * 1024
    const harness = makeHarness({}, { generations: [3, 4], sequences: ['0', '0'] })
    harness.transport.start('0')
    await waitFor(() => harness.transport.snapshot().state === 'open', 'generation three open')
    harness.sockets[0]!.bufferedAmount = full
    expect(harness.transport.write(new TextEncoder().encode('belongs to generation three'))).toBe(
      true
    )
    harness.sockets[0]!.close(1006, 'network flap')
    await waitFor(
      () => harness.errors.some((error) => error.code === 'stale_generation'),
      'generation four open and old input discarded'
    )

    expect(harness.sockets).toHaveLength(2)
    expect(harness.transport.snapshot()).toMatchObject({ state: 'open', pendingInputBytes: 0 })
    expect(harness.errors).toContainEqual(
      expect.objectContaining({ code: 'stale_generation', retryable: false })
    )
    expect(harness.sockets[1]!.frames.filter((frame) => frame.type === 'input')).toHaveLength(0)

    harness.sockets[1]!.deliver(data('0', 'new generation output'))
    await waitFor(() => harness.output.length === 1, 'new generation output')
    expect(harness.output.map((entry) => entry.text)).toEqual(['new generation output'])
    expect(harness.transport.write(new TextEncoder().encode('new input'))).toBe(true)
    expect(harness.sockets[1]!.frames).toContainEqual({
      type: 'input',
      sequence: '0',
      generation: 4,
      bytes: new TextEncoder().encode('new input'),
    })
    harness.transport.dispose()
  })

  test('an opened cursor mismatch cannot authorize the stream', () => {
    const harness = makeHarness(
      {},
      {
        synchronousFrames: [
          [
            {
              type: 'opened',
              protocol: 'terminal-bytes-v1',
              generation: 1,
              nextSequence: '1',
            },
          ],
        ],
      }
    )
    harness.transport.start('0')

    expect(harness.transport.snapshot().state).toBe('closed')
    expect(harness.transport.write(new Uint8Array([1]))).toBe(false)
    expect(harness.sockets[0]!.frames.filter((frame) => frame.type === 'input')).toHaveLength(0)
    expect(harness.errors[0]).toMatchObject({ code: 'sequence_gap', retryable: false })
    harness.transport.dispose()
  })

  test('an incompatible protocol or malformed generation cannot authorize writes', () => {
    const openedFrames: Array<{ frame: DevStreamFrame; code: string }> = [
      {
        frame: {
          type: 'opened',
          protocol: 'browser-frames-v1',
          generation: 1,
          nextSequence: '0',
        },
        code: 'unsupported_version',
      },
      {
        frame: {
          type: 'opened',
          protocol: 'terminal-bytes-v1',
          generation: -1,
          nextSequence: '0',
        },
        code: 'stale_generation',
      },
    ]
    for (const candidate of openedFrames) {
      const harness = makeHarness({}, { synchronousFrames: [[candidate.frame]] })
      harness.transport.start('0')

      expect(harness.transport.snapshot().state).toBe('closed')
      expect(harness.transport.write(new Uint8Array([1]))).toBe(false)
      expect(harness.sockets[0]!.frames.filter((frame) => frame.type === 'input')).toHaveLength(0)
      expect(harness.errors[0]).toMatchObject({ code: candidate.code, retryable: false })
      harness.transport.dispose()
    }
  })

  test('nonretryable permission and generation errors stop reconnecting', async () => {
    for (const code of ['permission_denied', 'stale_generation'] as const) {
      const harness = makeHarness()
      harness.transport.start('0')
      await pause(5)
      harness.server!.deliver({
        type: 'error',
        error: { code, retryable: false, message: 'attach refused' },
      })
      await pause(25)

      expect(harness.errors).toContainEqual({ code, retryable: false, message: 'attach refused' })
      expect(harness.transport.snapshot().state).toBe('closed')
      expect(harness.sockets).toHaveLength(1)
      harness.transport.dispose()
    }
  })

  test('synchronous typed connect failures stop or retry without leaving a stuck attach', async () => {
    const denied = makeHarness(
      {},
      {
        connectFailures: [
          { code: 'permission_denied', retryable: false, message: 'attach refused' },
        ],
      }
    )
    denied.transport.start('0')
    expect(denied.transport.snapshot().state).toBe('closed')
    expect(denied.errors).toContainEqual({
      code: 'permission_denied',
      retryable: false,
      message: 'attach refused',
    })
    await pause(20)
    expect(denied.contexts).toHaveLength(1)
    denied.transport.dispose()

    const temporary = makeHarness(
      {},
      {
        connectFailures: [
          { code: 'timeout', retryable: true, message: 'temporary attach failure' },
        ],
      }
    )
    temporary.transport.start('0')
    await waitFor(
      () => temporary.contexts.length === 2 && temporary.transport.snapshot().state === 'open',
      'the retried attach'
    )
    expect(temporary.contexts).toHaveLength(2)
    expect(temporary.transport.snapshot().state).toBe('open')
    expect(temporary.errors).toContainEqual({
      code: 'timeout',
      retryable: true,
      message: 'temporary attach failure',
    })
    temporary.transport.dispose()

    const malformed = makeHarness(
      {},
      { connectFailures: [new Error('do not expose adapter details')] }
    )
    malformed.transport.start('0')
    expect(malformed.transport.snapshot().state).toBe('closed')
    expect(malformed.errors).toEqual([
      {
        code: 'runtime_node_unavailable',
        retryable: false,
        message: 'terminal stream connection could not be opened',
      },
    ])
    malformed.transport.dispose()
  })

  test('failed control sends best-effort close their socket before reconnecting', async () => {
    for (const frameType of ['ack', 'resize', 'heartbeat'] as const) {
      const harness = makeHarness(
        { heartbeatIntervalMs: 5, heartbeatUnhealthyAfterMs: 10_000 },
        { sendFailures: [{ attempt: 0, type: frameType }] }
      )
      if (frameType === 'resize') harness.transport.resize(100, 30)
      harness.transport.start('0')
      await pause(5)
      if (frameType === 'ack') {
        harness.server!.deliver(data('0', 'ack trigger'))
        // Acks are batched for a few milliseconds before the send.
        await pause(20)
      }
      if (frameType === 'heartbeat') {
        await waitFor(() => harness.sockets[0]!.closed.length > 0, 'the failed heartbeat send')
      }

      expect(harness.sockets[0]!.closed).toContainEqual({
        code: 4001,
        reason: `${frameType} send failed`,
      })
      await waitFor(() => harness.sockets.length >= 2, 'the reconnect')
      expect(harness.sockets.length).toBeGreaterThanOrEqual(2)
      harness.transport.dispose()
    }
  })

  test('server-only mode answers each host heartbeat with a no-credit ack', async () => {
    const harness = makeHarness({}, { heartbeatMode: 'server_only' })
    harness.transport.start('0')
    await pause(1)
    harness.server!.deliver({
      type: 'heartbeat',
      observedAt: new Date().toISOString(),
      throughSequence: '0',
    })
    await waitFor(
      () => harness.server!.frames.some((frame) => frame.type === 'ack'),
      'the keepalive ack'
    )
    expect(harness.server!.frames.filter((frame) => frame.type === 'ack')).toEqual([
      { type: 'ack', throughSequence: '0', availableCreditBytes: 0 },
    ])
    // After output, the keepalive names the last sequence taken and still returns no credit
    // beyond what the output's own ack returned.
    harness.server!.deliver(data('0', 'hello'))
    harness.server!.deliver({
      type: 'heartbeat',
      observedAt: new Date().toISOString(),
      throughSequence: '0',
    })
    await waitFor(
      () => harness.server!.frames.filter((frame) => frame.type === 'ack').length >= 2,
      'the next ack'
    )
    const acks = harness.server!.frames.filter((frame) => frame.type === 'ack')
    expect(acks.at(-1)).toEqual({ type: 'ack', throughSequence: '0', availableCreditBytes: 5 })
    harness.transport.dispose()
  })

  test('server-only heartbeat mode listens and enforces timeout without sending a client heartbeat', async () => {
    const harness = makeHarness(
      { heartbeatIntervalMs: 10, heartbeatUnhealthyAfterMs: 50 },
      { heartbeatMode: 'server_only' }
    )
    harness.transport.start('0')
    // Two heartbeat ticks (every 10ms) pass; neither may send a client heartbeat.
    await pause(25)

    expect(harness.server!.frames.filter((frame) => frame.type === 'heartbeat')).toHaveLength(0)
    harness.advanceClock(40)
    harness.server!.deliver({
      type: 'heartbeat',
      observedAt: new Date().toISOString(),
      throughSequence: '0',
    })
    // `deliver` hops a microtask; let the heartbeat land at clock 40 before moving on.
    await pause(0)
    // 80ms after open but 40ms after the host's heartbeat: that heartbeat kept it healthy.
    harness.advanceClock(40)
    await pause(25)
    expect(harness.contexts).toHaveLength(1)

    // Listening continues in server-only mode: when the host stops sending
    // heartbeats, the client still times out and requests a fresh grant.
    harness.advanceClock(11)
    await waitFor(() => harness.contexts.length >= 2, 'the heartbeat-timeout reconnect')
    expect(harness.contexts.length).toBeGreaterThanOrEqual(2)
    expect(harness.sockets.flatMap((socket) => socket.frames)).not.toContainEqual(
      expect.objectContaining({ type: 'heartbeat' })
    )
    harness.transport.dispose()
  })

  test('an attach whose opened frame was lost with the event connection is tried again', async () => {
    const harness = makeHarness(
      { heartbeatIntervalMs: 10, heartbeatUnhealthyAfterMs: 50 },
      { heartbeatMode: 'server_only', synchronousFrames: [[]] }
    )
    harness.transport.start('0')
    harness.advanceClock(40)
    await pause(25)
    expect(harness.states).toEqual(['connecting'])
    expect(harness.contexts).toHaveLength(1)

    harness.advanceClock(11)
    await pause(25)
    expect(harness.contexts).toHaveLength(2)
    expect(harness.states.at(-1)).toBe('open')
    harness.transport.dispose()
  })

  test('a heartbeat past the last output received reports the lost output of a quiet terminal', async () => {
    const harness = makeHarness({}, { heartbeatMode: 'server_only' })
    harness.transport.start('0')
    await pause(5)
    const heartbeat = (throughSequence: string) =>
      harness.server!.deliver({
        type: 'heartbeat',
        observedAt: new Date().toISOString(),
        throughSequence,
      })
    heartbeat('0')
    harness.server!.deliver(data('0', 'Working'))
    harness.server!.deliver(data('1', '…'))
    heartbeat('1')
    await pause(5)
    expect(harness.gaps).toEqual([])

    // Frames 2 and 3 were sent while the page's event connection was down.
    heartbeat('3')
    await pause(5)
    expect(harness.gaps).toEqual([{ expected: '2', received: '3' }])
    harness.transport.dispose()
  })

  test('retryable stream errors reconnect with the same cursor and generation', async () => {
    const harness = makeHarness()
    harness.transport.start('0')
    await pause(5)
    harness.server!.deliver(data('0', 'kept'))
    await pause(5)
    harness.server!.deliver({
      type: 'error',
      error: { code: 'timeout', retryable: true, message: 'temporary failure' },
    })
    await waitFor(
      () => harness.contexts.length === 2 && harness.transport.snapshot().state === 'open',
      'the reconnect'
    )

    expect(harness.contexts[1]).toEqual({ fromSequence: '1', generation: 1 })
    expect(harness.transport.snapshot().state).toBe('open')
    harness.transport.dispose()
  })

  test('delivers replay and live output exactly once in order', async () => {
    const harness = makeHarness()
    harness.transport.start('0')
    harness.server!.deliver(data('0', 'one '))
    harness.server!.deliver(data('1', 'two'))
    await waitFor(() => harness.output.length === 2, 'replayed output')
    expect(harness.output.map((entry) => entry.text)).toEqual(['one ', 'two'])
    // A duplicate replay is dropped, never rendered twice.
    harness.server!.deliver(data('1', 'two'))
    harness.server!.deliver(data('2', ' three'))
    await waitFor(() => harness.output.length === 3, 'live output')
    expect(harness.output.map((entry) => entry.text)).toEqual(['one ', 'two', ' three'])
    // The output taken is acknowledged back to the server: one ack covers every chunk taken in
    // its batch, returns their credit, and names the last sequence.
    await pause(20)
    const acks = harness.server!.frames.filter((frame) => frame.type === 'ack')
    expect(acks.at(-1)).toMatchObject({ throughSequence: '2' })
    const credit = acks.reduce(
      (total, frame) => total + (frame as { availableCreditBytes: number }).availableCreditBytes,
      0
    )
    expect(credit).toBe(new TextEncoder().encode('one two three').byteLength)
    expect(harness.transport.snapshot().unackedBytes).toBe(0)
    harness.transport.dispose()
  })

  test('a burst of output is acknowledged in parser batches, not per incoming frame', async () => {
    const harness = makeHarness()
    harness.transport.start('0')
    await pause(5)
    const before = harness.server!.frames.filter((frame) => frame.type === 'ack').length
    for (let index = 0; index < 50; index += 1) harness.server!.deliver(data(String(index), 'x'))
    await waitFor(() => outputText(harness) === 'x'.repeat(50), 'the burst')
    await waitFor(
      () => harness.server!.frames.filter((frame) => frame.type === 'ack').length > before,
      'the burst ack'
    )
    await pause(30)
    const acks = harness.server!.frames.filter((frame) => frame.type === 'ack').slice(before)
    expect(acks.at(-1)).toMatchObject({ throughSequence: '49' })
    expect(acks.length).toBeLessThanOrEqual(2)
    expect(acks.reduce((total, ack) => total + ack.availableCreditBytes, 0)).toBe(50)
    expect(harness.transport.snapshot().unackedBytes).toBe(0)
    harness.transport.dispose()
  })

  test('a full window issues no credit while the renderer parser is paused', async () => {
    const window = Array.from({ length: 1024 }, (_, index) => kibibyteFrame(index))
    const harness = makeHarness(
      {},
      {
        heartbeatMode: 'server_only',
        deferOutputCompletion: true,
        synchronousFrames: [[openedFrame('0'), ...window]],
      }
    )
    harness.transport.start('0')
    harness.transport.flushOutput()
    const acks = () => harness.server!.frames.filter((frame) => frame.type === 'ack')
    harness.server!.deliver({
      type: 'heartbeat',
      throughSequence: '1023',
      observedAt: new Date(0).toISOString(),
    })
    await waitFor(() => acks().length === 1, 'the no-credit liveness acknowledgement')
    expect(acks()).toEqual([{ type: 'ack', throughSequence: '0', availableCreditBytes: 0 }])
    expect(harness.transport.snapshot().unackedBytes).toBe(1024 * 1024)
    // Xterm parses the immediate write and each joined write in order.
    const [first, ...rest] = harness.completions
    first!()
    for (const completed of rest) completed()
    first!() // An accidental duplicate callback must not double-count.
    await waitFor(() => acks().at(-1)?.throughSequence === '1023', 'the final parsed sequence')
    expect(acks().reduce((total, ack) => total + ack.availableCreditBytes, 0)).toBe(1024 * 1024)
    expect(harness.transport.snapshot().unackedBytes).toBe(0)
    harness.transport.dispose()
  })

  test('delayed callbacks from old writes do not acknowledge the repaint stream', async () => {
    const harness = makeHarness(
      {},
      {
        deferOutputCompletion: true,
        synchronousFrames: [
          [openedFrame('0'), data('0', 'old '), data('1', 'screen')],
          [openedFrame('5'), data('5', 'repaint')],
        ],
      }
    )
    harness.transport.start('0')
    harness.transport.resyncFrom('5')
    expect(harness.timeline).toEqual(['output old ', 'output screen', 'reset', 'output repaint'])
    const [previous, held, repaint] = harness.completions
    previous!()
    held!()
    await pause(25)
    expect(harness.server!.frames.filter((frame) => frame.type === 'ack')).toEqual([])
    expect(harness.transport.snapshot().unackedBytes).toBe(7)
    repaint!()
    await waitFor(() => harness.transport.snapshot().unackedBytes === 0, 'parsed repaint')
    expect(harness.server!.frames.filter((frame) => frame.type === 'ack')).toEqual([
      { type: 'ack', throughSequence: '5', availableCreditBytes: 7 },
    ])
    harness.transport.dispose()
  })

  test('output that arrives within one frame is written at once, then once more when the frame paints', async () => {
    const harness = makeHarness()
    harness.transport.start('0')
    await pause(5)
    for (let index = 0; index < 50; index += 1) harness.server!.deliver(data(String(index), 'x'))
    await waitFor(() => outputText(harness) === 'x'.repeat(50), 'the held output')
    // The first chunk was not held back; the other 49 were joined into one write.
    expect(harness.output.map((entry) => entry.text)).toEqual(['x', 'x'.repeat(49)])
    expect(harness.output.at(-1)?.sequence).toBe('49')
    harness.transport.dispose()
  })

  test('output held for a frame is written before the repaint resets the screen', () => {
    const harness = makeHarness(
      {},
      {
        synchronousFrames: [
          [openedFrame('0'), data('0', 'old '), data('1', 'screen')],
          [openedFrame('5'), data('5', 'repaint')],
        ],
      }
    )
    harness.transport.start('0')
    // Synchronous frames: the first chunk is written at once, the second waits for its frame.
    expect(harness.timeline).toEqual(['output old '])
    harness.transport.resyncFrom('5')
    expect(harness.timeline).toEqual(['output old ', 'output screen', 'reset', 'output repaint'])
    harness.transport.dispose()
  })

  test('output held for a frame is written before the transport is disposed', () => {
    const harness = makeHarness(
      {},
      { synchronousFrames: [[openedFrame('0'), data('0', 'kept '), data('1', 'too')]] }
    )
    harness.transport.start('0')
    expect(outputText(harness)).toBe('kept ')
    harness.transport.dispose()
    expect(outputText(harness)).toBe('kept too')
    expect(harness.output).toHaveLength(2)
  })

  test('a direct write follows the held output once the transport flushes it first', () => {
    const harness = makeHarness(
      {},
      { synchronousFrames: [[openedFrame('0'), data('0', 'a'), data('1', 'b')]] }
    )
    harness.transport.start('0')
    expect(outputText(harness)).toBe('a')
    harness.transport.flushOutput()
    expect(harness.timeline).toEqual(['output a', 'output b'])
    harness.transport.dispose()
  })

  test('held output is copied into one bounded batch buffer and keeps caller buffers private', () => {
    const original = Array.from({ length: 64 }, (_, index) => {
      const bytes = new Uint8Array(1024)
      for (let i = 0; i < bytes.length; i++) bytes[i] = 33 + ((index * 31 + i) % 90)
      return bytes
    })
    const frames = original.map((bytes, index): DevStreamFrame => ({
      type: 'data',
      sequence: String(index),
      bytes,
    }))
    const expected = original.map((bytes) => new TextDecoder().decode(bytes)).join('')
    const harness = makeHarness({}, { synchronousFrames: [[openedFrame('0'), ...frames]] })
    const RealUint8Array = globalThis.Uint8Array
    const originalSlice = RealUint8Array.prototype.slice
    let allocations = 0
    let allocatedBytes = 0
    RealUint8Array.prototype.slice = function (this: Uint8Array, start?: number, end?: number) {
      const sliced = originalSlice.call(this, start, end)
      allocations += 1
      allocatedBytes += sliced.byteLength
      return sliced
    } as typeof originalSlice
    globalThis.Uint8Array = new Proxy(RealUint8Array, {
      construct(target, args, newTarget) {
        const length = typeof args[0] === 'number' ? args[0] : (args[0]?.byteLength ?? 0)
        allocations += 1
        allocatedBytes += length
        return Reflect.construct(target, args, newTarget)
      },
    })
    try {
      harness.transport.start('0')
      // A caller may reuse its frame buffers once the frame was handled.
      for (const bytes of original) bytes.fill(0)
      harness.transport.flushOutput()
    } finally {
      globalThis.Uint8Array = RealUint8Array
      RealUint8Array.prototype.slice = originalSlice
    }
    // 64 frames: one immediate write, then 63 joined in one buffer; one slice and geometric
    // growth (1 KiB -> 4 KiB -> 16 KiB -> 64 KiB) instead of a slice per frame plus a join copy.
    expect(outputText(harness)).toBe(expected)
    expect(harness.output.map((entry) => entry.text.length)).toEqual([1024, 64512])
    expect(allocations).toBeLessThanOrEqual(8)
    expect(allocatedBytes).toBeLessThanOrEqual(96 * 1024)
    harness.transport.dispose()
  })

  test('a single held chunk is copied once and written without a second join buffer', () => {
    const harness = makeHarness(
      {},
      {
        synchronousFrames: [[openedFrame('0'), data('0', 'first'), data('1', 'second')]],
      }
    )
    const RealUint8Array = globalThis.Uint8Array
    const originalSlice = RealUint8Array.prototype.slice
    let allocations = 0
    let allocatedBytes = 0
    RealUint8Array.prototype.slice = function (this: Uint8Array, start?: number, end?: number) {
      const sliced = originalSlice.call(this, start, end)
      allocations += 1
      allocatedBytes += sliced.byteLength
      return sliced
    } as typeof originalSlice
    globalThis.Uint8Array = new Proxy(RealUint8Array, {
      construct(target, args, newTarget) {
        const length = typeof args[0] === 'number' ? args[0] : (args[0]?.byteLength ?? 0)
        allocations += 1
        allocatedBytes += length
        return Reflect.construct(target, args, newTarget)
      },
    })
    try {
      harness.transport.start('0')
      harness.transport.flushOutput()
    } finally {
      globalThis.Uint8Array = RealUint8Array
      RealUint8Array.prototype.slice = originalSlice
    }
    expect(outputText(harness)).toBe('firstsecond')
    expect(allocations).toBe(1)
    expect(allocatedBytes).toBe(6)
    harness.transport.dispose()
  })

  test('held output is written in chunks of at most 64 KiB, never held until its frame alone', () => {
    const frames = Array.from({ length: 200 }, (_, index) => kibibyteFrame(index))
    const harness = makeHarness({}, { synchronousFrames: [[openedFrame('0'), ...frames]] })
    harness.transport.start('0')
    // 200 KiB in one turn: the first KiB at once, then a write each time 64 KiB were held.
    expect(harness.output.map((entry) => entry.text.length)).toEqual([1024, 65536, 65536, 65536])
    harness.transport.dispose()
    expect(harness.output.map((entry) => entry.text.length)).toEqual([
      1024, 65536, 65536, 65536, 7168,
    ])
  })

  test('a sequence gap surfaces a resync request instead of advancing silently', async () => {
    const harness = makeHarness()
    harness.transport.start('0')
    await pause(5)
    harness.server!.deliver(data('3', 'skipped'))
    await pause(10)
    expect(harness.gaps).toEqual([{ expected: '0', received: '3' }])
    expect(harness.output).toEqual([])
    // The client re-anchors from the checkpoint and continues cleanly.
    harness.transport.resyncFrom('3')
    await pause(10)
    expect(harness.transport.snapshot().nextOutputSeq).toBe('3')
    harness.server!.deliver(data('3', 'after resync'))
    await pause(10)
    expect(harness.output.map((entry) => entry.text)).toEqual(['after resync'])
    harness.transport.dispose()
  })

  test('the screen is reset before the reattached stream draws its repaint', async () => {
    // Core opens a resynced stream with a full repaint of the current screen;
    // drawn over the old screen it duplicated or garbled what was shown.
    const harness = makeHarness()
    harness.transport.start('0')
    await pause(5)
    harness.server!.deliver(data('0', 'old screen'))
    await waitFor(() => harness.output.length === 1, 'the first output')
    harness.transport.resyncFrom('5')
    await pause(10)
    harness.server!.deliver(data('5', 'repaint'))
    harness.server!.deliver(data('6', 'more'))
    await waitFor(() => harness.output.length === 3, 'the reattached output')
    expect(harness.timeline).toEqual([
      'output old screen',
      'reset',
      'output repaint',
      'output more',
    ])
    harness.transport.dispose()
  })

  // The repaint places its cursor by row. In a grid that got narrower its long lines wrap, the
  // cursor lands on output, and the shell's redraw after the resize erased that row.
  test('a repaint for a width the grid no longer has is not drawn, and is asked for again', async () => {
    let grid = { cols: 78, rows: 30 }
    const harness = makeHarness({}, { grid: () => grid })
    harness.transport.resize(78, 30)
    harness.transport.start('0')
    await pause(5)
    harness.server!.deliver(data('0', 'shell at a prompt'))
    await pause(5)
    // The layout settles; the pane tells the terminal once the size has held for a moment.
    harness.server!.deliver(data('1', 'window title'))
    await pause(5)
    grid = { cols: 42, rows: 30 }
    harness.server!.deliver(data('2', 'laid out for 78'))
    await waitFor(() => harness.contexts.length === 2, 'the second attach')
    expect(harness.contexts[1]).toEqual({ fromSequence: '0', generation: 1, size: grid })
    await pause(5)
    harness.server!.deliver(data('0', 'shell again'))
    harness.server!.deliver(data('1', 'laid out for 42'))
    harness.server!.deliver(data('2', ', all of it'))
    await waitFor(() => harness.output.length >= 4, 'the repaint')
    await pause(20)
    expect(harness.timeline).toEqual([
      'output shell at a prompt',
      'output window title',
      'reset',
      'output shell again',
      'output laid out for 42, all of it',
    ])
    // Once drawn, the grid rewraps it by itself: a later resize never attaches again.
    grid = { cols: 60, rows: 30 }
    harness.server!.deliver(data('3', 'more'))
    await pause(10)
    expect(harness.contexts).toHaveLength(2)
    harness.transport.dispose()
  })

  test('a server resync frame carries the checkpoint anchor', async () => {
    const harness = makeHarness()
    harness.transport.start('0')
    await pause(5)
    harness.server!.deliver({ type: 'resync', reason: 'backpressure', checkpointSequence: '17' })
    await pause(10)
    expect(harness.resyncs).toEqual(['17'])
    harness.transport.dispose()
  })

  test('input beyond the queue bound is backpressure and never sent', async () => {
    const harness = makeHarness()
    harness.transport.start('0')
    await pause(5)
    const big = new Uint8Array(2 * 1024 * 1024)
    expect(harness.transport.write(big)).toBe(false)
    expect(harness.overflows).toEqual([1024 * 1024])
    expect(harness.server!.frames.filter((frame) => frame.type === 'input')).toHaveLength(0)
    harness.transport.dispose()
  })

  test('queued input drains through the high-water window', async () => {
    const harness = makeHarness()
    harness.transport.start('0')
    await pause(5)
    // First write rides the open socket; the second is queued.
    expect(harness.transport.write(new TextEncoder().encode('a'))).toBe(true)
    harness.server!.bufferedAmount = 2 * 1024 * 1024
    expect(harness.transport.write(new TextEncoder().encode('b'))).toBe(true)
    expect(harness.server!.frames.filter((frame) => frame.type === 'input')).toHaveLength(1)
    harness.server!.bufferedAmount = 0
    await waitFor(
      () => harness.server!.frames.filter((frame) => frame.type === 'input').length === 2,
      'the queued input to drain'
    )
    expect(harness.server!.frames.filter((frame) => frame.type === 'input').length).toBe(2)
    harness.transport.dispose()
  })

  test('queued input is snapshotted before the caller can mutate its byte buffer', async () => {
    const full = 2 * 1024 * 1024
    const harness = makeHarness({}, { bufferedAmounts: [full] })
    harness.transport.start('0')
    await pause(5)
    const bytes = new TextEncoder().encode('original input')
    expect(harness.transport.write(bytes)).toBe(true)
    bytes.fill(0x78)

    harness.server!.bufferedAmount = 0
    harness.server!.deliver(data('0', 'wake the queued input'))
    await pause(5)

    expect(harness.server!.frames.filter((frame) => frame.type === 'input')).toContainEqual({
      type: 'input',
      sequence: '0',
      generation: 1,
      bytes: new TextEncoder().encode('original input'),
    })
    harness.transport.dispose()
  })

  test('synchronous terminal error during send does not underflow discarded input accounting', async () => {
    const full = 2 * 1024 * 1024
    const harness = makeHarness(
      {},
      {
        bufferedAmounts: [full],
        synchronousSendFrames: [
          {
            attempt: 0,
            type: 'input',
            frame: {
              type: 'error',
              error: {
                code: 'stale_generation',
                retryable: false,
                message: 'terminal generation changed',
              },
            },
          },
        ],
      }
    )
    harness.transport.start('0')
    await pause(5)
    expect(harness.transport.write(new TextEncoder().encode('first'))).toBe(true)
    expect(harness.transport.write(new TextEncoder().encode('second'))).toBe(true)

    harness.server!.bufferedAmount = 0
    harness.server!.deliver(data('0', 'flush queued input'))
    await pause(5)

    expect(harness.errors).toContainEqual(expect.objectContaining({ code: 'stale_generation' }))
    expect(harness.server!.frames.filter((frame) => frame.type === 'input')).toHaveLength(1)
    expect(harness.transport.snapshot()).toMatchObject({ state: 'closed', pendingInputBytes: 0 })
    harness.transport.dispose()
  })

  test('an ambiguous input send failure is reported, closed, and never replayed', async () => {
    for (const queued of [false, true]) {
      const harness = makeHarness(
        {},
        { sendFailures: [{ attempt: 0, type: 'input', afterDelivery: true }] }
      )
      harness.transport.start('0')
      await pause(5)
      const bytes = new TextEncoder().encode('possibly delivered')
      if (queued) {
        harness.sockets[0]!.bufferedAmount = 2 * 1024 * 1024
        expect(harness.transport.write(bytes)).toBe(true)
        harness.sockets[0]!.bufferedAmount = 0
        await waitFor(
          () => harness.errors.some((error) => error.code === 'delivery_ambiguous'),
          'the queued send to fail'
        )
      } else {
        expect(harness.transport.write(bytes)).toBe(false)
      }

      expect(harness.errors).toContainEqual(
        expect.objectContaining({ code: 'delivery_ambiguous', retryable: false })
      )
      expect(harness.transport.snapshot()).toMatchObject({ state: 'closed', pendingInputBytes: 0 })
      expect(harness.sockets[0]!.frames.filter((frame) => frame.type === 'input')).toHaveLength(1)
      expect(harness.sockets[0]!.closed).toContainEqual(
        expect.objectContaining({ code: 1000, reason: 'delivery_ambiguous' })
      )
      await pause(25)
      expect(harness.sockets).toHaveLength(1)
      harness.transport.dispose()
    }
  })

  test('queued input keeps polling after reconnect when the new socket is backpressured', async () => {
    const full = 2 * 1024 * 1024
    const harness = makeHarness({}, { bufferedAmounts: [0, full] })
    harness.transport.start('0')
    await pause(5)
    harness.server!.bufferedAmount = full
    expect(harness.transport.write(new TextEncoder().encode('after-reconnect'))).toBe(true)
    harness.sockets[0]!.close(1006, 'network flap')
    await waitFor(
      () => harness.sockets.length === 2 && harness.transport.snapshot().state === 'open',
      'the replacement connection'
    )
    expect(harness.sockets).toHaveLength(2)
    expect(harness.sockets[1]!.frames.filter((frame) => frame.type === 'input')).toHaveLength(0)

    harness.sockets[1]!.bufferedAmount = 0
    // The drain poll, backed off to at most 100ms while the new socket was full, sends it.
    await waitFor(
      () => harness.sockets[1]!.frames.some((frame) => frame.type === 'input'),
      'the drain poll to send the queued input'
    )
    expect(harness.sockets[1]!.frames).toContainEqual({
      type: 'input',
      sequence: '0',
      generation: 1,
      bytes: new TextEncoder().encode('after-reconnect'),
    })
    harness.transport.dispose()
  })

  // The drain poll used to run at a flat 100Hz for as long as any input was
  // queued, which is ~50 wake-ups per keystroke burst against a full window
  // while nothing was draining. Two properties are pinned here: a `data` frame
  // (which returns credit) wakes the drain immediately, and a poll that makes
  // no progress backs off instead of retrying at the fast rate forever.
  test('a credit frame wakes queued input immediately and a stalled drain backs off', async () => {
    // The harness clock stands still, so the observation window below cannot be cut short
    // by a heartbeat timeout handing the test a brand-new fake socket with no frames.
    const harness = makeHarness()
    harness.transport.start('0')
    await pause(5)
    harness.transport.write(new TextEncoder().encode('a'))
    // Socket is full, so this one queues.
    harness.server!.bufferedAmount = 2 * 1024 * 1024
    expect(harness.transport.write(new TextEncoder().encode('b'))).toBe(true)
    expect(harness.server!.frames.filter((frame) => frame.type === 'input')).toHaveLength(1)

    // While the buffer stays full the poll retries with a growing interval
    // rather than at a flat 10ms, and still sends nothing.
    await pause(120)
    expect(harness.server!.frames.filter((frame) => frame.type === 'input')).toHaveLength(1)

    // A credit-returning data frame frees the window, and the queued byte goes
    // out on that frame's turn — no waiting for the fallback poll.
    harness.server!.bufferedAmount = 0
    harness.server!.deliver({ type: 'data', sequence: '0', bytes: new Uint8Array([7]) })
    // `deliver` hops a microtask, so let the frame land.
    await pause(5)
    expect(harness.server!.frames.filter((frame) => frame.type === 'input')).toHaveLength(2)
    harness.transport.dispose()
  })

  test('connection loss schedules bounded exponential reconnects and resumes the stream', async () => {
    const harness = makeHarness()
    harness.transport.start('0')
    await pause(5)
    expect(harness.states).toContain('open')
    harness.server!.close(1006, 'network flap')
    await pause(5)
    expect(harness.states).toContain('reconnecting')
    await waitFor(() => harness.sockets.length >= 2, 'the reconnect')
    // A fresh authenticated stream (new grant) replaced the dead socket.
    expect(harness.sockets.length).toBeGreaterThanOrEqual(2)
    expect(
      harness.transport.snapshot().state === 'open' ||
        harness.transport.snapshot().state === 'connecting'
    ).toBe(true)
    harness.transport.dispose()
  })

  test('a terminal-exit close code stops reconnection', async () => {
    const harness = makeHarness()
    harness.transport.start('0')
    await pause(5)
    harness.server!.deliver({ type: 'close', code: 'normal' })
    await pause(30)
    expect(harness.transport.snapshot().state).toBe('closed')
    expect(harness.sockets).toHaveLength(1)
  })

  // Bug hunt 2026-12-25: an agent started in the session moves its generation on, and the host
  // closes the pane's writer on the next key. The pane read "closed" while its shell still ran.
  test('a writer whose session moved on attaches again', async () => {
    const harness = makeHarness()
    harness.transport.start('0')
    await waitFor(() => harness.transport.snapshot().state === 'open', 'initial stream open')
    harness.server!.deliver({
      type: 'close',
      code: 'stale_generation',
      reason: 'terminal writer must renew its session authority',
    })
    await waitFor(
      () => harness.sockets.length === 2 && harness.transport.snapshot().state === 'open',
      'reattached stream open'
    )
    expect(harness.errors).toEqual([])
    expect(harness.transport.write(new Uint8Array([97]))).toBe(true)
    expect(harness.sockets[1]!.frames.filter((frame) => frame.type === 'input')).toHaveLength(1)
    harness.transport.dispose()
  })

  test('suspend stops timers and resume reconnects without re-anchoring', async () => {
    const harness = makeHarness()
    harness.transport.start('0')
    await pause(5)
    harness.transport.suspend()
    expect(harness.transport.snapshot().state).toBe('closed')
    const socketsBefore = harness.sockets.length
    harness.transport.resume()
    await waitFor(
      () => harness.sockets.length > socketsBefore && harness.transport.snapshot().state === 'open',
      'the resumed connection'
    )
    expect(harness.sockets.length).toBeGreaterThan(socketsBefore)
    // The cursor survived the suspend/resume cycle.
    harness.server!.deliver(data('0', 'still ordered'))
    await pause(10)
    expect(harness.output.map((entry) => entry.text)).toEqual(['still ordered'])
    harness.transport.dispose()
  })
})

test('a resize after attach is delivered immediately on the authenticated generation', async () => {
  const harness = makeHarness({ heartbeatIntervalMs: 60_000 })
  try {
    harness.transport.start('0')
    await pause(5)
    harness.transport.resize(112, 35)
    expect(harness.server!.frames).toContainEqual({
      type: 'resize',
      sequence: '0',
      generation: 1,
      cols: 112,
      rows: 35,
    })
    harness.transport.resize(112, 35)
    expect(harness.server!.frames.filter((frame) => frame.type === 'resize')).toHaveLength(1)
  } finally {
    harness.transport.dispose()
  }
})
