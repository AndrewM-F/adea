// Correctness, security and deterministic operation bounds for the hosted Agent Sim frame hot
// paths. Every fixture is hermetic: a fake window, parent and engine, no browser, network or
// timers beyond the launch path's settled promises.
import { describe, expect, test } from 'bun:test'
import {
  MAX_SCENE_MESSAGE_BYTES,
  parseHostSceneMessage,
  type SimHostSceneMessage,
} from '@adea-ai/spatial/sim-bridge'
import { applySimFrameTheme, startSimFrame } from '../src/lib/sim-frame'
import { parseFrameSceneMessage } from '../src/lib/sim-frame-scene'

const HOST = 'https://app.example'
const BRIDGE = 'bridge_nonce_123456789'
const LAUNCH = {
  code: 'c'.repeat(43),
  expiresAt: new Date(Date.now() + 60_000).toISOString(),
  surface: 'hq' as const,
}

type Counters = {
  arrayOps: number
  jsonParse: number
  jsonStringify: number
  getOwnPropertyDescriptor: number
  getOwnPropertyDescriptors: number
  getOwnPropertyNames: number
  getOwnPropertySymbols: number
  encoderEncode: number
  encoderEncodeInto: number
  encoderEncodeBytes: number
  encoderEncodeIntoBytes: number
}

function emptyCounters(): Counters {
  return {
    arrayOps: 0,
    jsonParse: 0,
    jsonStringify: 0,
    getOwnPropertyDescriptor: 0,
    getOwnPropertyDescriptors: 0,
    getOwnPropertyNames: 0,
    getOwnPropertySymbols: 0,
    encoderEncode: 0,
    encoderEncodeInto: 0,
    encoderEncodeBytes: 0,
    encoderEncodeIntoBytes: 0,
  }
}

function withOperationCounters<T>(counters: Counters, run: () => T): T {
  const arrayMethods = [
    'filter',
    'map',
    'flatMap',
    'some',
    'every',
    'forEach',
    'find',
    'findIndex',
    'sort',
    'toSorted',
    'reduce',
    'slice',
    'splice',
    'includes',
    'concat',
  ] as const
  type AnyFunction = (...args: any[]) => any
  const savedArray = new Map<string, AnyFunction>()
  for (const name of arrayMethods) {
    const method = (Array.prototype as any)[name] as AnyFunction
    savedArray.set(name, method)
    ;(Array.prototype as any)[name] = function (this: unknown[], ...args: unknown[]) {
      counters.arrayOps += 1
      return method.apply(this, args)
    }
  }
  const stringify = JSON.stringify
  const parse = JSON.parse
  const gopd = Object.getOwnPropertyDescriptor
  const gopds = Object.getOwnPropertyDescriptors
  const gopn = Object.getOwnPropertyNames
  const gops = Object.getOwnPropertySymbols
  const encode = TextEncoder.prototype.encode
  const encodeInto = TextEncoder.prototype.encodeInto
  JSON.stringify = ((...args: Parameters<typeof stringify>) => {
    counters.jsonStringify += 1
    return stringify(...args)
  }) as typeof JSON.stringify
  JSON.parse = ((...args: Parameters<typeof parse>) => {
    counters.jsonParse += 1
    return parse(...args)
  }) as typeof JSON.parse
  ;(Object as any).getOwnPropertyDescriptor = ((...args: [object, PropertyKey]) => {
    counters.getOwnPropertyDescriptor += 1
    return gopd(...args)
  }) as typeof Object.getOwnPropertyDescriptor
  ;(Object as any).getOwnPropertyDescriptors = ((...args: [object]) => {
    counters.getOwnPropertyDescriptors += 1
    return gopds(...args)
  }) as typeof Object.getOwnPropertyDescriptors
  ;(Object as any).getOwnPropertyNames = ((...args: [object]) => {
    counters.getOwnPropertyNames += 1
    return gopn(...args)
  }) as typeof Object.getOwnPropertyNames
  ;(Object as any).getOwnPropertySymbols = ((...args: [object]) => {
    counters.getOwnPropertySymbols += 1
    return gops(...args)
  }) as typeof Object.getOwnPropertySymbols
  ;(TextEncoder.prototype as any).encode = function (input?: string) {
    counters.encoderEncode += 1
    const result = encode.call(this, input as any)
    counters.encoderEncodeBytes += result.byteLength
    return result
  }
  ;(TextEncoder.prototype as any).encodeInto = function (input?: string, destination?: Uint8Array) {
    counters.encoderEncodeInto += 1
    const result = encodeInto.call(this, input as any, destination as any)
    counters.encoderEncodeIntoBytes += result.written
    return result
  }
  try {
    return run()
  } finally {
    for (const [name, method] of savedArray) (Array.prototype as any)[name] = method
    JSON.stringify = stringify
    JSON.parse = parse
    ;(Object as any).getOwnPropertyDescriptor = gopd
    ;(Object as any).getOwnPropertyDescriptors = gopds
    ;(Object as any).getOwnPropertyNames = gopn
    ;(Object as any).getOwnPropertySymbols = gops
    ;(TextEncoder.prototype as any).encode = encode
    ;(TextEncoder.prototype as any).encodeInto = encodeInto
  }
}

