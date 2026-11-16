import { describe, expect, test } from 'bun:test'

import {
  MAX_SCENE_ENTITIES_PER_MESSAGE,
  MAX_SCENE_MESSAGE_BYTES,
  createOriginAllowlist,
  createSimSceneFeed,
  frameEnvelope,
  parseFrameMessage,
  parseHostSceneMessage,
  postSceneToFrame,
  postToHost,
  type SimFrameMessage,
  type SimFrameSceneMessage,
  type SimHostSceneMessage,
  type SimSceneEntity,
  type SimSceneRefusal,
} from '../src/sim-bridge'

const HOST = 'https://app.adea.example'
const SIM = 'https://sim.adea.example'
const BRIDGE = 'bridge-id-number-0001'

const entity = (id: string, extra: Partial<SimSceneEntity> = {}): SimSceneEntity => ({
  id,
  kind: 'agent',
  label: id,
  status: 'idle',
  animation: 'rest',
  tone: 'neutral',
  at: { x: 10, y: 20 },
  role: 'agent',
  fallback: true,
  ...extra,
})
const scene = (count: number, status: SimSceneEntity['status'] = 'idle') => [
  {
    id: 'workspace:ws-1',
    kind: 'workspace' as const,
    label: 'Home',
    status: 'idle' as const,
    animation: 'rest' as const,
    tone: 'neutral' as const,
    rect: { x: 0, y: 0, width: 240, height: 150 },
  },
  ...Array.from({ length: count }, (_, n) => entity(`agent:a-${n}`, { status })),
]

/**
 * A fake engine: the frame side of the scene channel, using the real validators in both
 * directions. It applies snapshots once every part arrived, applies a diff only on top of its
 * current revision, and can be told to refuse, stay silent or report busy.
 */
function harness(
  options: { refuse?: SimSceneRefusal; silent?: boolean; retryAfterMs?: number } = {}
) {
  const parentWindow = {
    postMessage(data: unknown, targetOrigin: string) {
      expect(targetOrigin).toBe(HOST)
      host.receive({ origin: SIM, source: frameWindow, data })
    },
  }
  const engine = {
    revision: 0,
    entities: new Map<string, SimSceneEntity>(),
    parts: new Map<number, SimSceneEntity[]>(),
    received: [] as SimHostSceneMessage[],
    refuse: options.refuse,
    silent: options.silent ?? false,
  }
  const reply = (message: SimFrameMessage) => postToHost(parentWindow, HOST, BRIDGE, message)
  const frameWindow = {
    postMessage(data: unknown, targetOrigin: string) {
      expect(targetOrigin).toBe(SIM)
      const parsed = parseHostSceneMessage(
        { origin: HOST, source: parentWindow, data: structuredClone(data) },
        { parentOrigin: HOST, parentWindow, bridgeId: BRIDGE }
      )
      if (!parsed.ok) throw new Error(`engine refused ${parsed.reason}`)
      const message = parsed.message
      engine.received.push(message)
      if (engine.silent) return
      const revision = message.payload.revision
      if (engine.refuse) {
        reply({
          type: 'frame.scene.nack',
          payload: {
            revision,
            code: engine.refuse,
            ...(engine.refuse === 'busy' && options.retryAfterMs
              ? { retryAfterMs: options.retryAfterMs }
              : {}),
          },
        })
        return
      }
      if (message.type === 'host.scene.snapshot') {
        engine.parts.set(message.payload.part, [...message.payload.entities])
        if (engine.parts.size < message.payload.parts) return
        engine.entities = new Map(
          [...engine.parts.values()].flat().map((item) => [item.id, item] as const)
        )
        engine.parts.clear()
      } else {
        if (message.payload.baseRevision !== engine.revision) {
          reply({ type: 'frame.scene.nack', payload: { revision, code: 'revision_gap' } })
          return
        }
        for (const id of message.payload.removes) engine.entities.delete(id)
        for (const item of message.payload.upserts) engine.entities.set(item.id, item)
      }
      engine.revision = revision
      reply({ type: 'frame.scene.ack', payload: { revision } })
    },
  }
  const origins = createOriginAllowlist([SIM])
  const timers: { run: () => void; ms: number; cancelled: boolean }[] = []
  const perf: unknown[] = []
  const feed = createSimSceneFeed({
    workspaceId: 'ws-1',
    send: (message) => postSceneToFrame(frameWindow, SIM, origins, BRIDGE, message),
    onPerf: (report) => perf.push(report),
    schedule: (run, ms) => {
      const timer = { run, ms, cancelled: false }
      timers.push(timer)
      return () => void (timer.cancelled = true)
    },
  })
  const host = {
    receive(event: { origin: string; source: unknown; data: unknown }) {
      const parsed = parseFrameMessage(event, { origins, frameWindow, bridgeId: BRIDGE })
      if (parsed.ok && parsed.message.type.startsWith('frame.scene.'))
        feed.receive(parsed.message as SimFrameSceneMessage)
    },
  }
  const fire = () => {
    const live = timers.filter((timer) => !timer.cancelled)
    timers.length = 0
    for (const timer of live) timer.run()
    return live.map(({ ms }) => ms)
  }
  const engineState = () => [...engine.entities.values()].toSorted((a, b) => (a.id < b.id ? -1 : 1))
  return { feed, engine, host, perf, fire, timers, engineState, reply, frameWindow }
}

