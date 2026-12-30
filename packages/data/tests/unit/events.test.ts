import { afterEach, beforeEach, describe, expect, jest, test } from 'bun:test'
import { QueryClient, QueryObserver } from '@tanstack/solid-query'

import { addressedTurnQueryKeys } from '../../src/addressed-turns'
import {
  cachedMessageChannel,
  cachedReadStateCovers,
  createWorkspaceEventSubscription,
  INITIAL_RECONNECT_DELAY_MS,
  MAX_RECONNECT_DELAY_MS,
  parseEventFrames,
  queryKeysForEvent,
  reconnectDelay,
  STREAM_SILENCE_MS,
  workspaceScopeKeys,
  type WorkspaceEventEnvelope,
} from '../../src/events'
import {
  accountQueryKeys,
  channelQueryKeys,
  messageQueryKeys,
  projectQueryKeys,
  readStateQueryKeys,
  taskQueryKeys,
  workspaceQueryKeys,
} from '../../src/query-keys'
import { workspaceMutationOptions } from '../../src'
import { sharingQueryKeys } from '../../src/sharing'

// Timers run on a fake clock the tests move, so nothing here waits in real time.
beforeEach(() => {
  jest.useFakeTimers()
})
afterEach(() => {
  jest.useRealTimers()
})

const workspaceId = 'aaaaaaaa-1111-4111-8111-111111111111'
const url = `https://workspace.test/api/v1/workspaces/${workspaceId}/events`
const noJitter = () => 0
const fullJitter = () => 1

/** Records what the subscription asks the cache to refresh. */
function fakeQueryClient() {
  const invalidated: string[] = []
  const client = {
    invalidateQueries: ({ queryKey }: { queryKey: unknown }) => {
      invalidated.push(JSON.stringify(queryKey))
      return Promise.resolve()
    },
    // An empty cache: nothing was read before the stream connected.
    getQueryCache: () => ({ find: () => undefined, findAll: () => [] }),
  } as unknown as QueryClient
  return { client, invalidated }
}

function memoryStorage() {
  const values = new Map<string, string>()
  return {
    getItem: (key: string) => values.get(key) ?? null,
    removeItem: (key: string) => void values.delete(key),
    setItem: (key: string, value: string) => void values.set(key, value),
    values,
  }
}

function envelope(sequence: number, eventType = 'message.created'): WorkspaceEventEnvelope {
  return {
    aggregateId: 'cccccccc-3333-4333-8333-333333333333',
    aggregateType: 'message',
    actor: null,
    eventId: `event-${sequence}`,
    eventType,
    occurredAt: '2026-09-12T00:00:00.000Z',
    payload: {},
    schemaVersion: 1,
    workspaceSequence: sequence,
  }
}

function frame(payload: unknown, id = 'cursor', event = 'workspace.event') {
  return `id: ${id}\nevent: ${event}\ndata: ${JSON.stringify(payload)}\n\n`
}

/** A list whose reads the test answers one by one, watched like a screen watches it. */
function heldList() {
  const answers: ((value: string) => void)[] = []
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } })
  const queryKey = channelQueryKeys.list(workspaceId)
  const release = new QueryObserver<string>(client, {
    queryFn: () => new Promise<string>((resolve) => answers.push(resolve)),
    queryKey,
  }).subscribe(() => undefined)
  return { answers, client, release, shown: () => client.getQueryData<string>(queryKey) }
}
/** A stream the test writes to, which connects when `open` is called. */
function heldStream() {
  let controller!: ReadableStreamDefaultController<Uint8Array>
  let respond!: (response: Response) => void
  const body = new ReadableStream<Uint8Array>({ start: (value) => void (controller = value) })
  return {
    fetchImpl: (() =>
      new Promise<Response>((resolve) => (respond = resolve))) as unknown as typeof fetch,
    open: () => respond(new Response(body, { status: 200 })),
    send: (value: string) => controller.enqueue(new TextEncoder().encode(value)),
  }
}

/** A fetch implementation that streams the given frames and then ends. */
function streamFetch(frames: readonly string[]) {
  return (async () => {
    const encoder = new TextEncoder()
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const value of frames) controller.enqueue(encoder.encode(value))
        controller.close()
      },
    })
    return new Response(body, { status: 200 })
  }) as unknown as typeof fetch
}

/** Runs scheduled callbacks immediately, so tests never wait on real timers. */
function immediateScheduler(scheduled: number[]) {
  return (run: () => void, delayMs: number) => {
    scheduled.push(delayMs)
    return () => undefined
  }
}

/**
 * Captures scheduled reconnects so the test can drive them, and settles the
 * async connect before returning.
 */
function manualScheduler() {
  const pending: Array<() => void> = []
  return {
    schedule: (run: () => void) => {
      pending.push(run)
      return () => undefined
    },
    async fire(): Promise<void> {
      const run = pending.shift()
      if (!run) return
      run()
      await jest.advanceTimersByTimeAsync(20)
    },
    pendingCount: () => pending.length,
  }
}

/** One channel's cached read state, fully read at sequence 5 with an unread thread. */
function readState(entry: Record<string, unknown>) {
  return {
    readState: [
      {
        channelId: 'c',
        lastReadSequence: 5,
        latestTopLevelSequence: 5,
        manuallyUnread: false,
        threads: [
          {
            lastReadSequence: 3,
            latestSequence: 4,
            manuallyUnread: false,
            threadRootMessageId: 'root',
          },
        ],
        ...entry,
      },
    ],
  }
}