const sceneEntity = (id: string, label = `Entity ${id}`, extra: Record<string, unknown> = {}) => ({
  id,
  kind: 'agent',
  label,
  status: 'working',
  animation: 'work',
  tone: 'active',
  at: { x: 10, y: 20 },
  role: 'agent',
  parentId: 'workspace:ws-1',
  characterRef: 'character_ref_01',
  fallback: false,
  ...extra,
})

function makeSnapshot(
  count = 200,
  labelLength = 100,
  revision = 1,
  mutate?: (message: any) => void
): SimHostSceneMessage {
  const entities = Array.from({ length: count }, (_, index) => {
    const prefix = `Agent ${index} `
    const label = prefix + 'l'.repeat(Math.max(0, labelLength - prefix.length))
    return sceneEntity(
      `agent:a-${index}`,
      label,
      index % 5 === 0 ? { rect: { x: 0, y: 0, width: 240, height: 150 } } : {}
    )
  })
  const data = {
    channel: 'adea.agent-sim.bridge',
    version: 1,
    bridgeId: BRIDGE,
    type: 'host.scene.snapshot',
    payload: {
      sceneVersion: 1,
      workspaceId: 'ws-1',
      revision,
      part: 1,
      parts: 1,
      entities,
    },
  } as any
  mutate?.(data)
  return data
}

function makeDiff(upserts = 100, removes = 100, baseRevision = 1, revision = 2) {
  return {
    channel: 'adea.agent-sim.bridge',
    version: 1,
    bridgeId: BRIDGE,
    type: 'host.scene.diff',
    payload: {
      sceneVersion: 1,
      workspaceId: 'ws-1',
      baseRevision,
      revision,
      upserts: Array.from({ length: upserts }, (_, index) =>
        sceneEntity(`agent:a-${index}`, `Agent ${index} ${'l'.repeat(40)}`, {
          status: 'idle',
          animation: 'rest',
          tone: 'neutral',
        })
      ),
      removes: Array.from({ length: removes }, (_, index) => `agent:old-${index}`),
    },
  } as any
}

type FakeDocument = {
  documentElement: {
    classList: { contains(name: string): boolean; toggle(name: string, on: boolean): boolean }
    dataset: Record<string, string>
    style: Record<string, string>
  }
}

function makeDocument(counters: { writes: number } = { writes: 0 }): FakeDocument {
  let dark = false
  const dataset: Record<string, string> = {}
  const style: Record<string, string> = {}
  const root = {
    classList: {
      contains: (name: string) => name === 'dark' && dark,
      toggle: (name: string, on: boolean) => {
        counters.writes += 1
        if (name === 'dark') dark = on
        return dark
      },
    },
    dataset: new Proxy(dataset, {
      set(target, property, value) {
        counters.writes += 1
        target[String(property)] = String(value)
        return true
      },
    }),
    style: new Proxy(style, {
      set(target, property, value) {
        counters.writes += 1
        target[String(property)] = String(value)
        return true
      },
    }),
  }
  return { documentElement: root } as unknown as FakeDocument
}

