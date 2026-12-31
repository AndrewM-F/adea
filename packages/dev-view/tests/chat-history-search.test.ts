import { describe, expect, test } from 'bun:test'
import type { HarnessRun, RuntimeEvent, RuntimeSession, Scope } from '@adea-ai/types/dev-runtime'

import {
  conversationSearchRowLabel,
  exportTranscriptWindow,
  searchConversationHistory,
  virtualSearchRows,
} from '../src/chat/search'

const SCOPE: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}

const session: RuntimeSession = {
  id: 'session-1',
  scope: SCOPE,
  projectId: 'project-1',
  repoId: 'repo-1',
  worktreeId: 'worktree-1',
  displayName: 'Adea task',
  lifecycle: 'active',
  archived: false,
  projection: 'structured',
  generation: 2,
  version: 3,
}

const run: HarnessRun = {
  id: 'run-2',
  scope: SCOPE,
  runtimeSessionId: session.id,
  installationId: 'installation-1',
  agentProfile: { id: 'profile-1', version: 1, displayName: 'Agent', capabilityPolicyVersion: 1 },
  state: 'completed',
  generation: 2,
  startedAt: '2026-09-22T10:00:00.000Z',
  finishedAt: '2026-09-22T10:01:00.000Z',
  version: 2,
}

function event(overrides: Partial<RuntimeEvent>): RuntimeEvent {
  return {
    schemaVersion: 1,
    eventId: 'event-1',
    runtimeSessionId: session.id,
    generation: 2,
    seq: '1',
    occurredAt: '2026-09-22T10:00:10.000Z',
    receivedAt: '2026-09-22T10:00:10.000Z',
    source: 'host',
    sourceEventId: 'source-1',
    confidence: 'authoritative',
    classification: 'workspace_metadata',
    kind: 'turn.user_input',
    payload: { text: 'deploy token_sk-secret-value from /Users/example/private' },
    ...overrides,
  }
}