const sorted = (entities: readonly SimSceneEntity[]) =>
  entities.toSorted((a, b) => (a.id < b.id ? -1 : 1))

describe('scene channel with a fake engine', () => {
  test('a snapshot, then diffs, keep the engine equal to the host scene', () => {
    const h = harness()
    h.feed.update(scene(3))
    expect(h.engine.received.map(({ type }) => type)).toEqual(['host.scene.snapshot'])
    expect(h.engineState()).toEqual(sorted(scene(3)))
    const next = scene(2, 'working')
    h.feed.update(next)
    const diff = h.engine.received[1]!
    expect(diff.type).toBe('host.scene.diff')
    if (diff.type === 'host.scene.diff') {
      expect(diff.payload.removes).toEqual(['agent:a-2'])
      expect(diff.payload.upserts.map(({ id }) => id)).toEqual(['agent:a-0', 'agent:a-1'])
      expect(diff.payload.baseRevision).toBe(1)
    }
    expect(h.engineState()).toEqual(sorted(next))
    expect(h.feed.stats()).toMatchObject({
      state: 'synced',
      ackedRevision: 2,
      snapshots: 1,
      diffs: 1,
    })
    // The same scene again sends nothing.
    h.feed.update(next)
    expect(h.engine.received).toHaveLength(2)
  })

  test('a rebuilt scene with the same fields in another key order sends nothing', () => {
    const h = harness()
    h.feed.update(scene(2))
    const rebuilt = scene(2).map((item) =>
      Object.fromEntries(Object.entries(item).toReversed())
    ) as SimSceneEntity[]
    h.feed.update(rebuilt)
    expect(h.engine.received).toHaveLength(1)
    // A moved point is still a change.
    h.feed.update([...rebuilt.slice(0, 2), entity('agent:a-1', { at: { x: 10, y: 21 } })])
    const diff = h.engine.received[1]!
    expect(diff.type === 'host.scene.diff' && diff.payload.upserts.map(({ id }) => id)).toEqual([
      'agent:a-1',
    ])
  })

  test('a large snapshot is split into parts within the message budget', () => {
    const h = harness()
    const big = scene(450)
    h.feed.update(big)
    const parts = h.engine.received.filter((message) => message.type === 'host.scene.snapshot')
    expect(parts).toHaveLength(Math.ceil(big.length / MAX_SCENE_ENTITIES_PER_MESSAGE))
    for (const part of parts)
      expect(JSON.stringify(part).length).toBeLessThan(MAX_SCENE_MESSAGE_BYTES)
    expect(h.engineState()).toEqual(sorted(big))
    expect(h.feed.stats().ackedRevision).toBe(1)

    const dense = Array.from({ length: 5_000 }, (_, n) =>
      entity(`agent:dense-${n}`, { label: '界'.repeat(200), characterRef: 'c'.repeat(512) })
    )
    h.feed.update(dense)
    expect(h.feed.stats().state).toBe('synced')
    expect(h.engineState()).toEqual(sorted(dense))
    const denseParts = h.engine.received.filter((message) => message.payload.revision === 2)
    expect(denseParts.length).toBeGreaterThan(25)
    for (const message of denseParts) {
      const bytes = new TextEncoder().encode(
        JSON.stringify({
          channel: 'adea.agent-sim.bridge',
          version: 1,
          bridgeId: BRIDGE,
          ...message,
        })
      ).byteLength
      expect(bytes).toBeLessThanOrEqual(MAX_SCENE_MESSAGE_BYTES)
    }
    // Fewer than 200 upserts can still exceed the byte budget and need a snapshot.
    const next = dense.map((item, n) => (n < 100 ? { ...item, status: 'working' as const } : item))
    h.feed.update(next)
    expect(h.feed.stats()).toMatchObject({ state: 'synced', snapshots: 3, diffs: 0 })
    expect(h.engineState()).toEqual(sorted(next))
    const sent = h.engine.received.length
    h.feed.update([...next, entity('agent:over-cap')])
    expect(h.engine.received).toHaveLength(sent)
    expect(h.feed.stats().state).toBe('synced')
    expect(h.engineState()).toEqual(sorted(next))
  })

  test('updates while a revision is in flight coalesce into one diff to the newest state', () => {
    const h = harness({ silent: true })
    h.feed.update(scene(1))
    h.feed.update(scene(2))
    h.feed.update(scene(3, 'working'))
    expect(h.engine.received).toHaveLength(1)
    // The engine applies and acks the snapshot late; then exactly one diff carries the newest state.
    h.engine.silent = false
    const first = h.engine.received[0]!
    h.engine.received.length = 0
    h.frameWindow.postMessage(
      { channel: 'adea.agent-sim.bridge', version: 1, bridgeId: BRIDGE, ...first },
      SIM
    )
    expect(h.engine.received.map(({ type }) => type)).toEqual([
      'host.scene.snapshot',
      'host.scene.diff',
    ])
    expect(h.engineState()).toEqual(sorted(scene(3, 'working')))
  })

  test('an ack for any revision but the one in flight is ignored', () => {
    const h = harness({ silent: true })
    h.feed.update(scene(1))
    h.reply({ type: 'frame.scene.ack', payload: { revision: 7 } })
    expect(h.feed.stats()).toMatchObject({ state: 'sending', ackedRevision: 0, ignoredAcks: 1 })
    h.reply({ type: 'frame.scene.ack', payload: { revision: 1 } })
    expect(h.feed.stats()).toMatchObject({ state: 'synced', ackedRevision: 1 })
  })

  test('a revision gap is answered with a full snapshot', () => {
    const h = harness()
    h.feed.update(scene(2))
    // The engine lost its state (a reload inside the frame).
    h.engine.revision = 0
    h.engine.entities.clear()
    h.feed.update(scene(2, 'working'))
    expect(h.feed.stats().refusals).toBe(1)
    expect(h.fire()).toEqual([500])
    expect(h.engine.received.at(-1)!.type).toBe('host.scene.snapshot')
    expect(h.engineState()).toEqual(sorted(scene(2, 'working')))
  })

  test('silence times out, backs off, and resends a snapshot', () => {
    const h = harness({ silent: true })
    h.feed.update(scene(1))
    expect(h.fire()).toEqual([5_000])
    expect(h.feed.stats()).toMatchObject({ state: 'backing_off', timeouts: 1 })
    h.engine.silent = false
    expect(h.fire()).toEqual([500])
    expect(h.engine.received.map(({ type }) => type)).toEqual([
      'host.scene.snapshot',
      'host.scene.snapshot',
    ])
    expect(h.feed.stats()).toMatchObject({ state: 'synced', ackedRevision: 2 })
  })

  test('busy waits the bounded retry-after before resending', () => {
    const h = harness({ refuse: 'busy', retryAfterMs: 50_000 })
    h.feed.update(scene(1))
    expect(h.feed.stats().state).toBe('backing_off')
    h.engine.refuse = undefined
    expect(h.fire()).toEqual([10_000])
    expect(h.engineState()).toEqual(sorted(scene(1)))
  })

  test('an engine that does not speak this scene version stops the feed', () => {
    const h = harness({ refuse: 'version_unsupported' })
    h.feed.update(scene(1))
    h.feed.update(scene(2))
    expect(h.feed.stats().state).toBe('stopped')
    expect(h.engine.received).toHaveLength(1)
    expect(h.timers.filter((timer) => !timer.cancelled)).toHaveLength(0)
  })

  test('the engine reports its scene measurements back (#27)', () => {
    const h = harness()
    const report = {
      revision: 1,
      sampleWindowMs: 5_000,
      frames: 300,
      frameP50Ms: 8.1,
      frameP95Ms: 14.2,
      frameMaxMs: 31,
      longFrames: 0,
      loadMs: 820,
      applyMs: 3.4,
      entities: 4,
      heapBytes: 52_000_000,
    }
    h.reply({ type: 'frame.scene.perf', payload: report })
    expect(h.perf).toEqual([report])
    expect(h.feed.stats().lastPerf).toEqual(report)
  })

  test('dispose stops sending and cancels timers', () => {
    const h = harness({ silent: true })
    h.feed.update(scene(1))
    h.feed.dispose()
    h.feed.update(scene(2))
    expect(h.engine.received).toHaveLength(1)
    expect(h.timers.every((timer) => timer.cancelled)).toBe(true)
  })
})