async function makeFrame(
  options: { withScene?: boolean; documentWrites?: { writes: number } } = {}
) {
  const listeners = new Map<string, (event: unknown) => unknown>()
  const posts: unknown[] = []
  const parent = {
    postMessage(value: unknown, origin: string) {
      posts.push({ value, origin })
    },
  }
  const document = makeDocument(options.documentWrites)
  const window = {
    parent,
    document,
    location: {
      hash: '#' + new URLSearchParams({ parentOrigin: HOST, bridgeId: BRIDGE, scene: 'work' }),
      pathname: '/frame',
    },
    matchMedia: () => ({ matches: false }),
    history: { replaceState() {} },
    addEventListener(type: string, listener: (event: unknown) => unknown) {
      listeners.set(type, listener)
    },
    removeEventListener(type: string) {
      listeners.delete(type)
    },
  } as unknown as Window
  const received: SimHostSceneMessage[] = []
  let actions: any
  const stop = startSimFrame({
    window,
    parentOrigins: [HOST],
    exchange: async () => true,
    mount: async (_launch, _scene, _close, next) => {
      actions = next
      return {
        unmount() {},
        ...(options.withScene === false
          ? {}
          : {
              scene: {
                receive(message: SimHostSceneMessage) {
                  received.push(message)
                },
              },
            }),
      }
    },
  })
  const dispatch = (data: unknown, origin = HOST, source: unknown = parent) =>
    listeners.get('message')?.({ origin, source, data })
  await dispatch({
    channel: 'adea.agent-sim.bridge',
    version: 1,
    bridgeId: BRIDGE,
    type: 'host.launch',
    payload: LAUNCH,
  })
  return { dispatch, posts, received, actions, stop, document }
}

const adapterEnvelope = (type: string, payload: unknown) => ({
  channel: 'adea.agent-sim.bridge',
  version: 1,
  bridgeId: BRIDGE,
  type,
  payload,
})

const themeMessage = (value: 'light' | 'dark') => adapterEnvelope('host.theme', { theme: value })

function snapshotAtBudget(target: number) {
  const message = makeSnapshot(200, 100, 9) as any
  let missing = target - JSON.stringify(message).length
  for (const entity of message.payload.entities) {
    if (missing <= 0) break
    const room = 200 - entity.label.length
    const add = Math.min(room, missing)
    entity.label += 'x'.repeat(add)
    missing -= add
  }
  expect(JSON.stringify(message).length).toBe(target)
  return message
}