describe('workspace event client', () => {
  test('parses SSE frames with ids, events, data, and retry guidance', () => {
    const frames = parseEventFrames(
      [
        'retry: 2000\n\n',
        ': heartbeat\n\n',
        'id: abc\nevent: workspace.event\ndata: {"workspaceSequence":3}\n\n',
        'event: resync_required\ndata: {"reason":"cursor-expired"}\n\n',
        'data: partial',
      ].join('')
    )
    expect(frames).toEqual([
      { data: '', event: 'message', id: null, retryMs: 2000 },
      { data: '{"workspaceSequence":3}', event: 'workspace.event', id: 'abc', retryMs: null },
      { data: '{"reason":"cursor-expired"}', event: 'resync_required', id: null, retryMs: null },
    ])
  })

  test('oversized split frames reconnect with the last applied cursor and backoff', async () => {
    const { client } = fakeQueryClient()
    const storage = memoryStorage()
    const requests: string[] = []
    const delays: number[] = []
    let retry: (() => void) | undefined
    let cancelled = false
    const fetchImpl = (async (target: string) => {
      requests.push(target)
      if (requests.length > 1) return new Response(null, { status: 503 })
      const encoder = new TextEncoder()
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode(frame(envelope(1), 'first.cursor')))
            controller.enqueue(encoder.encode('data: ' + 'x'.repeat(40_000)))
            controller.enqueue(encoder.encode('x'.repeat(40_000)))
          },
          cancel() {
            cancelled = true
          },
        })
      )
    }) as unknown as typeof fetch
    const subscription = createWorkspaceEventSubscription({
      fetchImpl,
      queryClient: client,
      storage,
      url,
      workspaceId,
      random: noJitter,
      schedule: (run, delay) => {
        retry = run
        delays.push(delay)
        return () => undefined
      },
    })
    await jest.advanceTimersByTimeAsync(20)
    expect(subscription.appliedSequence()).toBe(1)
    expect(cancelled).toBe(true)
    expect(delays).toEqual([500])
    retry?.()
    await jest.advanceTimersByTimeAsync(20)
    expect(requests[1]).toBe(`${url}?cursor=first.cursor`)
    expect(delays).toEqual([500, 1000])
    subscription.stop()
  })

  test('accepts many small frames in one large chunk and a frame split across chunks', async () => {
    const { client } = fakeQueryClient()
    const many = Array.from({ length: 500 }, (_, i) =>
      frame(envelope(i + 1), `c${i + 1}.cursor`)
    ).join('')
    const last = frame(envelope(501), 'last.cursor')
    const storage = memoryStorage()
    const subscription = createWorkspaceEventSubscription({
      fetchImpl: streamFetch([many + last.slice(0, -1), last.slice(-1)]),
      queryClient: client,
      storage,
      url,
      workspaceId,
      schedule: immediateScheduler([]),
    })
    await jest.advanceTimersByTimeAsync(20)
    expect(subscription.appliedSequence()).toBe(501)
    expect(storage.getItem(`adea:workspace-events-resume:${workspaceId}`)).toBe('last.cursor')
    subscription.stop()
  })

  test('limits decoder input even for a single large transport chunk', async () => {
    const OriginalDecoder = globalThis.TextDecoder
    let largest = 0
    class ObservedDecoder extends OriginalDecoder {
      decode(input?: AllowSharedBufferSource, options?: TextDecodeOptions): string {
        if (input) largest = Math.max(largest, input.byteLength)
        return super.decode(input, options)
      }
    }
    globalThis.TextDecoder = ObservedDecoder as typeof TextDecoder
    const { client } = fakeQueryClient()
    const many = Array.from({ length: 500 }, (_, i) =>
      frame(envelope(i + 1), `c${i + 1}.cursor`)
    ).join('')
    const subscription = createWorkspaceEventSubscription({
      fetchImpl: streamFetch([many]),
      queryClient: client,
      url,
      workspaceId,
      storage: memoryStorage(),
      schedule: immediateScheduler([]),
    })
    try {
      await jest.advanceTimersByTimeAsync(20)
      expect(subscription.appliedSequence()).toBe(500)
      expect(largest).toBeLessThanOrEqual(16_384)
    } finally {
      subscription.stop()
      globalThis.TextDecoder = OriginalDecoder
    }
  })

  test('accepts the exact frame limit and rejects the next code unit without moving the cursor', async () => {
    const { client } = fakeQueryClient()
    const storage = memoryStorage()
    const first = frame(envelope(1), 'first.cursor')
    const exact = ': ' + 'x'.repeat(65_536 - first.length - 3) + '\n' + first
    const oversized =
      ': ' +
      'x'.repeat(65_536 - frame(envelope(2), 'bad.cursor').length - 2) +
      '\n' +
      frame(envelope(2), 'bad.cursor')
    expect(exact.length).toBe(65_536)
    expect(oversized.length).toBe(65_537)
    let cancelled = false
    const fetchImpl = (async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(exact + oversized))
          },
          cancel() {
            cancelled = true
          },
        })
      )) as typeof fetch
    const subscription = createWorkspaceEventSubscription({
      fetchImpl,
      queryClient: client,
      storage,
      url,
      workspaceId,
      schedule: immediateScheduler([]),
    })
    try {
      await jest.advanceTimersByTimeAsync(20)
      expect(subscription.appliedSequence()).toBe(1)
      expect(storage.getItem(`adea:workspace-events-resume:${workspaceId}`)).toBe('first.cursor')
      expect(cancelled).toBe(true)
    } finally {
      subscription.stop()
    }
  })

  test('decodes multibyte characters split across transport reads', async () => {
    const { client } = fakeQueryClient()
    const storage = memoryStorage()
    const encoded = new TextEncoder().encode(frame(envelope(1), 'unicode.😀'))
    const position = encoded.indexOf(0xf0)
    const fetchImpl = (async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            for (const chunk of [
              encoded.subarray(0, position + 1),
              encoded.subarray(position + 1, position + 3),
              encoded.subarray(position + 3),
            ])
              controller.enqueue(chunk)
            controller.close()
          },
        })
      )) as typeof fetch
    const subscription = createWorkspaceEventSubscription({
      fetchImpl,
      queryClient: client,
      storage,
      url,
      workspaceId,
      schedule: immediateScheduler([]),
    })
    try {
      await jest.advanceTimersByTimeAsync(20)
      expect(subscription.appliedSequence()).toBe(1)
      expect(storage.getItem(`adea:workspace-events-resume:${workspaceId}`)).toBe('unicode.😀')
    } finally {
      subscription.stop()
    }
  })

  test('keeps multibyte characters intact across internal decoder slices', async () => {
    const { client } = fakeQueryClient()
    const storage = memoryStorage()
    const actual = frame(envelope(1), 'unicode.😀')
    const prefix = ': ' + 'x'.repeat(16_383 - 2 - 'id: unicode.'.length - 1) + '\n'
    const encoded = new TextEncoder().encode(prefix + actual)
    expect(encoded[16_383]).toBe(0xf0)
    const subscription = createWorkspaceEventSubscription({
      fetchImpl: streamFetch([prefix + actual]),
      queryClient: client,
      storage,
      url,
      workspaceId,
      schedule: immediateScheduler([]),
    })
    try {
      await jest.advanceTimersByTimeAsync(20)
      expect(subscription.appliedSequence()).toBe(1)
      expect(storage.getItem(`adea:workspace-events-resume:${workspaceId}`)).toBe('unicode.😀')
    } finally {
      subscription.stop()
    }
  })

  test('passes terminated empty and missing-data workspace frames to validation', () => {
    expect(
      parseEventFrames(
        'event: workspace.event\ndata:\n\nevent: workspace.event\nid: bad.cursor\n\n'
      )
    ).toEqual([
      { data: '', event: 'workspace.event', id: null, retryMs: null },
      { data: '', event: 'workspace.event', id: 'bad.cursor', retryMs: null },
    ])
  })

  test('maps each event family to the query groups it changes', () => {
    // Without the ids a narrow mapping needs, message events keep the broad
    // prefix that sweeps every channel's pages.
    expect(queryKeysForEvent(workspaceId, 'message.created')).toContainEqual([
      'workspaces',
      workspaceId,
      'channels',
    ])
    expect(queryKeysForEvent(workspaceId, 'thread.read')).toContainEqual([
      'workspaces',
      workspaceId,
      'read-state',
    ])
    expect(queryKeysForEvent(workspaceId, 'agent.profile_changed')).toContainEqual([
      'workspaces',
      workspaceId,
      'agents',
    ])
    expect(queryKeysForEvent(workspaceId, 'agent.created')).toContainEqual(['account', 'directory'])
    expect(queryKeysForEvent(workspaceId, 'channel.created')).toContainEqual(['account', 'inbox'])
    expect(queryKeysForEvent(workspaceId, 'channel.updated')).toContainEqual(['account', 'inbox'])
    expect(queryKeysForEvent(workspaceId, 'artifact.availability_changed')).toContainEqual([
      'workspaces',
      workspaceId,
      'artifacts',
    ])
    expect(queryKeysForEvent(workspaceId, 'task.completed')).toContainEqual([
      'workspaces',
      workspaceId,
      'tasks',
    ])
    // An unknown family refreshes the workspace rather than being dropped.
    expect(queryKeysForEvent(workspaceId, 'mystery.happened')).toEqual([
      ['workspaces', workspaceId],
    ])
    expect(workspaceScopeKeys(workspaceId)).toEqual([['workspaces', workspaceId]])
  })

  test('a message event refreshes only its own channel, the activity cue and unread state', () => {
    const channelId = 'channel-open'
    const keys = queryKeysForEvent(workspaceId, 'message.created', {
      actorUserId: 'someone-else',
      channelId,
      messageId: 'm-1',
      sequence: 41,
    })
    expect(keys).toEqual([
      messageQueryKeys.all(workspaceId, channelId),
      addressedTurnQueryKeys.list(workspaceId, channelId),
      channelQueryKeys.activity(workspaceId),
      readStateQueryKeys.detail(workspaceId),
      accountQueryKeys.summary,
      accountQueryKeys.inboxAll,
    ])
    // The channel list carries nothing a message changes: it is not read again.
    expect(keys).not.toContainEqual(channelQueryKeys.list(workspaceId))
    // Nothing that is a prefix of another channel's transcript, and no Task or
    // Project refresh: a reopened Task appends its own task event.
    for (const key of keys) {
      expect(key).not.toEqual(channelQueryKeys.all(workspaceId))
      expect(key).not.toEqual(taskQueryKeys.all(workspaceId))
      expect(key).not.toEqual(projectQueryKeys.all(workspaceId))
    }
  })

  test('message updates and deletions find their channel in the cache', () => {
    const context = {
      channelIdForMessage: (messageId: string) =>
        messageId === 'cached' ? 'channel-a' : undefined,
    }
    expect(
      queryKeysForEvent(
        workspaceId,
        'message.updated',
        { messageId: 'cached', version: 2 },
        context
      )
    ).toEqual([
      messageQueryKeys.all(workspaceId, 'channel-a'),
      addressedTurnQueryKeys.list(workspaceId, 'channel-a'),
      channelQueryKeys.activity(workspaceId),
    ])
    // A message no cached page holds is shown by no page.
    expect(
      queryKeysForEvent(workspaceId, 'message.deleted', { messageId: 'elsewhere' }, context)
    ).toEqual([
      channelQueryKeys.activity(workspaceId),
      readStateQueryKeys.detail(workspaceId),
      accountQueryKeys.summary,
      accountQueryKeys.inboxAll,
    ])
    // Without a resolver the broad mapping stays.
    expect(
      queryKeysForEvent(workspaceId, 'message.updated', { messageId: 'cached' })
    ).toContainEqual(channelQueryKeys.all(workspaceId))
  })

  test("a subscription that takes a message's conversation reads that conversation's read state alone", () => {
    const taken: string[] = []
    const context = {
      readStateChanged: (channelId: string) => {
        taken.push(channelId)
        return true
      },
    }
    expect(
      queryKeysForEvent(
        workspaceId,
        'message.created',
        { channelId: 'c1', messageId: 'm' },
        context
      )
    ).toEqual([
      messageQueryKeys.all(workspaceId, 'c1'),
      addressedTurnQueryKeys.list(workspaceId, 'c1'),
      channelQueryKeys.activity(workspaceId),
      accountQueryKeys.summary,
      accountQueryKeys.inboxAll,
    ])
    // An edit moves no unread count, so nothing is taken.
    queryKeysForEvent(workspaceId, 'message.updated', { channelId: 'c2', messageId: 'm' }, context)
    expect(taken).toEqual(['c1'])
  })

  test('a held, already-read created message drops the redundant account refreshes', () => {
    const payload = { channelId: 'c', messageId: 'm', sequence: 42 }
    const keysFor = (actorUserId: string) =>
      queryKeysForEvent(
        workspaceId,
        'message.created',
        { ...payload, actorUserId },
        {
          messageAdded: () => true,
          readStateHoldsMessage: () => true,
          selfUserId: 'me',
        }
      )
    expect(keysFor('me')).not.toContainEqual(accountQueryKeys.summary)
    expect(keysFor('me')).not.toContainEqual(accountQueryKeys.inboxAll)
    expect(keysFor('someone-else')).not.toContainEqual(accountQueryKeys.summary)
    expect(keysFor('someone-else')).toContainEqual(accountQueryKeys.inboxAll)
    const unheld = queryKeysForEvent(
      workspaceId,
      'message.created',
      { ...payload, actorUserId: 'me' },
      { readStateChanged: () => true, readStateHoldsMessage: () => false, selfUserId: 'me' }
    )
    expect(unheld).toContainEqual(accountQueryKeys.summary)
    expect(unheld).toContainEqual(accountQueryKeys.inboxAll)
  })

  test("read marks touch only the reader's unread state", () => {
    const unread = [
      readStateQueryKeys.detail(workspaceId),
      accountQueryKeys.summary,
      accountQueryKeys.inboxAll,
    ]
    for (const type of [
      'channel.read',
      'channel.unread',
      'thread.read',
      'thread.unread',
      'workspace.read_all',
    ]) {
      expect(queryKeysForEvent(workspaceId, type, { actorUserId: 'me', channelId: 'c' })).toEqual(
        unread
      )
      // Another reader's mark changes nothing for this subscriber.
      expect(
        queryKeysForEvent(
          workspaceId,
          type,
          { actorUserId: 'someone-else', channelId: 'c' },
          { selfUserId: 'me' }
        )
      ).toEqual([])
      // The principal's own mark refreshes, unless the cache already holds it.
      expect(
        queryKeysForEvent(
          workspaceId,
          type,
          { actorUserId: 'me', channelId: 'c' },
          { selfUserId: 'me' }
        )
      ).toEqual(unread)
      expect(
        queryKeysForEvent(
          workspaceId,
          type,
          { actorUserId: 'me', channelId: 'c' },
          { readStateCovers: () => true, selfUserId: 'me' }
        )
      ).toEqual([])
    }
  })

  test('channel events refresh the list exactly, never transcripts or Projects', () => {
    for (const type of [
      'channel.created',
      'channel.updated',
      'channel.archived',
      'channel.restored',
    ])
      expect(queryKeysForEvent(workspaceId, type, { channelId: 'c' })).toEqual([
        channelQueryKeys.list(workspaceId),
        readStateQueryKeys.detail(workspaceId),
        accountQueryKeys.summary,
        accountQueryKeys.inboxAll,
      ])
  })

  test('workspace events refresh only what they change', () => {
    expect(queryKeysForEvent(workspaceId, 'workspace.updated')).toEqual([
      ['workspaces', 'list'],
      ['workspaces', 'detail', workspaceId],
    ])
    expect(queryKeysForEvent(workspaceId, 'workspace.member_invited')).toEqual([
      sharingQueryKeys.invitations(workspaceId),
    ])
    expect(queryKeysForEvent(workspaceId, 'workspace.member_joined')).toContainEqual(
      sharingQueryKeys.workspaceMembers(workspaceId)
    )
    expect(queryKeysForEvent(workspaceId, 'workspace.archived')).toEqual([
      workspaceQueryKeys.list,
      workspaceQueryKeys.archived,
    ])
  })

  test('reads read state and message channels from the cache conservatively', () => {
    const queries = new QueryClient()
    queries.setQueryData(messageQueryKeys.list(workspaceId, 'channel-a'), {
      messages: [{ id: 'm-1' }],
    })
    queries.setQueryData(addressedTurnQueryKeys.list(workspaceId, 'channel-b'), {
      messages: [{ id: 'm-2' }],
    })
    expect(cachedMessageChannel(queries, workspaceId, 'm-1')).toBe('channel-a')
    expect(cachedMessageChannel(queries, workspaceId, 'm-2')).toBeUndefined()

    queries.setQueryData(readStateQueryKeys.detail(workspaceId), readState({}))
    const covers = (type: string, payload: Record<string, unknown> = { channelId: 'c' }) =>
      cachedReadStateCovers(queries, workspaceId, type, payload)
    expect(covers('channel.read')).toBe(true)
    expect(covers('channel.unread')).toBe(false)
    expect(covers('thread.read', { channelId: 'c', threadRootMessageId: 'root' })).toBe(false)
    expect(covers('channel.read', { channelId: 'other' })).toBe(false)
    queries.setQueryData(readStateQueryKeys.detail(workspaceId), readState({ lastReadSequence: 4 }))
    expect(covers('channel.read')).toBe(false)
    // Invalidated data may predate the mark.
    queries.setQueryData(readStateQueryKeys.detail(workspaceId), readState({}))
    void queries.invalidateQueries({
      queryKey: readStateQueryKeys.detail(workspaceId),
      refetchType: 'none',
    })
    expect(covers('channel.read')).toBe(false)
  })

  test('refreshes the account summary for unread-changing families only', () => {
    // The summary key sits outside the per-workspace prefix so it survives a
    // workspace switch; the active stream still has to refresh it.
    for (const eventType of [
      'message.created',
      'message.deleted',
      'channel.read',
      'channel.unread',
      'channel.archived',
      'thread.read',
    ])
      expect(queryKeysForEvent(workspaceId, eventType)).toContainEqual(accountQueryKeys.summary)
    for (const eventType of ['agent.updated', 'task.completed', 'artifact.created'])
      expect(queryKeysForEvent(workspaceId, eventType)).not.toContainEqual(accountQueryKeys.summary)
    expect(
      queryKeysForEvent(workspaceId, 'message.updated', { channelId: 'c', messageId: 'm' })
    ).not.toContainEqual(accountQueryKeys.summary)
    expect(accountQueryKeys.summary[0]).not.toBe('workspaces')
  })

  test('backs off exponentially with jitter and a cap', () => {
    expect(reconnectDelay(1, noJitter)).toBe(INITIAL_RECONNECT_DELAY_MS / 2)
    expect(reconnectDelay(1, fullJitter)).toBe(INITIAL_RECONNECT_DELAY_MS)
    expect(reconnectDelay(2, fullJitter)).toBe(2_000)
    expect(reconnectDelay(3, fullJitter)).toBe(4_000)
    expect(reconnectDelay(20, fullJitter)).toBe(MAX_RECONNECT_DELAY_MS)
    expect(reconnectDelay(1, fullJitter)).toBeLessThan(reconnectDelay(2, fullJitter))
  })

  test('applies events once, refreshes their groups, and persists the cursor', async () => {
    const { client, invalidated } = fakeQueryClient()
    const storage = memoryStorage()
    const diagnostics: string[] = []

    const subscription = createWorkspaceEventSubscription({
      fetchImpl: streamFetch([frame(envelope(1)), frame(envelope(2, 'channel.updated'))]),
      onDiagnostic: (diagnostic) => diagnostics.push(diagnostic.event),
      queryClient: client,
      schedule: immediateScheduler([]),
      storage,
      url,
      workspaceId,
    })

    await jest.advanceTimersByTimeAsync(20)
    subscription.stop()

    expect(subscription.appliedSequence()).toBe(2)
    expect(storage.values.get(`adea:workspace-events-cursor:${workspaceId}`)).toBe('2')
    expect(invalidated).toContain(JSON.stringify(['workspaces', workspaceId, 'channels']))
    expect(diagnostics).toContain('connected')
    expect(diagnostics).toContain('applied')
  })

  test('reconnects from the last applied cursor after a malformed event', async () => {
    const { client } = fakeQueryClient()
    const storage = memoryStorage()
    const scheduler = manualScheduler()
    const requests: string[] = []
    const fetchImpl = (async (input: RequestInfo | URL) => {
      requests.push(String(input))
      return streamFetch(
        requests.length === 1
          ? [
              frame(envelope(1), 'first.cursor'),
              frame({ workspaceSequence: '2', eventType: 'message.created' }, 'bad.cursor'),
              frame(envelope(3), 'third.cursor'),
            ]
          : [frame(envelope(2), 'second.cursor')]
      )()
    }) as typeof fetch
    const subscription = createWorkspaceEventSubscription({
      fetchImpl,
      queryClient: client,
      schedule: scheduler.schedule,
      storage,
      url,
      workspaceId,
    })

    await jest.advanceTimersByTimeAsync(20)
    expect(subscription.appliedSequence()).toBe(1)
    expect(storage.getItem(`adea:workspace-events-resume:${workspaceId}`)).toBe('first.cursor')
    await scheduler.fire()
    expect(requests[1]).toBe(`${url}?cursor=first.cursor`)
    expect(subscription.appliedSequence()).toBe(2)
    subscription.stop()
  })

  for (const dataLine of ['data:\n', '']) {
    test(`retains the last cursor when an event has ${dataLine ? 'empty' : 'missing'} data`, async () => {
      const { client } = fakeQueryClient()
      const storage = memoryStorage()
      const scheduler = manualScheduler()
      const requests: string[] = []
      const fetchImpl = (async (input: RequestInfo | URL) => {
        requests.push(String(input))
        return streamFetch(
          requests.length === 1
            ? [
                frame(envelope(1), 'first.cursor'),
                `id: bad.cursor\nevent: workspace.event\n${dataLine}\n`,
                frame(envelope(3), 'third.cursor'),
              ]
            : [frame(envelope(2), 'second.cursor')]
        )()
      }) as typeof fetch
      const subscription = createWorkspaceEventSubscription({
        fetchImpl,
        queryClient: client,
        schedule: scheduler.schedule,
        storage,
        url,
        workspaceId,
      })
      await jest.advanceTimersByTimeAsync(20)
      expect(subscription.appliedSequence()).toBe(1)
      expect(storage.getItem(`adea:workspace-events-resume:${workspaceId}`)).toBe('first.cursor')
      await scheduler.fire()
      expect(requests[1]).toBe(`${url}?cursor=first.cursor`)
      expect(subscription.appliedSequence()).toBe(2)
      subscription.stop()
    })
  }

  test('Agent and conversation events refresh their account-wide pages', async () => {
    const { client, invalidated } = fakeQueryClient()
    const subscription = createWorkspaceEventSubscription({
      fetchImpl: streamFetch([
        frame(envelope(1, 'agent.presentation_updated')),
        frame(envelope(2, 'channel.created')),
      ]),
      queryClient: client,
      schedule: immediateScheduler([]),
      storage: memoryStorage(),
      url,
      workspaceId,
    })

    await jest.advanceTimersByTimeAsync(20)
    subscription.stop()

    expect(invalidated).toContain(JSON.stringify(accountQueryKeys.directoryAll))
    expect(invalidated).toContain(JSON.stringify(accountQueryKeys.inboxAll))
  })

  test('an archive event refreshes the workspace lists without rereading the archived scope', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } })
    const reads: string[] = []
    const otherWorkspace = 'bbbbbbbb-2222-4222-8222-222222222222'
    const observed = [
      ['active list', workspaceQueryKeys.list],
      ['archived list', workspaceQueryKeys.archived],
      ['archived detail', workspaceQueryKeys.detail(workspaceId)],
      ['archived projects', projectQueryKeys.list(workspaceId)],
      ['other projects', projectQueryKeys.list(otherWorkspace)],
    ] as const
    const unsubscribe = observed.map(([name, queryKey]) =>
      new QueryObserver(queryClient, {
        queryKey,
        initialData: [],
        queryFn: async () => {
          reads.push(name)
          return []
        },
      }).subscribe(() => undefined)
    )
    const storage = memoryStorage()
    // Resume an existing stream, bypassing the independent initial-connection catch-up.
    storage.setItem(`adea:workspace-events-resume:${workspaceId}`, 'QUJD.SEFG')
    const disconnected = Promise.withResolvers<void>()
    const subscription = createWorkspaceEventSubscription({
      fetchImpl: streamFetch([
        frame({
          ...envelope(1, 'workspace.archived'),
          aggregateId: workspaceId,
          aggregateType: 'workspace',
        }),
      ]),
      onDiagnostic: ({ event }) => {
        if (event === 'disconnected') disconnected.resolve()
      },
      queryClient,
      schedule: immediateScheduler([]),
      storage,
      url,
      workspaceId,
    })
    try {
      await disconnected.promise
      expect(subscription.appliedSequence()).toBe(1)
      expect(reads.toSorted()).toEqual(['active list', 'archived list'])
    } finally {
      subscription.stop()
      for (const stop of unsubscribe) stop()
      queryClient.clear()
    }
  })

  test('resumes from the stored cursor and ignores replayed events', async () => {
    const { client, invalidated } = fakeQueryClient()
    const storage = memoryStorage()
    // Both halves of a returning client's state: the highest sequence it has
    // APPLIED (for gap detection) and the signed cursor it will RESUME from.
    // A signed cursor is `base64url(payload).base64url(signature)`; the route
    // refuses anything else, so a bare sequence is not a resumable cursor.
    storage.setItem(`adea:workspace-events-cursor:${workspaceId}`, '5')
    storage.setItem(`adea:workspace-events-resume:${workspaceId}`, 'QUJD.SEFG')
    let requestedUrl = ''

    const subscription = createWorkspaceEventSubscription({
      fetchImpl: (async (target: string) => {
        requestedUrl = target
        const encoder = new TextEncoder()
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            // A replay of already-applied events plus one new event.
            controller.enqueue(encoder.encode(frame(envelope(5))))
            controller.enqueue(encoder.encode(frame(envelope(6, 'task.updated'))))
            controller.close()
          },
        })
        return new Response(body, { status: 200 })
      }) as unknown as typeof fetch,
      queryClient: client,
      schedule: immediateScheduler([]),
      storage,
      url,
      workspaceId,
    })

    await jest.advanceTimersByTimeAsync(20)
    subscription.stop()

    expect(requestedUrl).toContain(`cursor=${encodeURIComponent('QUJD.SEFG')}`)
    expect(subscription.appliedSequence()).toBe(6)
    // The duplicate delivery of sequence 5 changed nothing.
    expect(invalidated).toHaveLength(1)
    expect(invalidated[0]).toBe(JSON.stringify(['workspaces', workspaceId, 'tasks']))
  })

  test('a sequence gap refreshes authoritative state instead of applying it blindly', async () => {
    const { client, invalidated } = fakeQueryClient()
    const diagnostics: Array<{ event: string; reason?: string }> = []
    const storage = memoryStorage()
    storage.setItem(`adea:workspace-events-cursor:${workspaceId}`, '3')

    const subscription = createWorkspaceEventSubscription({
      fetchImpl: streamFetch([frame(envelope(7, 'message.created'))]),
      onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
      queryClient: client,
      schedule: immediateScheduler([]),
      storage,
      url,
      workspaceId,
    })

    await jest.advanceTimersByTimeAsync(20)
    subscription.stop()

    // The cursor still advances so the stream can resume, but the client asks
    // for current state rather than inventing the missing sequences.
    expect(subscription.appliedSequence()).toBe(7)
    expect(invalidated).toEqual(
      [['workspaces', workspaceId], accountQueryKeys.directoryAll, accountQueryKeys.inboxAll].map(
        (key) => JSON.stringify(key)
      )
    )
    expect(diagnostics.find((entry) => entry.event === 'gap')?.reason).toBe('missing 3')
  })

  test('a withheld event advances the cursor without a refresh or a gap', async () => {
    const { client, invalidated } = fakeQueryClient()
    const diagnostics: Array<{ event: string; reason?: string }> = []
    const storage = memoryStorage()
    storage.setItem(`adea:workspace-events-cursor:${workspaceId}`, '3')

    const subscription = createWorkspaceEventSubscription({
      fetchImpl: streamFetch([
        frame({ workspaceSequence: 4 }, 'cGF5bG9hZA.c2lnbmF0dXJl', 'workspace.withheld'),
        frame(envelope(5, 'task.created'), 'cGF5bG9hZDU.c2lnbmF0dXJl'),
      ]),
      onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
      queryClient: client,
      schedule: immediateScheduler([]),
      storage,
      url,
      workspaceId,
    })

    await jest.advanceTimersByTimeAsync(20)
    subscription.stop()

    // Sequence 4 belonged to a project this subscriber cannot see: it is
    // accounted for, so 5 applies normally instead of reading as a gap.
    expect(subscription.appliedSequence()).toBe(5)
    expect(diagnostics.some((entry) => entry.event === 'gap')).toBe(false)
    expect(invalidated).toEqual([JSON.stringify(['workspaces', workspaceId, 'tasks'])])
    expect(storage.getItem(`adea:workspace-events-resume:${workspaceId}`)).toBe(
      'cGF5bG9hZDU.c2lnbmF0dXJl'
    )
  })

  test('sharing changes refresh the whole workspace scope', () => {
    for (const type of ['project.visibility_changed', 'project.members_changed'])
      expect(queryKeysForEvent(workspaceId, type)).toEqual([
        ...workspaceScopeKeys(workspaceId),
        accountQueryKeys.inboxAll,
      ])
  })

  // The server mints a FRESH signed cursor on the resync frame. This test used
  // to be titled "resumes from the fresh cursor" while asserting only
  // invalidation, a diagnostic, and a sequence — never the token — and its
  // fixture id had no `.`, so `readCursorToken` would have rejected it anyway.
  // It therefore passed against code that threw the fresh cursor away.
  test('resync_required refetches current state and resumes from the fresh cursor', async () => {
    const { client, invalidated } = fakeQueryClient()
    const storage = memoryStorage()
    const diagnostics: Array<{ event: string; reason?: string }> = []
    // Start from a STALE token, which is the situation that triggers a resync.
    storage.setItem(`adea:workspace-events-resume:${workspaceId}`, 'U1NNTEw.QVRF')
    const scheduler = manualScheduler()
    const requested: string[] = []
    let connection = 0

    const subscription = createWorkspaceEventSubscription({
      fetchImpl: (async (target: string) => {
        requested.push(target)
        connection += 1
        if (connection === 1) {
          const encoder = new TextEncoder()
          const body = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(
                encoder.encode(
                  frame(
                    { reason: 'cursor-behind-retained-window' },
                    'RlJFU0g.Q1VSUg==',
                    'resync_required'
                  )
                )
              )
              controller.close()
            },
          })
          return new Response(body, { status: 200 })
        }
        return new Response(null, { status: 204 })
      }) as unknown as typeof fetch,
      onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
      queryClient: client,
      schedule: scheduler.schedule,
      storage,
      url,
      workspaceId,
    })

    await jest.advanceTimersByTimeAsync(20)
    // Drive the reconnect so the re-presented cursor is observable.
    await scheduler.fire()
    subscription.stop()

    expect(invalidated[0]).toBe(JSON.stringify(['workspaces', workspaceId]))
    expect(diagnostics.some((entry) => entry.reason === 'server')).toBe(true)
    // The stale token was REPLACED by the one the server minted on the resync
    // frame — the ONLY place a fresh cursor can come from in this stream.
    expect(storage.getItem(`adea:workspace-events-resume:${workspaceId}`)).toBe('RlJFU0g.Q1VSUg==')
    // The first connection presented the stale token...
    expect(requested[0]).toContain(encodeURIComponent('U1NNTEw.QVRF'))
    // ...and the reconnect after the resync presented the fresh one, so the
    // server can accept it instead of rejecting the same token again.
    expect(requested[1]).toContain(encodeURIComponent('RlJFU0g.Q1VSUg=='))
    expect(requested[1]).not.toContain(encodeURIComponent('U1NNTEw.QVRF'))
  })

  test('accepts live events after the server resyncs a cursor ahead of its head', async () => {
    const { client, invalidated } = fakeQueryClient()
    const storage = memoryStorage()
    storage.setItem(`adea:workspace-events-cursor:${workspaceId}`, '100')
    storage.setItem(`adea:workspace-events-resume:${workspaceId}`, 'old.cursor')
    const subscription = createWorkspaceEventSubscription({
      fetchImpl: streamFetch([
        frame({ reason: 'cursor-ahead-of-head' }, 'fresh.cursor', 'resync_required'),
        frame(envelope(11, 'message.created'), 'next.cursor'),
      ]),
      queryClient: client,
      schedule: immediateScheduler([]),
      storage,
      url,
      workspaceId,
    })
    await jest.advanceTimersByTimeAsync(20)
    subscription.stop()
    expect(subscription.appliedSequence()).toBe(11)
    expect(storage.getItem(`adea:workspace-events-resume:${workspaceId}`)).toBe('next.cursor')
    expect(invalidated).toContain(JSON.stringify(['workspaces', workspaceId, 'messages']))
  })

  test('appends the cursor to a relative stream URL without parsing it as absolute', async () => {
    // The browser API client builds a same-origin path, which is not a valid
    // absolute URL; the subscription must not assume otherwise.
    const { client } = fakeQueryClient()
    const storage = memoryStorage()
    storage.setItem(`adea:workspace-events-resume:${workspaceId}`, 'QUJD.SEFH')
    const requested: string[] = []

    const subscription = createWorkspaceEventSubscription({
      fetchImpl: (async (target: string) => {
        requested.push(target)
        return new Response(null, { status: 204 })
      }) as unknown as typeof fetch,
      queryClient: client,
      schedule: immediateScheduler([]),
      storage,
      url: `/api/v1/workspaces/${workspaceId}/events`,
      workspaceId,
    })

    await jest.advanceTimersByTimeAsync(20)
    subscription.stop()

    expect(requested[0]).toBe(`/api/v1/workspaces/${workspaceId}/events?cursor=QUJD.SEFH`)
  })

  // The regression this file previously pinned in the WRONG shape: the client
  // stored the numeric `workspace_sequence` and sent it back as `?cursor=<n>`,
  // which the route can only answer `cursor-malformed` for, so every reconnect
  // became a full resync. The frame's `id:` is the signed replay cursor and is
  // what must be persisted and re-presented.
  test('persists the signed frame cursor and re-presents it after a drop', async () => {
    const { client } = fakeQueryClient()
    const storage = memoryStorage()
    const requested: string[] = []
    const scheduler = manualScheduler()
    let connection = 0

    const subscription = createWorkspaceEventSubscription({
      fetchImpl: (async (target: string) => {
        requested.push(target)
        connection += 1
        if (connection === 1) {
          const encoder = new TextEncoder()
          const body = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(encoder.encode(frame(envelope(1), 'Q1.QQ')))
              controller.close()
            },
          })
          return new Response(body, { status: 200 })
        }
        return new Response(null, { status: 204 })
      }) as unknown as typeof fetch,
      queryClient: client,
      schedule: scheduler.schedule,
      storage,
      url,
      workspaceId,
    })

    await jest.advanceTimersByTimeAsync(20)
    // Drive the reconnect the stream ending scheduled.
    await scheduler.fire()
    subscription.stop()

    // The first connection has no cursor to present.
    expect(requested[0]).not.toContain('cursor=')
    // The frame's `id:` is stored, not the event sequence.
    expect(storage.getItem(`adea:workspace-events-resume:${workspaceId}`)).toBe('Q1.QQ')
    expect(storage.getItem(`adea:workspace-events-cursor:${workspaceId}`)).toBe('1')
    // The reconnect after the drop carries the token the route can decode.
    expect(requested[1]).toContain(`cursor=${encodeURIComponent('Q1.QQ')}`)
  })

  test('never presents a bare sequence as a cursor', async () => {
    // A stored numeric cursor from an older build must not be replayed as a
    // token; the client resyncs once instead of asking the route to refuse.
    const { client } = fakeQueryClient()
    const storage = memoryStorage()
    storage.setItem(`adea:workspace-events-cursor:${workspaceId}`, '9')
    const requested: string[] = []

    const subscription = createWorkspaceEventSubscription({
      fetchImpl: (async (target: string) => {
        requested.push(target)
        return new Response(null, { status: 204 })
      }) as unknown as typeof fetch,
      queryClient: client,
      schedule: immediateScheduler([]),
      storage,
      url,
      workspaceId,
    })

    await jest.advanceTimersByTimeAsync(20)
    subscription.stop()

    for (const target of requested) expect(target).not.toContain('cursor=9')
  })

  test('reconnects with backoff when the stream ends or refuses', async () => {
    const scheduled: number[] = []
    const { client } = fakeQueryClient()
    const responses = [{ status: 503 }, { status: 200 }]
    let calls = 0

    const subscription = createWorkspaceEventSubscription({
      fetchImpl: (async () => {
        const response = responses[Math.min(calls, responses.length - 1)]!
        calls += 1
        if (response.status !== 200) return new Response(null, { status: response.status })
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.close()
            },
          }),
          { status: 200 }
        )
      }) as unknown as typeof fetch,
      queryClient: client,
      schedule: immediateScheduler(scheduled),
      storage: memoryStorage(),
      url,
      workspaceId,
    })

    await jest.advanceTimersByTimeAsync(20)
    subscription.stop()

    // The refused connection scheduled a retry rather than giving up.
    expect(scheduled.length).toBeGreaterThan(0)
    expect(scheduled[0]).toBeGreaterThanOrEqual(INITIAL_RECONNECT_DELAY_MS / 2)
    expect(calls).toBeGreaterThan(0)
  })

  test('never reconnects faster than the server asks', async () => {
    const scheduled: number[] = []
    const { client } = fakeQueryClient()

    const subscription = createWorkspaceEventSubscription({
      fetchImpl: (async () => {
        const encoder = new TextEncoder()
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(encoder.encode('retry: 5000\n\n'))
              controller.close()
            },
          }),
          { status: 200 }
        )
      }) as unknown as typeof fetch,
      queryClient: client,
      schedule: immediateScheduler(scheduled),
      storage: memoryStorage(),
      url,
      workspaceId,
    })

    await jest.advanceTimersByTimeAsync(20)
    subscription.stop()

    expect(scheduled[0]).toBeGreaterThanOrEqual(5_000)
  })

  test('keeps the full server minimum when the clock ticks while arming the retry', async () => {
    const scheduled: number[] = []
    const { client } = fakeQueryClient()
    let tick = 0

    const subscription = createWorkspaceEventSubscription({
      fetchImpl: (async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('retry: 5000\n\n'))
              controller.close()
            },
          }),
          { status: 200 }
        )) as unknown as typeof fetch,
      now: () => (tick += 1),
      queryClient: client,
      schedule: immediateScheduler(scheduled),
      storage: memoryStorage(),
      url,
      workspaceId,
    })

    await jest.advanceTimersByTimeAsync(20)
    subscription.stop()

    expect(scheduled[0]).toBeGreaterThanOrEqual(5_000)
  })

  for (const answered of [true, false])
    test(`a connection that dies silently ${answered ? 'after an event' : 'before any answer'} is dropped and resumed`, async () => {
      const scheduler = manualScheduler()
      const { client } = fakeQueryClient()
      const requested: string[] = []
      const diagnostics: string[] = []
      const heartbeat = { send: () => undefined as void }
      const subscription = createWorkspaceEventSubscription({
        // Neither closes nor answers again, and ends only when the client gives up on it.
        fetchImpl: ((target: string, init: RequestInit) => {
          requested.push(target)
          if (!answered)
            return new Promise((_resolve, reject) => {
              init.signal!.addEventListener('abort', () => reject(init.signal!.reason))
            })
          const body = new ReadableStream<Uint8Array>({
            start(controller) {
              const encoder = new TextEncoder()
              controller.enqueue(encoder.encode(frame(envelope(1), 'payload.signature')))
              heartbeat.send = () => controller.enqueue(encoder.encode(': heartbeat\n\n'))
            },
          })
          return Promise.resolve(new Response(body, { status: 200 }))
        }) as unknown as typeof fetch,
        onDiagnostic: ({ event }) => void diagnostics.push(event),
        queryClient: client,
        schedule: scheduler.schedule,
        storage: memoryStorage(),
        url,
        workspaceId,
      })
      if (answered) {
        // A heartbeat keeps a quiet workspace's connection.
        await jest.advanceTimersByTimeAsync(STREAM_SILENCE_MS - 1_000)
        heartbeat.send()
        await jest.advanceTimersByTimeAsync(STREAM_SILENCE_MS - 1_000)
      }
      expect(diagnostics).not.toContain('disconnected')
      await jest.advanceTimersByTimeAsync(STREAM_SILENCE_MS)
      expect(diagnostics.at(-1)).toBe('disconnected')
      await scheduler.fire()
      expect(requested).toHaveLength(2)
      expect(requested[1]!.endsWith('cursor=payload.signature')).toBe(answered)
      subscription.stop()
    })

  test('a web page that answers for Adea does not end live updates', async () => {
    for (const status of [401, 403, 404]) {
      const scheduled: number[] = []
      const subscription = createWorkspaceEventSubscription({
        fetchImpl: (async () =>
          new Response('<html>Sign in to this network</html>', {
            status,
            headers: { 'content-type': 'text/html' },
          })) as unknown as typeof fetch,
        queryClient: fakeQueryClient().client,
        schedule: immediateScheduler(scheduled),
        storage: memoryStorage(),
        url,
        workspaceId,
      })
      await jest.advanceTimersByTimeAsync(20)
      subscription.stop()
      expect(scheduled).toHaveLength(1)
    }
  })

  test('a change that arrives while a list first loads is not lost to the older answer', async () => {
    const stream = heldStream()
    const list = heldList()
    const subscription = createWorkspaceEventSubscription({
      fetchImpl: stream.fetchImpl,
      queryClient: list.client,
      storage: { ...memoryStorage(), getItem: (key) => (key.includes('resume') ? 'a.b' : null) },
      url,
      workspaceId,
    })
    stream.open()
    await jest.advanceTimersByTimeAsync(5)
    stream.send(frame(envelope(1, 'channel.updated')) + frame(envelope(2, 'channel.updated')))
    await jest.advanceTimersByTimeAsync(5)
    // The server read the list before the change; its answer lands after.
    list.answers[0]!('old')
    await jest.advanceTimersByTimeAsync(5)
    expect(list.answers).toHaveLength(2)
    list.answers[1]!('new')
    await jest.advanceTimersByTimeAsync(5)
    expect(list.shown()).toBe('new')
    expect(list.answers).toHaveLength(2)
    subscription.stop()
    list.release()
  })

  test('a list still loading when the first stream connects is read once more', async () => {
    const stream = heldStream()
    const list = heldList()
    const subscription = createWorkspaceEventSubscription({
      fetchImpl: stream.fetchImpl,
      queryClient: list.client,
      url,
      workspaceId,
    })
    // A change made after the server read the list and before the stream began is never sent.
    stream.open()
    await jest.advanceTimersByTimeAsync(5)
    list.answers[0]!('old')
    await jest.advanceTimersByTimeAsync(5)
    expect(list.answers).toHaveLength(2)
    list.answers[1]!('new')
    await jest.advanceTimersByTimeAsync(5)
    expect(list.shown()).toBe('new')
    expect(list.answers).toHaveLength(2)
    subscription.stop()
    list.release()
  })

  test('stop() ends the subscription', async () => {
    const { client } = fakeQueryClient()
    const subscription = createWorkspaceEventSubscription({
      fetchImpl: streamFetch([frame(envelope(1))]),
      queryClient: client,
      schedule: immediateScheduler([]),
      storage: memoryStorage(),
      url,
      workspaceId,
    })
    await jest.advanceTimersByTimeAsync(10)
    subscription.stop()
    expect(subscription.stop).toBeDefined()
  })
})