describe('searchConversationHistory', () => {
  test('never returns credential-classified events, with or without a query', () => {
    const events = new Map([
      [
        session.id,
        [
          event({ eventId: 'safe', seq: '1', payload: { text: 'rotate the staging key' } }),
          event({
            eventId: 'cred',
            seq: '2',
            classification: 'credential',
            payload: { text: 'rotate the staging key to hunter2' },
          }),
        ],
      ],
    ])
    for (const query of ['', 'rotate', 'hunter2']) {
      const page = searchConversationHistory({
        sessions: [session],
        runs: [],
        events,
        query,
        matchOn: 'preview',
      })
      expect(page.items.map((row) => row.id)).not.toContain('event:cred')
      expect(JSON.stringify(page.items)).not.toContain('hunter2')
    }
  })

  test('searches canonical runs and event windows with jump targets and redaction', () => {
    const page = searchConversationHistory({
      sessions: [session],
      runs: [run],
      events: new Map([
        [
          session.id,
          [
            event({}),
            event({
              eventId: 'approval-1',
              sourceEventId: 'approval-source',
              seq: '2',
              kind: 'approval.requested',
              payload: { title: 'Deploy' },
            }),
          ],
        ],
      ]),
      query: 'deploy',
      limit: 10,
    })

    expect(page.totalMatches).toBe(2)
    expect(page.items.map((item) => item.kind)).toEqual(['prompt', 'approval'])
    const prompt = page.items.find((item) => item.kind === 'prompt')
    expect(prompt?.preview).toContain('[secret redacted]')
    expect(prompt?.preview).toContain('~/private')
    expect(prompt?.jump).toMatchObject({ runtimeSessionId: session.id, eventId: 'event-1' })
  })

  test('matchOn preview ignores the session title and kind', () => {
    const input = {
      sessions: [{ ...session, displayName: 'Deploy planning' }],
      runs: [],
      events: new Map([
        [
          session.id,
          [
            event({ payload: { text: 'write the release notes' } }),
            event({
              eventId: 'event-2',
              sourceEventId: 'source-2',
              seq: '2',
              payload: { text: 'deploy the staging build' },
            }),
          ],
        ],
      ]),
      limit: 10,
    }
    expect(searchConversationHistory({ ...input, query: 'deploy' }).totalMatches).toBe(2)
    const scoped = searchConversationHistory({ ...input, query: 'deploy', matchOn: 'preview' })
    expect(scoped.items.map((item) => item.preview)).toEqual(['deploy the staging build'])
    expect(
      searchConversationHistory({ ...input, query: 'prompt', matchOn: 'preview' }).totalMatches
    ).toBe(0)
  })

  test('paginates with an opaque bounded cursor and virtualizes a result window', () => {
    const page = searchConversationHistory({
      sessions: [session],
      runs: [run, { ...run, id: 'run-1', startedAt: '2026-09-22T09:00:00.000Z' }],
      events: new Map(),
      limit: 1,
    })
    expect(page.items).toHaveLength(1)
    expect(page.nextCursor).toMatch(/^v1\./)
    const next = searchConversationHistory({
      sessions: [session],
      runs: [run, { ...run, id: 'run-1', startedAt: '2026-09-22T09:00:00.000Z' }],
      events: new Map(),
      cursor: page.nextCursor,
      limit: 1,
    })
    expect(next.items[0]?.id).not.toBe(page.items[0]?.id)
    expect(
      virtualSearchRows([...page.items, ...next.items], { start: 1, visible: 1, overscan: 0 })
    ).toHaveLength(1)
  })

  test('reuses ordered rows across equivalent inputs and rebuilds when records change', () => {
    const mutableSession = { ...session, displayName: 'Deploy planning' }
    const secondSession = { ...session, id: 'session-2', displayName: 'Second search title' }
    const mutableRun = { ...run }
    const firstEvents = [event({ eventId: 'a-1', seq: '1', payload: { text: 'deploy alpha' } })]
    const secondEvents = [
      event({
        runtimeSessionId: secondSession.id,
        eventId: 'b-1',
        seq: '1',
        occurredAt: '2026-09-22T10:00:20.000Z',
        payload: { text: 'deploy beta' },
      }),
    ]
    const events = new Map<string, RuntimeEvent[]>([
      [mutableSession.id, firstEvents],
      [secondSession.id, secondEvents],
    ])
    const input = {
      sessions: [mutableSession, secondSession],
      runs: [mutableRun],
      events,
      query: 'deploy',
      limit: 10,
    }
    const initial = searchConversationHistory(input)
    expect(initial.totalMatches).toBe(3)
    const wrapped = searchConversationHistory({
      ...input,
      sessions: [...input.sessions],
      runs: [...input.runs],
      events: new Map(events),
    })
    expect(wrapped.items.map((row) => row.id)).toEqual(initial.items.map((row) => row.id))
    expect(wrapped.items.every((row, index) => row === initial.items[index])).toBe(true)

    firstEvents.push(
      event({
        eventId: 'a-2',
        seq: '2',
        occurredAt: '2026-09-22T10:00:30.000Z',
        payload: { text: 'deploy gamma' },
      })
    )
    expect(searchConversationHistory(input).items[0]?.id).toBe('event:a-2')
    firstEvents.pop()
    expect(searchConversationHistory(input).items.map((row) => row.id)).toEqual(
      initial.items.map((row) => row.id)
    )

    mutableSession.displayName = 'Renamed release title'
    events.set(secondSession.id, [
      event({
        runtimeSessionId: secondSession.id,
        eventId: 'b-2',
        seq: '2',
        occurredAt: '2026-09-22T10:00:40.000Z',
        payload: { text: 'deploy delta' },
      }),
      ...secondEvents,
    ])
    expect(searchConversationHistory({ ...input, query: 'release' }).totalMatches).toBe(2)
    expect(
      searchConversationHistory({ ...input, query: 'delta', matchOn: 'preview' }).items.map(
        (row) => row.id
      )
    ).toEqual(['event:b-2'])

    mutableRun.state = 'cancelled'
    mutableRun.startedAt = undefined
    expect(
      searchConversationHistory({ ...input, query: 'cancelled', matchOn: 'preview' }).items.map(
        (row) => row.id
      )
    ).toEqual(['run:run-2'])
  })

  test('keeps tie order, unicode folding and literal queries across cached searches', () => {
    const events = new Map([
      [
        session.id,
        [
          event({
            eventId: 'c',
            seq: '3',
            occurredAt: '2026-09-22T10:00:10.000Z',
            payload: { text: 'éclair λambda [.* deploy' },
          }),
          event({
            eventId: 'a',
            seq: '1',
            occurredAt: '2026-09-22T10:00:10.000Z',
            payload: { text: 'éclair λambda [.* deploy' },
          }),
          event({
            eventId: 'b',
            seq: '2',
            occurredAt: '2026-09-22T10:00:10.000Z',
            payload: { text: 'éclair λambda [.* deploy' },
          }),
          event({
            eventId: 'bad',
            seq: 'not-a-number',
            occurredAt: '2026-09-22T10:00:05.000Z',
            payload: { text: 'éclair λambda [.* deploy' },
          }),
        ],
      ],
    ])
    const input = {
      sessions: [session],
      runs: [],
      events,
      query: 'ÉCLAIR',
      matchOn: 'preview' as const,
      limit: 1,
    }
    const first = searchConversationHistory(input)
    expect(first.totalMatches).toBe(4)
    expect(first.items.map((row) => row.id)).toEqual(['event:c'])
    const next = searchConversationHistory({ ...input, cursor: first.nextCursor })
    expect(next.items.map((row) => row.id)).toEqual(['event:b'])
    expect(searchConversationHistory({ ...input, query: 'ΛAMBDA' }).totalMatches).toBe(4)
    const literal = searchConversationHistory({ ...input, query: '[.*', limit: 10 })
    expect(literal.items.map((row) => row.id)).toEqual([
      'event:c',
      'event:b',
      'event:a',
      'event:bad',
    ])
  })
})