describe('sim-frame scene decode equivalence and security', () => {
  const parentWindow = {}
  const context = { parentOrigin: HOST, parentWindow, bridgeId: BRIDGE }
  const event = (data: unknown) => ({ origin: HOST, source: parentWindow, data })

  test('fast validator agrees with the canonical bridge validator across shapes and errors', () => {
    const validSnapshot = makeSnapshot(3, 40, 1)
    const validDiff = makeDiff(2, 2, 1, 2)
    const sparseRemoves = makeDiff(1, 0, 1, 2)
    sparseRemoves.payload.removes = []
    sparseRemoves.payload.removes.length = 2
    sparseRemoves.payload.removes[1] = 'agent:a'
    const route = makeSnapshot(1, 10, 1)
    route.payload.entities = [
      sceneEntity('route:turn-1', 'Route', {
        kind: 'route',
        from: 'agent:a',
        to: 'turn:1',
        label: 'Route',
        status: 'idle',
        animation: 'rest',
        tone: 'neutral',
      }),
    ] as any
    const nullProtoEntity = Object.assign(Object.create(null), sceneEntity('agent:a-1'))
    const nullProtoSnapshot = makeSnapshot(1, 10, 1)
    nullProtoSnapshot.payload.entities = [nullProtoEntity]
    const cases: Array<[string, unknown]> = [
      ['valid snapshot', validSnapshot],
      ['valid diff', validDiff],
      ['sparse removes', sparseRemoves],
      ['route', route],
      ['null prototype entity', nullProtoSnapshot],
      ['wrong origin', { ...event(validSnapshot), origin: 'https://foreign.example' }],
      ['wrong source', { ...event(validSnapshot), source: {} }],
      ['null source', { ...event(validSnapshot), source: null }],
      ['other channel', { ...event(validSnapshot), data: { ...validSnapshot, channel: 'x' } }],
      [
        'unknown type',
        { ...event(validSnapshot), data: { ...validSnapshot, type: 'host.scene.x' } },
      ],
      ['unsupported version', { ...event(validSnapshot), data: { ...validSnapshot, version: 2 } }],
      [
        'bridge mismatch',
        { ...event(validSnapshot), data: { ...validSnapshot, bridgeId: 'other_bridge_123456' } },
      ],
      ['extra root key', { ...event(validSnapshot), data: { ...validSnapshot, extra: true } }],
      [
        'scene version unsupported',
        {
          ...event(validSnapshot),
          data: {
            ...validSnapshot,
            payload: { ...validSnapshot.payload, sceneVersion: 2 },
          },
        },
      ],
      [
        'scene version extra key',
        {
          ...event(validSnapshot),
          data: {
            ...validSnapshot,
            payload: { ...validSnapshot.payload, sceneVersion: 2, extra: 1 },
          },
        },
      ],
      [
        'invalid entity extra field',
        {
          ...event(validSnapshot),
          data: {
            ...validSnapshot,
            payload: {
              ...validSnapshot.payload,
              entities: [{ ...validSnapshot.payload.entities[0], token: 'secret' }],
            },
          },
        },
      ],
      [
        'invalid entity kind',
        {
          ...event(validSnapshot),
          data: {
            ...validSnapshot,
            payload: {
              ...validSnapshot.payload,
              entities: [{ ...validSnapshot.payload.entities[0], kind: 'bogus' }],
            },
          },
        },
      ],
      [
        'too many entities',
        {
          ...event(validSnapshot),
          data: {
            ...validSnapshot,
            payload: {
              ...validSnapshot.payload,
              entities: Array.from({ length: 201 }, (_, index) => sceneEntity(`agent:a-${index}`)),
            },
          },
        },
      ],
      [
        'invalid part order',
        {
          ...event(validSnapshot),
          data: {
            ...validSnapshot,
            payload: { ...validSnapshot.payload, part: 2 },
          },
        },
      ],
      [
        'invalid revision',
        {
          ...event(validSnapshot),
          data: {
            ...validSnapshot,
            payload: { ...validSnapshot.payload, revision: -1 },
          },
        },
      ],
      [
        'diff revision not increasing',
        {
          ...event(validDiff),
          data: {
            ...validDiff,
            payload: { ...validDiff.payload, revision: 1 },
          },
        },
      ],
      [
        'removes invalid id',
        {
          ...event(validDiff),
          data: {
            ...validDiff,
            payload: { ...validDiff.payload, removes: ['not an id'] },
          },
        },
      ],
      ['oversized', { ...event(makeSnapshot(200, 300, 1)) }],
    ]
    for (const [name, currentEvent] of cases) {
      const canonical = parseHostSceneMessage(
        currentEvent as { origin: unknown; source: unknown; data: unknown },
        context
      )
      const fast = parseFrameSceneMessage(
        currentEvent as { origin: unknown; source: unknown; data: unknown },
        context
      )
      expect(fast, name).toEqual(canonical)
      expect(JSON.stringify(fast), name).toBe(JSON.stringify(canonical))
    }
  })

  test('envelope accessors never run and malformed scene messages are not delivered', async () => {
    const frame = await makeFrame()
    let typeReads = 0
    const accessorEnvelope = {
      channel: 'adea.agent-sim.bridge',
      version: 1,
      bridgeId: BRIDGE,
      payload: makeSnapshot(1).payload,
    } as Record<string, unknown>
    Object.defineProperty(accessorEnvelope, 'type', {
      enumerable: true,
      get() {
        typeReads += 1
        return 'host.scene.snapshot'
      },
    })
    const postsBefore = frame.posts.length
    const result = frame.dispatch(accessorEnvelope)
    expect(result).toBeUndefined()
    expect(typeReads).toBe(0)
    expect(frame.received).toHaveLength(0)
    expect(frame.posts).toHaveLength(postsBefore)

    let bridgeReads = 0
    const accessorBridge = makeSnapshot(1, 10, 2) as any
    Object.defineProperty(accessorBridge, 'bridgeId', {
      enumerable: true,
      get() {
        bridgeReads += 1
        return BRIDGE
      },
    })
    frame.dispatch(accessorBridge)
    expect(bridgeReads).toBe(0)
    expect(frame.received).toHaveLength(0)
    expect(frame.posts).toHaveLength(postsBefore)

    // A refusal answered from an unsupported envelope never runs payload accessors.
    let revisionReads = 0
    const badVersion = makeSnapshot(1, 10, 3) as any
    badVersion.version = 2
    Object.defineProperty(badVersion.payload, 'revision', {
      enumerable: true,
      get() {
        revisionReads += 1
        return 3
      },
    })
    frame.dispatch(badVersion)
    expect(revisionReads).toBe(0)
    expect(frame.received).toHaveLength(0)
    expect(frame.posts).toHaveLength(postsBefore)
    frame.stop()
  })

  test('scene refusals name only the refused reasons and the validated revision', async () => {
    const frame = await makeFrame()
    const invalid = makeSnapshot(1, 10, 4)
    ;(invalid.payload.entities[0] as unknown as Record<string, unknown>).token = 'secret'
    frame.dispatch(invalid)
    expect(frame.posts.at(-1)).toEqual({
      origin: HOST,
      value: adapterEnvelope('frame.scene.nack', { revision: 4, code: 'invalid' }),
    })

    frame.dispatch(makeSnapshot(200, 300, 5))
    expect(frame.posts.at(-1)).toEqual({
      origin: HOST,
      value: adapterEnvelope('frame.scene.nack', { revision: 5, code: 'too_large' }),
    })

    const version = makeSnapshot(1, 10, 6) as any
    version.payload.sceneVersion = 2
    frame.dispatch(version)
    expect(frame.posts.at(-1)).toEqual({
      origin: HOST,
      value: adapterEnvelope('frame.scene.nack', { revision: 6, code: 'version_unsupported' }),
    })

    const count = frame.posts.length
    const wrongBridge = makeSnapshot(1, 10, 7)
    wrongBridge.bridgeId = 'other_bridge_123456'
    frame.dispatch(wrongBridge)
    const badRevision = makeSnapshot(1, 10, 8) as any
    badRevision.payload.revision = 'eight'
    badRevision.payload.entities[0].token = 'secret'
    frame.dispatch(badRevision)
    expect(frame.posts).toHaveLength(count)
    const unsupportedVersion = makeSnapshot(1, 10, 9) as any
    unsupportedVersion.payload.entities[0].token = 'secret'
    unsupportedVersion.payload.sceneVersion = 2
    frame.dispatch(unsupportedVersion)
    expect(frame.posts.at(-1)).toEqual({
      origin: HOST,
      value: adapterEnvelope('frame.scene.nack', { revision: 9, code: 'version_unsupported' }),
    })
    frame.stop()
  })

  test('exact 64 KiB scene budget boundary is accepted and one byte more is refused', async () => {
    const atBudget = snapshotAtBudget(MAX_SCENE_MESSAGE_BYTES)
    const overBudget = snapshotAtBudget(MAX_SCENE_MESSAGE_BYTES + 1)
    const frame = await makeFrame()
    frame.dispatch(atBudget)
    expect(frame.received).toHaveLength(1)
    frame.dispatch(overBudget)
    expect(frame.received).toHaveLength(1)
    expect(frame.posts.at(-1)).toEqual({
      origin: HOST,
      value: adapterEnvelope('frame.scene.nack', { revision: 9, code: 'too_large' }),
    })
    frame.stop()
  })

  test('unchanged theme writes nothing and non-launch dispatches stay synchronous', async () => {
    const writes = { writes: 0 }
    const frame = await makeFrame({ documentWrites: writes })
    writes.writes = 0
    const first = frame.dispatch(themeMessage('dark'))
    expect(first).toBeUndefined()
    expect(writes.writes).toBe(3)
    const unchanged = frame.dispatch(themeMessage('dark'))
    expect(unchanged).toBeUndefined()
    expect(writes.writes).toBe(3)
    frame.dispatch(themeMessage('light'))
    expect(writes.writes).toBe(6)
    frame.stop()

    const directWrites = { writes: 0 }
    const doc = makeDocument(directWrites) as unknown as Document
    applySimFrameTheme(doc, 'dark')
    expect(directWrites.writes).toBe(3)
    applySimFrameTheme(doc, 'dark')
    expect(directWrites.writes).toBe(3)
    applySimFrameTheme(doc, 'light')
    expect(directWrites.writes).toBe(6)
  })
})

