import { describe, expect, test } from 'bun:test'
import type { DevCommand, DevReply, RuntimeEvent } from '@adea-ai/types/dev-runtime'
import {
  agentSessionScope,
  linkedAgentSessionId,
  readAgentSession,
  readAgentSessionRecord,
} from '../src/lib/agent-session-read'

const scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}
const sessionId = 'ses_01ARZ3NDEKTSV4RRFFQ69G5FAV'
const session = (overrides: Record<string, unknown> = {}) => ({
  id: sessionId,
  scope,
  displayName: 'Reviewer',
  lifecycle: 'active',
  archived: false,
  generation: 2,
  version: 1,
  ...overrides,
})
const event = (seq: number): RuntimeEvent => ({
  schemaVersion: 1,
  eventId: `event-${seq}`,
  runtimeSessionId: sessionId,
  generation: 2,
  seq: String(seq),
  occurredAt: '2026-10-31T00:00:00Z',
  receivedAt: '2026-10-31T00:00:00Z',
  source: 'host',
  sourceEventId: `source-${seq}`,
  confidence: 'authoritative',
  classification: 'workspace_private',
  kind: 'turn.user_input',
  payload: { text: `prompt ${seq}` },
})
const page = (overrides: Record<string, unknown> = {}) => ({
  runtimeSessionId: sessionId,
  generation: 2,
  beforeSequence: '4',
  retainedFromSequence: '1',
  retainedThroughSequence: '3',
  historyStart: 'generation_start',
  items: [event(1), event(2), event(3)],
  ...overrides,
})
const reply = (command: DevCommand, value: unknown): DevReply =>
  ({
    schemaVersion: 1,
    operation: command.operation,
    requestId: command.requestId,
    ok: true,
    observedAt: '2026-10-31T00:00:00.000Z',
    value,
  }) as DevReply
const runtime = (values: { get?: unknown; history?: unknown }, seen: DevCommand[] = []) => ({
  execute: async (command: DevCommand) => {
    seen.push(command)
    if (command.operation === 'dev.session.list')
      return reply(command, { items: [values.get ?? session()] })
    if (command.operation === 'dev.session.history') return reply(command, values.history ?? page())
    throw new Error(`unexpected ${command.operation}`)
  },
})

describe('Octy session read', () => {
  test('reads the session and its transcript, and only reads', async () => {
    const seen: DevCommand[] = []
    const value = await readAgentSession(runtime({}, seen), scope, sessionId)
    expect(value.session).toEqual({
      id: sessionId,
      displayName: 'Reviewer',
      lifecycle: 'active',
      generation: 2,
    })
    expect(value.events.map((item) => item.seq)).toEqual(['1', '2', '3'])
    expect(value.truncated).toBe(false)
    expect(seen.map((command) => command.operation)).toEqual([
      'dev.session.list',
      'dev.session.history',
    ])
    expect(seen[0]!.body).toEqual({ runtimeSessionId: sessionId, limit: 1 })
    expect(seen[1]!.body).toMatchObject({ runtimeSessionId: sessionId, expectedGeneration: 2 })
  })

  test('says when older events were left out', async () => {
    const value = await readAgentSession(
      runtime({ history: page({ items: [event(2), event(3)], nextCursor: 'older' }) }),
      scope,
      sessionId
    )
    expect(value.truncated).toBe(true)
  })

  test("a project's own session keeps its project, so Dev opens it in that project", async () => {
    const record = await readAgentSessionRecord(
      runtime({ get: session({ projectId: 'project-a' }) }),
      scope,
      sessionId
    )
    expect(record.projectId).toBe('project-a')
  })

  test('refuses a reply about another session or another workspace', async () => {
    for (const get of [
      session({ id: 'ses_other' }),
      session({ scope: { ...scope, workspaceId: '00000000-0000-4000-8000-000000000099' } }),
    ])
      await expect(readAgentSession(runtime({ get }), scope, sessionId)).rejects.toThrow()
    await expect(
      readAgentSession(
        runtime({ history: page({ runtimeSessionId: 'ses_other' }) }),
        scope,
        sessionId
      )
    ).rejects.toThrow()
  })
})

const service = (
  options: {
    bound?: boolean
    ready?: Promise<void>
    status?: 'ready' | 'unavailable'
    get?: unknown
  },
  seen: DevCommand[] = []
) => {
  let bound = options.bound ?? true
  void options.ready?.then(() => {
    bound = true
  })
  return {
    ...runtime({ get: options.get }, seen),
    ...(options.ready ? { ready: options.ready } : {}),
    preferenceScope: () => (bound ? scope : undefined),
    state: () =>
      options.status === 'unavailable'
        ? ({ status: 'unavailable', reason: 'channel_unauthenticated' } as const)
        : ({ status: 'ready' } as const),
  }
}

describe('Open in Dev for a lead or child session', () => {
  test("a Pi session opens in the Octy session view even when Dev's read of it fails", async () => {
    // The project deep link cannot show it: Dev's project lists never contain a Pi session.
    const seen: DevCommand[] = []
    expect(await agentSessionScope(service({ status: 'unavailable' }, seen), sessionId)).toEqual(
      scope
    )
    expect(seen).toEqual([])
  })

  test('waits for a runtime that is still binding instead of falling back', async () => {
    let finish!: () => void
    const ready = new Promise<void>((resolve) => (finish = resolve))
    const pending = agentSessionScope(service({ bound: false, ready }), sessionId)
    finish()
    expect(await pending).toEqual(scope)
  })

  test('without a runtime scope nothing can show it', async () => {
    expect(await agentSessionScope(service({ bound: false }), sessionId)).toBeUndefined()
  })

  test("a project's own session keeps the project deep link", async () => {
    const id = 'harness-session-1'
    expect(
      await agentSessionScope(service({ get: session({ id, projectId: 'project-a' }) }), id)
    ).toBeUndefined()
    expect(await agentSessionScope(service({ get: session({ id }) }), id)).toEqual(scope)
  })

  test('a Dev link naming a Pi session is recognised; other links are left to Dev', () => {
    const base = 'http://127.0.0.1:4791/?scene=home'
    expect(linkedAgentSessionId(`${base}&view=dev&devSession=${sessionId}`)).toBe(sessionId)
    expect(linkedAgentSessionId(`${base}&view=agent&devSession=${sessionId}`)).toBeUndefined()
    expect(linkedAgentSessionId(`${base}&view=dev&devSession=harness-1`)).toBeUndefined()
    expect(linkedAgentSessionId(`${base}&view=dev`)).toBeUndefined()
  })
})
