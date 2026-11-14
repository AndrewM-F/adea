/**
 * REQ-005: browsing a workspace, reconnecting its event stream and opening a
 * transcript is one read-only journey with zero model calls.
 *
 * It drives the real `AgentHqApiClient` and the `@adea-ai/data` query options and
 * workspace event subscription the app composes, over one recorded `fetch`. The
 * fake server answers only the routes a reader needs; anything else (a model
 * catalog, a lead-turn prepare or dispatch, a model selection, a decision, a
 * provider) is answered 500 and recorded, so an implicit model call cannot hide.
 */
import { expect, test } from 'bun:test'
import { createApiClient } from '@adea-ai/api-client'
import { QueryClient, QueryObserver } from '@tanstack/solid-query'

import {
  accountQueryOptions,
  agentQueryOptions,
  channelQueryOptions,
  messageQueryOptions,
  readStateQueryOptions,
  workspaceQueryOptions,
} from '../../src'
import { createWorkspaceEventSubscription, type WorkspaceEventEnvelope } from '../../src/events'

const ORIGIN = 'https://adea.test'
const workspaceId = 'aaaaaaaa-1111-4111-8111-111111111111'
const channelId = 'bbbbbbbb-2222-4222-8222-222222222222'
const leadId = 'cccccccc-3333-4333-8333-333333333333'

/**
 * Anything that would reach a model, its catalog, or a lead execution. The
 * journey must issue none of these, in any form.
 */
const MODEL_OR_EXECUTION_PATH =
  /(lead-turn|lead-turns|prepare|progress|dispatch|agent-profiles|catalog|model|provider|decision|inference|completion|addressed-turns|\/address(\/|$)|\/sim\/)/i

const workspace = {
  accent: null,
  id: workspaceId,
  logo: { kind: 'monogram' as const },
  name: 'Home',
  scene: 'home' as const,
  sortOrder: 0,
  updatedAt: '2026-11-01T00:00:00.000Z',
  version: 1,
}

const channel = {
  agentId: leadId,
  createdAt: '2026-11-01T00:00:00.000Z',
  id: channelId,
  isPrimaryProjectChannel: false,
  kind: 'direct_agent',
  lifecycleState: 'active',
  participants: [{ kind: 'agent', agentId: leadId }],
  sortOrder: 0,
  title: 'Lead',
  updatedAt: '2026-11-01T00:00:00.000Z',
  version: 1,
  visibility: 'private',
  workspaceId,
}

const lead = {
  createdAt: '2026-11-01T00:00:00.000Z',
  id: leadId,
  isWorkspaceLead: true,
  lifecycleState: 'active',
  name: 'Octy',
  presentationMetadata: {},
  profile: { id: 'prf_lead', state: 'available', version: '1' },
  updatedAt: '2026-11-01T00:00:00.000Z',
  workspaceId,
}

function message(sequence: number) {
  return {
    artifactIds: [],
    channelId,
    createdAt: `2026-11-01T00:00:0${sequence}.000Z`,
    deleted: false,
    id: `dddddddd-4444-4444-8444-00000000000${sequence}`,
    mentions: [],
    sender: { kind: 'user', userId: 'user-1' },
    sequence,
    updatedAt: `2026-11-01T00:00:0${sequence}.000Z`,
    version: 1,
    workspaceId,
  }
}

function envelope(sequence: number): WorkspaceEventEnvelope {
  return {
    actor: null,
    aggregateId: message(sequence).id,
    aggregateType: 'message',
    eventId: `event-${sequence}`,
    eventType: 'message.created',
    occurredAt: '2026-11-01T00:00:00.000Z',
    payload: {},
    schemaVersion: 1,
    workspaceSequence: sequence,
  }
}

const frame = (payload: unknown, id: string) =>
  `id: ${id}\nevent: workspace.event\ndata: ${JSON.stringify(payload)}\n\n`

function streamOf(frames: readonly string[]) {
  const encoder = new TextEncoder()
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const value of frames) controller.enqueue(encoder.encode(value))
        controller.close()
      },
    }),
    { headers: { 'content-type': 'text/event-stream' }, status: 200 }
  )
}

/** The reader-facing server: a transcript that grows while the stream is down. */
function fakeServer() {
  const requests: { method: string; url: URL }[] = []
  const transcript = [message(1)]
  let streamConnections = 0
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init)
    const url = new URL(request.url)
    requests.push({ method: request.method, url })
    const path = url.pathname
    if (path === '/api/workspaces/bootstrap')
      return Response.json({
        activeWorkspace: workspace,
        principal: { temporary: false },
        workspaces: [workspace],
      })
    if (path === '/api/workspaces') return Response.json([workspace])
    if (path === '/api/v1/account/summary')
      return Response.json({ workspaces: [{ mentions: 0, unreadChannels: 1, workspaceId }] })
    if (path === `/api/v1/workspaces/${workspaceId}/channels`) return Response.json([channel])
    if (path === `/api/v1/workspaces/${workspaceId}/agents`) return Response.json([lead])
    if (path === `/api/v1/workspaces/${workspaceId}/read-state`)
      return Response.json({ readState: [] })
    if (path === `/api/v1/workspaces/${workspaceId}/channels/${channelId}/messages`)
      return Response.json({ messages: [...transcript] })
    if (path === `/api/v1/workspaces/${workspaceId}/events`) {
      streamConnections += 1
      if (streamConnections === 1) {
        // The first connection applies message 1, then drops.
        return streamOf([frame(envelope(1), 'R1')])
      }
      if (streamConnections === 2) {
        // Someone posted while the reader was disconnected; the reconnect
        // replays it from the signed cursor and the stream stays up.
        transcript.push(message(2))
        return streamOf([frame(envelope(2), 'R2')])
      }
      return new Response(null, { status: 204 })
    }
    return new Response('unexpected route', { status: 500 })
  }) as typeof fetch
  return { fetchImpl, requests, streamConnections: () => streamConnections }
}