describe('sim-frame hot path operation bounds', () => {
  test('large snapshot decodes with one serialization, no scan/descriptor-map allocation and linear work', async () => {
    const frame = await makeFrame()
    const message = makeSnapshot(200, 100, 1)
    expect(new TextEncoder().encode(JSON.stringify(message)).byteLength).toBeLessThanOrEqual(
      MAX_SCENE_MESSAGE_BYTES
    )
    const counters = emptyCounters()
    let result: unknown
    withOperationCounters(counters, () => {
      result = frame.dispatch(message)
    })
    expect(result).toBeUndefined()
    expect(frame.received).toHaveLength(1)
    const received = frame.received[0]!
    expect(received).toEqual({ type: 'host.scene.snapshot', payload: message.payload })
    expect(received.payload.entities[0]).toBe(message.payload.entities[0])
    expect(counters.jsonStringify).toBe(1)
    expect(counters.jsonParse).toBe(0)
    expect(counters.arrayOps).toBe(0)
    expect(counters.getOwnPropertyDescriptors).toBe(0)
    expect(counters.encoderEncode).toBe(0)
    expect(counters.encoderEncodeInto).toBeLessThanOrEqual(1)
    expect(counters.encoderEncodeBytes).toBe(0)
    expect(counters.encoderEncodeIntoBytes).toBeLessThanOrEqual(MAX_SCENE_MESSAGE_BYTES)
    // Descriptor and key checks are linear in the entity count, never repeated or quadratic.
    expect(counters.getOwnPropertyNames).toBeLessThanOrEqual(200 * 3 + 16)
    expect(counters.getOwnPropertySymbols).toBeLessThanOrEqual(200 * 3 + 16)
    expect(counters.getOwnPropertyDescriptor).toBeLessThanOrEqual(200 * 16 + 32)
    frame.stop()
  })

  test('large diff decodes once and preserves the upsert/remove arrays', async () => {
    const frame = await makeFrame()
    const message = makeDiff(100, 100, 1, 2)
    const counters = emptyCounters()
    withOperationCounters(counters, () => {
      frame.dispatch(message)
    })
    expect(frame.received).toHaveLength(1)
    const received = frame.received[0]!
    expect(received).toEqual({ type: 'host.scene.diff', payload: message.payload })
    expect(received.type === 'host.scene.diff' && received.payload.removes).toBe(
      message.payload.removes
    )
    expect(counters.jsonStringify).toBe(1)
    expect(counters.arrayOps).toBe(0)
    expect(counters.getOwnPropertyDescriptors).toBe(0)
    expect(counters.encoderEncode).toBe(0)
    expect(counters.encoderEncodeInto).toBe(1)
    expect(counters.getOwnPropertyDescriptor).toBeLessThanOrEqual(100 * 16 + 32)
    frame.stop()
  })

  test('oversized and foreign messages reject before entity validation or encoding', async () => {
    const frame = await makeFrame()
    const oversized = makeSnapshot(200, 300, 3)
    const oversizedCounters = emptyCounters()
    withOperationCounters(oversizedCounters, () => {
      frame.dispatch(oversized)
    })
    expect(frame.received).toHaveLength(0)
    expect(frame.posts.at(-1)).toEqual({
      origin: HOST,
      value: adapterEnvelope('frame.scene.nack', { revision: 3, code: 'too_large' }),
    })
    expect(oversizedCounters.jsonStringify).toBe(1)
    expect(oversizedCounters.encoderEncode).toBe(0)
    expect(oversizedCounters.encoderEncodeInto).toBe(0)
    expect(oversizedCounters.arrayOps).toBe(0)
    expect(oversizedCounters.getOwnPropertyDescriptors).toBe(0)

    const foreignCounters = emptyCounters()
    withOperationCounters(foreignCounters, () => {
      frame.dispatch(makeSnapshot(200, 100, 4), 'https://foreign.example')
    })
    expect(foreignCounters.jsonStringify).toBe(0)
    expect(foreignCounters.getOwnPropertyDescriptor).toBe(0)
    expect(foreignCounters.getOwnPropertyNames).toBe(0)
    expect(foreignCounters.getOwnPropertySymbols).toBe(0)
    expect(foreignCounters.arrayOps).toBe(0)
    expect(foreignCounters.encoderEncode).toBe(0)
    expect(foreignCounters.encoderEncodeInto).toBe(0)
    expect(frame.received).toHaveLength(0)
    frame.stop()
  })

  test('engine scene posts keep the exact bridge envelope without bridge validation scans', async () => {
    const frame = await makeFrame()
    const counters = emptyCounters()
    withOperationCounters(counters, () => {
      for (let revision = 1; revision <= 20; revision++) {
        frame.actions.scene({ type: 'frame.scene.ack', payload: { revision } })
      }
    })
    expect(counters.arrayOps).toBe(0)
    expect(counters.jsonStringify).toBe(0)
    expect(counters.jsonParse).toBe(0)
    expect(counters.getOwnPropertyDescriptors).toBe(0)
    const last = frame.posts.at(-1) as { origin: string; value: Record<string, unknown> }
    expect(last.origin).toBe(HOST)
    expect(Object.keys(last.value)).toEqual(['channel', 'version', 'bridgeId', 'type', 'payload'])
    expect(last.value).toMatchObject({
      channel: 'adea.agent-sim.bridge',
      version: 1,
      bridgeId: BRIDGE,
      type: 'frame.scene.ack',
      payload: { revision: 20 },
    })
    frame.stop()
  })
})
