import { describe, expect, test } from 'bun:test'
import type { DevCommand, DevReply, RuntimeEvent } from '@adea-ai/types/dev-runtime'
import { readAgentSession, readAgentSessionRecord } from '../src/lib/agent-session-read'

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