describe('exportTranscriptWindow', () => {
  test('exports only the requested generation and bounded redacted fields', () => {
    const result = exportTranscriptWindow(
      [event({}), event({ eventId: 'other-generation', generation: 1, seq: '2' })],
      { runtimeSessionId: session.id, generation: 2 }
    )
    expect(result.exportedEvents).toBe(1)
    expect(result.truncated).toBe(false)
    expect(result.text).toContain('[secret redacted]')
    expect(result.text).not.toContain('supersecret')
  })

  test('caps matching events at maxEvents and reports the truncation', () => {
    const result = exportTranscriptWindow([event({}), event({ eventId: 'event-3', seq: '3' })], {
      runtimeSessionId: session.id,
      generation: 2,
      maxEvents: 1,
    })
    expect(result.exportedEvents).toBe(1)
    expect(result.truncated).toBe(true)
  })
})

describe('conversationSearchRowLabel', () => {
  test('names a result by its session title, matched kind, and preview', () => {
    const page = searchConversationHistory({
      sessions: [session],
      runs: [],
      events: new Map([
        [
          session.id,
          [
            event({}),
            event({
              eventId: 'approval-1',
              sourceEventId: 'approval-source',
              seq: '2',
              kind: 'approval.requested',
              payload: { title: 'Deploy' },
            }),
          ],
        ],
      ]),
      query: 'deploy',
      limit: 10,
    })
    const labels = page.items.map(conversationSearchRowLabel)
    expect(new Set(labels).size).toBe(labels.length)
    expect(labels).toContain('Adea task, approval: Deploy')
  })
})