function memoryStorage() {
  const values = new Map<string, string>()
  return {
    getItem: (key: string) => values.get(key) ?? null,
    removeItem: (key: string) => void values.delete(key),
    setItem: (key: string, value: string) => void values.set(key, value),
  }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 20))

test('browse, reconnect and opening a transcript make zero model, catalog or lead-execution calls', async () => {
  const server = fakeServer()
  const client = createApiClient({ baseUrl: `${ORIGIN}/api`, fetchImpl: server.fetchImpl })
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const pending: (() => void)[] = []

  // 1. Browse: the workspace, its conversations and Agents, and the account's unread counts.
  const boot = await queryClient.fetchQuery(workspaceQueryOptions.bootstrap(client))
  expect(boot.activeWorkspace?.id).toBe(workspaceId)
  expect(await queryClient.fetchQuery(workspaceQueryOptions.list(client))).toHaveLength(1)
  const channels = await queryClient.fetchQuery(channelQueryOptions.list(client, workspaceId))
  expect(channels.map(({ id }) => id)).toEqual([channelId])
  const agents = await queryClient.fetchQuery(agentQueryOptions.list(client, workspaceId))
  expect(agents.map(({ id }) => id)).toEqual([leadId])
  await queryClient.fetchQuery(accountQueryOptions.summary(client))

  // 2. Reconnect: the event stream drops after one event and resumes from its signed cursor.
  const subscription = createWorkspaceEventSubscription({
    fetchImpl: server.fetchImpl,
    headers: () => client.eventStreamHeaders(),
    queryClient,
    schedule: (run) => {
      pending.push(run)
      return () => undefined
    },
    storage: memoryStorage(),
    url: client.workspaceEventStreamUrl(workspaceId),
    workspaceId,
  })
  try {
    await settle()
    expect(subscription.appliedSequence()).toBe(1)
    pending.shift()?.()
    await settle()
    expect(server.streamConnections()).toBe(2)
    expect(subscription.appliedSequence()).toBe(2)

    // 3. Open the transcript after the reconnect: it reads the message posted while offline.
    const transcript = new QueryObserver(
      queryClient,
      messageQueryOptions.list(client, workspaceId, channelId, { tail: true })
    )
    const unsubscribe = transcript.subscribe(() => undefined)
    await queryClient.fetchQuery(readStateQueryOptions.detail(client, workspaceId))
    await settle()
    expect(transcript.getCurrentResult().data?.messages.map(({ sequence }) => sequence)).toEqual([
      1, 2,
    ])
    unsubscribe()
  } finally {
    subscription.stop()
    queryClient.clear()
  }

  const paths = server.requests.map(({ url }) => url.pathname)
  // Every request stayed on Adea's own origin...
  expect(new Set(server.requests.map(({ url }) => url.origin))).toEqual(new Set([ORIGIN]))
  // ...none reached a model, a model catalog or a lead execution...
  expect(paths.filter((path) => MODEL_OR_EXECUTION_PATH.test(path))).toEqual([])
  // ...and the journey used exactly the reader routes, so no unknown call slipped through.
  expect(new Set(paths)).toEqual(
    new Set([
      '/api/workspaces/bootstrap',
      '/api/workspaces',
      '/api/v1/account/summary',
      `/api/v1/workspaces/${workspaceId}/channels`,
      `/api/v1/workspaces/${workspaceId}/agents`,
      `/api/v1/workspaces/${workspaceId}/events`,
      `/api/v1/workspaces/${workspaceId}/read-state`,
      `/api/v1/workspaces/${workspaceId}/channels/${channelId}/messages`,
    ])
  )
  // Only the bootstrap writes; every other step is a read.
  expect(
    server.requests
      .filter(({ method }) => method !== 'GET')
      .map(({ method, url }) => `${method} ${url.pathname}`)
  ).toEqual(['POST /api/workspaces/bootstrap'])
  // The reconnect presented the cursor of the last applied frame.
  const streams = server.requests.filter(({ url }) => url.pathname.endsWith('/events'))
  expect(streams[0]?.url.searchParams.get('cursor')).toBeNull()
  expect(streams[1]?.url.searchParams.get('cursor')).toBe('R1')
})