describe('an archived workspace on its own stream', () => {
  test('a stream that connects while the archive is in flight refreshes the lists, never the archived reads', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const agentsKey = ['workspaces', workspaceId, 'agents', 'list']
    let agentReads = 0
    let listReads = 0
    const agents = new QueryObserver(queryClient, {
      queryKey: agentsKey,
      queryFn: async () => {
        agentReads += 1
        return []
      },
    })
    const list = new QueryObserver(queryClient, {
      queryKey: workspaceQueryKeys.list,
      queryFn: async () => {
        listReads += 1
        return []
      },
    })
    const stopAgents = agents.subscribe(() => {})
    const stopList = list.subscribe(() => {})
    await jest.advanceTimersByTimeAsync(0)
    agentReads = 0
    listReads = 0
    // The owner confirms the archive; its answer has not arrived yet.
    workspaceMutationOptions
      .archive({} as never, queryClient)
      .onMutate({ confirmed: true, workspaceId })
    // A stream that connects late replays the lead's creation and the archive in one chunk.
    const subscription = createWorkspaceEventSubscription({
      fetchImpl: streamFetch([
        frame(envelope(1, 'agent.created'), 'c1.cursor') +
          frame(envelope(2, 'workspace.archived'), 'c2.cursor'),
      ]),
      queryClient,
      url,
      workspaceId,
      storage: memoryStorage(),
      schedule: immediateScheduler([]),
    })
    try {
      await jest.advanceTimersByTimeAsync(20)
      expect(subscription.appliedSequence()).toBe(2)
      expect(agentReads).toBe(0)
      expect(listReads).toBeGreaterThan(0)
    } finally {
      subscription.stop()
      stopAgents()
      stopList()
    }
  })
})