describe('scene messages are validated both ways', () => {
  const parentWindow = { postMessage() {} }
  const context = { parentOrigin: HOST, parentWindow, bridgeId: BRIDGE }
  const snapshot = (entities: unknown[], extra: Record<string, unknown> = {}) => ({
    origin: HOST,
    source: parentWindow,
    data: {
      channel: 'adea.agent-sim.bridge',
      version: 1,
      bridgeId: BRIDGE,
      type: 'host.scene.snapshot',
      payload: {
        sceneVersion: 1,
        workspaceId: 'ws-1',
        revision: 1,
        part: 1,
        parts: 1,
        entities,
        ...extra,
      },
    },
  })

  test('the engine refuses foreign senders, other mounts, other versions and bad shapes', () => {
    expect(parseHostSceneMessage(snapshot([entity('agent:a')]), context).ok).toBe(true)
    expect(parseHostSceneMessage({ ...snapshot([]), origin: SIM }, context)).toEqual({
      ok: false,
      reason: 'origin_refused',
    })
    expect(parseHostSceneMessage({ ...snapshot([]), source: {} }, context)).toEqual({
      ok: false,
      reason: 'source_mismatch',
    })
    expect(
      parseHostSceneMessage(snapshot([]), { ...context, bridgeId: 'bridge-id-number-0002' })
    ).toEqual({ ok: false, reason: 'bridge_mismatch' })
    expect(parseHostSceneMessage(snapshot([], { sceneVersion: 2 }), context)).toEqual({
      ok: false,
      reason: 'version_unsupported',
    })
    expect(
      parseHostSceneMessage(snapshot([{ ...entity('agent:a'), token: 'secret' }]), context)
    ).toEqual({ ok: false, reason: 'invalid' })
    expect(
      parseHostSceneMessage(snapshot([entity('route:x', { kind: 'route' })]), context)
    ).toEqual({ ok: false, reason: 'invalid' })
    expect(
      parseHostSceneMessage(snapshot([entity('agent:a', { status: 'running' as never })]), context)
        .ok
    ).toBe(false)
    expect(parseHostSceneMessage(snapshot([], { part: 2 }), context).ok).toBe(false)
    expect(parseHostSceneMessage(snapshot([], { parts: 5_001 }), context).ok).toBe(false)
    expect(
      parseHostSceneMessage(
        snapshot(
          Array.from({ length: 100 }, (_, n) => entity(`agent:${n}`, { label: '界'.repeat(200) }))
        ),
        context
      )
    ).toEqual({ ok: false, reason: 'too_large' })
    expect(
      parseHostSceneMessage(
        snapshot(
          Array.from({ length: 150 }, (_, n) =>
            entity(`agent:${n}`, { label: 'x'.repeat(200), characterRef: 'c'.repeat(400) })
          )
        ),
        context
      )
    ).toEqual({ ok: false, reason: 'too_large' })
  })

  test('the host accepts only well-formed acks, refusals and measurements', () => {
    const frameWindow = {}
    const origins = createOriginAllowlist([SIM])
    const read = (message: unknown) =>
      parseFrameMessage(
        {
          origin: SIM,
          source: frameWindow,
          data: frameEnvelope(BRIDGE, message as SimFrameMessage),
        },
        { origins, frameWindow, bridgeId: BRIDGE }
      )
    expect(read({ type: 'frame.scene.ack', payload: { revision: 3 } }).ok).toBe(true)
    expect(read({ type: 'frame.scene.ack', payload: { revision: -1 } }).ok).toBe(false)
    expect(read({ type: 'frame.scene.ack', payload: { revision: 3, extra: 1 } }).ok).toBe(false)
    expect(
      read({ type: 'frame.scene.nack', payload: { revision: 3, code: 'busy', retryAfterMs: 100 } })
        .ok
    ).toBe(true)
    // Only busy carries a retry-after.
    expect(
      read({
        type: 'frame.scene.nack',
        payload: { revision: 3, code: 'invalid', retryAfterMs: 100 },
      }).ok
    ).toBe(false)
    expect(read({ type: 'frame.scene.nack', payload: { revision: 3, code: 'nope' } }).ok).toBe(
      false
    )
    expect(
      read({
        type: 'frame.scene.perf',
        payload: { revision: 1, frames: 'many' },
      }).ok
    ).toBe(false)
  })

  test('the host never posts a scene to an unlisted origin', () => {
    const origins = createOriginAllowlist([SIM])
    expect(() =>
      postSceneToFrame({ postMessage() {} }, 'https://evil.example', origins, BRIDGE, {
        type: 'host.scene.diff',
        payload: {
          sceneVersion: 1,
          workspaceId: 'ws-1',
          baseRevision: 0,
          revision: 1,
          upserts: [],
          removes: [],
        },
      })
    ).toThrow('unlisted')
  })
})
