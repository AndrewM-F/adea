import { afterEach, describe, expect, test } from 'bun:test'
import { generateKeyPairSync } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  decodeRuntimeEventHistoryPage,
  decodeRuntimeSession,
  type DevCommand,
  type DevOperation,
  type Scope,
} from '../../../packages/types/src/dev-runtime'
import type { ChannelAuthority } from '../shell/src/dev-runtime/channel/authority'
import { registerHarnessRuntime } from '../shell/src/dev-runtime/harness/register'
import { createPiSessionResolver, trimToBytes } from '../shell/src/dev-runtime/pi-sessions/resolver'
import { registerProjectSessionRuntime } from '../shell/src/dev-runtime/project-session/register'
import type { PiDeviceLocalHost } from '../shell/src/pi-device/local-credentials'

const scope: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}
const otherWorkspaceId = '00000000-0000-4000-8000-000000000099'
const cpWorkspace = `wsp_${'0'.repeat(26)}`
const otherCpWorkspace = `wsp_${'1'.repeat(26)}`
const dispatchId = `dispatch_${'a'.repeat(32)}`
const lead = `pi-lead:${dispatchId}`
const child = 'ses_01ARZ3NDEKTSV4RRFFQ69G5FAV'
const foreign = `pi-lead:dispatch_${'b'.repeat(32)}`
const unresolved = `pi-lead:dispatch_${'c'.repeat(32)}`
const intentId = '00000000-0000-4000-8000-000000000004'

const sessionRow = (runtimeSessionId: string, over: Record<string, unknown> = {}) => ({
  runtimeSessionId,
  role: runtimeSessionId.startsWith('pi-lead:') ? 'lead' : 'child',
  dispatchId: runtimeSessionId.startsWith('pi-lead:')
    ? runtimeSessionId.slice('pi-lead:'.length)
    : dispatchId,
  intentId,
  ...(runtimeSessionId.startsWith('ses_')
    ? { delegationId: 'dlg_01ARZ3NDEKTSV4RRFFQ69G5FAV' }
    : {}),
  executionId: 'exe_01ARZ3NDEKTSV4RRFFQ69G5FAV',
  attemptId: 'att_01ARZ3NDEKTSV4RRFFQ69G5FAV',
  state: 'running',
  startedAt: '2026-10-31T10:00:00.000Z',
  updatedAt: '2026-10-31T10:00:05.000Z',
  ...over,
})

const turnEvent = (runtimeSessionId: string, seq: number) => ({
  schemaVersion: 1,
  eventId: `evt-${seq}`,
  runtimeSessionId,
  harnessRunId: 'run-1',
  generation: 1,
  seq: String(seq),
  occurredAt: '2026-10-31T10:00:00.000Z',
  receivedAt: '2026-10-31T10:00:00.000Z',
  source: 'native',
  sourceEventId: `pi-${seq}`,
  confidence: 'authoritative',
  classification: 'workspace_private',
  kind: seq % 2 === 1 ? 'turn.assistant_delta' : 'turn.result',
  payload:
    seq % 2 === 1
      ? { messageId: `m${seq}`, deltaIndex: 0, text: `part ${seq}` }
      : { messageId: `m${seq - 1}` },
})

/**
 * A fake Pi host: the CP workspace it serves holds the lead and child of one turn, and a turn whose
 * intent is unresolved (listed; its events read refused). Another CP workspace holds `foreign`.
 */
function fakePiHost(eventCount: Readonly<Record<string, number>> = { [lead]: 4, [child]: 3 }) {
  const calls: { path: string; body: Record<string, any>; authorization: string }[] = []
  const store: Record<string, string[]> = {
    [cpWorkspace]: [child, lead, unresolved].toSorted(),
    [otherCpWorkspace]: [foreign],
  }
  const fetchImpl = (async (url: URL | string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Record<string, any>
    const path = new URL(String(url)).pathname
    calls.push({
      path,
      body,
      authorization: new Headers(init?.headers).get('authorization') ?? '',
    })
    const ok = (data: unknown) =>
      Response.json({
        contractVersion: body.contractVersion,
        requestId: body.requestId,
        correlation: body.correlation,
        data,
      })
    const ids = store[body.workspaceId] ?? []
    if (path === '/v3/pi-durable/lead-dispatches/sessions') {
      const { runtimeSessionId, after, limit = 256 } = body.parameters
      const matching = ids.filter(
        (id) =>
          (runtimeSessionId === undefined || id === runtimeSessionId) &&
          (after === undefined || id > after)
      )
      return ok({ sessions: matching.slice(0, limit).map((id) => sessionRow(id)) })
    }
    if (path === '/v3/pi-durable/lead-dispatches/session-events') {
      const { runtimeSessionId, afterSeq, limit = 256 } = body.parameters
      if (!ids.includes(runtimeSessionId) || runtimeSessionId === unresolved)
        return Response.json(
          {
            contractVersion: body.contractVersion,
            requestId: body.requestId,
            correlation: body.correlation,
            error: {
              code: runtimeSessionId === unresolved ? 'PI_LEAD_UNAVAILABLE' : 'PI_LEAD_MISSING',
            },
          },
          { status: runtimeSessionId === unresolved ? 409 : 404 }
        )
      const total = eventCount[runtimeSessionId] ?? 0
      const events: unknown[] = []
      for (let seq = afterSeq + 1; seq <= Math.min(total, afterSeq + limit); seq += 1)
        events.push(turnEvent(runtimeSessionId, seq))
      return ok({
        contractVersion: 1,
        runtimeSessionId,
        events,
        nextSeq: afterSeq + events.length,
        complete: afterSeq + events.length >= total,
      })
    }
    return new Response(null, { status: 404 })
  }) as typeof fetch
  return { calls, fetchImpl }
}

function localHost(workspaceId = scope.workspaceId, controlPlaneWorkspaceId = cpWorkspace) {
  const { privateKey } = generateKeyPairSync('ed25519')
  let rechecks = 0
  const host = {
    workspaceId,
    hostOrigin: 'http://127.0.0.1:3210',
    pairing: { controlPlaneWorkspaceId, assertionIssuer: 'adea-node:rn_1' },
    identity: { localServiceKey: privateKey },
    ready: () => true,
    recheck: () => {
      rechecks += 1
    },
  } as unknown as PiDeviceLocalHost
  return { host, rechecks: () => rechecks }
}

const dirs: string[] = []
afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })))

function composed(
  input: { host?: PiDeviceLocalHost; events?: Readonly<Record<string, number>> } = {}
) {
  const pi = fakePiHost(input.events)
  const host = input.host ?? localHost().host
  const piSessions = createPiSessionResolver({ scope, host: () => host, fetchImpl: pi.fetchImpl })
  const dataDir = mkdtempSync(join(tmpdir(), 'adea-pi-sessions-'))
  dirs.push(dataDir)
  const providers = new Map<DevOperation, (command: DevCommand) => unknown>()
  const authority = {
    registerCommandProvider: (operation: DevOperation, handler: (command: DevCommand) => unknown) =>
      providers.set(operation, handler),
    registerStreamProvider() {},
    mintStreamGrant() {
      throw new Error('no stream grants in this test')
    },
    reauthorizeCommand: async () => () => {},
  } as unknown as ChannelAuthority
  const projectSession = registerProjectSessionRuntime({ authority, dataDir, scope, piSessions })
  registerHarnessRuntime({
    authority,
    dataDir,
    scope,
    piSessions,
    resolveSession: (id) => projectSession.getSession(id),
    persistSession: (session) => projectSession.upsertSession(session),
  })
  const call = async (
    operation: DevOperation,
    body: Record<string, unknown>,
    resource?: DevCommand['resource']
  ) => {
    const handler = providers.get(operation)
    if (!handler) throw new Error(`no provider for ${operation}`)
    return handler({
      schemaVersion: 1,
      operation,
      requestId: '00000000-0000-4000-8000-0000000000aa',
      nonce: 'test-nonce-test-nonce-00',
      issuedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      scope,
      capabilities: [],
      body,
      ...(resource ? { resource } : {}),
    } as DevCommand)
  }
  const history = (runtimeSessionId: string, body: Record<string, unknown> = {}) =>
    call(
      'dev.session.history',
      { runtimeSessionId, expectedGeneration: 1, ...body },
      { kind: 'runtime_session', id: runtimeSessionId, generation: 1 }
    )
  return { call, history, calls: pi.calls }
}

async function refusal(run: () => unknown): Promise<string> {
  try {
    await run()
  } catch (error) {
    return String((error as { code?: unknown }).code ?? (error as Error).message)
  }
  throw new Error('expected a refusal')
}

describe('Pi sessions in the desktop Dev runtime', () => {
  test('a lead session is listed by id with its scope, lifecycle and generation', async () => {
    const { call, calls } = composed()
    const page = (await call('dev.session.list', { runtimeSessionId: lead, limit: 1 })) as {
      items: Record<string, any>[]
      nextCursor?: string
    }
    expect(page.items).toHaveLength(1)
    const [session] = page.items
    expect(session).toMatchObject({
      kind: 'pi_durable',
      id: lead,
      scope,
      lifecycle: 'active',
      generation: 1,
      archived: false,
      pi: { role: 'lead', dispatchId },
    })
    expect(session!.projectId).toBeUndefined()
    expect(page.nextCursor).toBeUndefined()
    // The reply decodes as a Dev session list item.
    expect(decodeRuntimeSession(session)).toEqual(session as never)
    // The Pi host is asked for exactly this session, in the paired CP workspace, as Adea, read-only.
    expect(calls).toHaveLength(1)
    expect(calls[0]!.path).toBe('/v3/pi-durable/lead-dispatches/sessions')
    expect(calls[0]!.body).toMatchObject({
      contractVersion: { major: 4, minor: 0 },
      operation: 'pi-durable.lead.sessions',
      workspaceId: cpWorkspace,
      caller: { servicePrincipalId: 'svc_agent-hq' },
      parameters: { runtimeSessionId: lead, limit: 1 },
    })
    const claims = JSON.parse(
      Buffer.from(calls[0]!.authorization.split('.')[1]!, 'base64url').toString()
    )
    expect(claims.scopes).toEqual(['execution:read'])
    expect(claims.workspaceIds).toEqual([cpWorkspace])
  })

  test('a child session resolves by its own session id, by list and by get', async () => {
    const { call } = composed()
    const page = (await call('dev.session.list', { runtimeSessionId: child, limit: 1 })) as {
      items: Record<string, any>[]
    }
    expect(page.items).toHaveLength(1)
    expect(page.items[0]).toMatchObject({
      id: child,
      scope,
      generation: 1,
      pi: { role: 'child', dispatchId, delegationId: 'dlg_01ARZ3NDEKTSV4RRFFQ69G5FAV' },
    })
    expect(await call('dev.session.get', { runtimeSessionId: child })).toEqual(page.items[0])
  })

  test('lead and child history pages are the session journals and pass the Dev history decoder', async () => {
    const { history, calls } = composed()
    for (const [id, count] of [
      [lead, 4],
      [child, 3],
    ] as const) {
      const page = decodeRuntimeEventHistoryPage(await history(id))
      expect(page.runtimeSessionId).toBe(id)
      expect(page.generation).toBe(1)
      expect(page.items.map((event) => event.seq)).toEqual(
        Array.from({ length: count }, (_, index) => String(index + 1))
      )
      expect(page.items.every((event) => event.runtimeSessionId === id)).toBe(true)
      expect(page).toMatchObject({
        beforeSequence: String(count + 1),
        retainedFromSequence: '1',
        retainedThroughSequence: String(count),
        historyStart: 'generation_start',
      })
      expect(page.nextCursor).toBeUndefined()
    }
    // Only reads: the session list and the session events, never a command.
    expect(new Set(calls.map((entry) => entry.body.operation))).toEqual(
      new Set(['pi-durable.lead.sessions', 'pi-durable.lead.session-events'])
    )
  })

  test('history pages backwards through a long transcript with a cursor', async () => {
    const { history } = composed({ events: { [lead]: 600, [child]: 0 } })
    const newest = decodeRuntimeEventHistoryPage(await history(lead, { limit: 200 }))
    expect(newest.items[0]!.seq).toBe('401')
    expect(newest.items.at(-1)!.seq).toBe('600')
    expect(newest.nextCursor).toBe('401')
    const older = decodeRuntimeEventHistoryPage(
      await history(lead, { limit: 500, beforeSequence: newest.nextCursor })
    )
    expect(older.items[0]!.seq).toBe('1')
    expect(older.items.at(-1)!.seq).toBe('400')
    expect(older.nextCursor).toBeUndefined()
    // A session with no events yet has no history, not an invented one.
    const empty = decodeRuntimeEventHistoryPage(await history(child))
    expect(empty.historyStart).toBe('unavailable')
    expect(empty.items).toEqual([])
  })

  test('a long transcript is read from near its end, not from its first event', async () => {
    const events: Record<string, number> = { [lead]: 20_000, [child]: 0 }
    const { history, calls } = composed({ events })
    const eventReads = () =>
      calls.filter((call) => call.body.operation === 'pi-durable.lead.session-events')
    const first = decodeRuntimeEventHistoryPage(await history(lead, { limit: 200 }))
    expect(first.items.map((item) => item.seq)).toEqual(
      Array.from({ length: 200 }, (_, index) => String(19_801 + index))
    )
    // The first read has to find the end; it learns the length.
    expect(eventReads().length).toBe(80)
    calls.length = 0
    // The journal grows; the next newest page starts on the page grid near the known end.
    events[lead] = 20_300
    const second = decodeRuntimeEventHistoryPage(await history(lead, { limit: 200 }))
    expect(second.items[0]!.seq).toBe('20101')
    expect(second.items.at(-1)!.seq).toBe('20300')
    expect(second.retainedThroughSequence).toBe('20300')
    expect(eventReads().map((call) => call.body.parameters.afterSeq)).toEqual([
      19_712, 19_968, 20_224, 20_300,
    ])
    calls.length = 0
    // An older page reads only the pages its window needs.
    const older = decodeRuntimeEventHistoryPage(
      await history(lead, { limit: 200, beforeSequence: '5000' })
    )
    expect(older.items[0]!.seq).toBe('4800')
    expect(older.items.at(-1)!.seq).toBe('4999')
    expect(older.nextCursor).toBe('4800')
    expect(eventReads().map((call) => call.body.parameters.afterSeq)).toEqual([4608, 4864])
  })

  test('a journal shorter than this machine last saw is read again from the start', async () => {
    const events: Record<string, number> = { [lead]: 3_000, [child]: 0 }
    const { history } = composed({ events })
    await history(lead, { limit: 100 })
    events[lead] = 40
    const page = decodeRuntimeEventHistoryPage(await history(lead, { limit: 100 }))
    expect(page.items.map((item) => item.seq)).toEqual(
      Array.from({ length: 40 }, (_, index) => String(index + 1))
    )
    const beyond = decodeRuntimeEventHistoryPage(
      await history(lead, { limit: 10, beforeSequence: '2000' })
    )
    expect(beyond.items.map((item) => item.seq)).toEqual(
      Array.from({ length: 10 }, (_, index) => String(index + 31))
    )
  })

  test('a page is trimmed to its byte budget from the oldest end, exactly as whole-array JSON', () => {
    const window = Array.from({ length: 300 }, (_, index) => ({
      seq: String(index + 1),
      text: 'é'.repeat((index * 37) % 900),
    }))
    for (const budget of [2, 100, 5_000, 60_000, 400_000]) {
      let expected = window
      while (
        expected.length > 1 &&
        new TextEncoder().encode(JSON.stringify(expected)).byteLength > budget
      )
        expected = expected.slice(1)
      expect(trimToBytes(window, budget)).toEqual(expected)
    }
  })

  test("another workspace's Pi sessions are never returned", async () => {
    const { call, calls } = composed()
    // The paired Pi host does not hold the other workspace's session.
    expect(await call('dev.session.list', { runtimeSessionId: foreign, limit: 1 })).toMatchObject({
      items: [],
    })
    expect(await refusal(() => call('dev.session.get', { runtimeSessionId: foreign }))).toBe(
      'not_found'
    )
    expect(calls.every((entry) => entry.body.workspaceId === cpWorkspace)).toBe(true)

    // A Pi host running for another Adea workspace is never asked.
    const elsewhere = composed({ host: localHost(otherWorkspaceId, otherCpWorkspace).host })
    expect(
      await refusal(() =>
        elsewhere.call('dev.session.list', { runtimeSessionId: foreign, limit: 1 })
      )
    ).toBe('unavailable')
    expect(elsewhere.calls).toEqual([])
  })

  test('a lead whose intent is unresolved is listed, but its history is refused', async () => {
    const { call, history } = composed()
    expect(
      (
        (await call('dev.session.list', { runtimeSessionId: unresolved, limit: 1 })) as {
          items: unknown[]
        }
      ).items
    ).toHaveLength(1)
    expect(await refusal(() => history(unresolved))).toBe('unavailable')
  })

  test('Pi sessions stay out of project listings and refuse every mutation and stream', async () => {
    const { call } = composed()
    expect(await call('dev.session.list', { limit: 200 })).toMatchObject({ items: [] })
    expect(
      await call('dev.session.list', { runtimeSessionId: lead, projectId: scope.accountId })
    ).toMatchObject({ items: [] })
    for (const [operation, body] of [
      ['dev.session.archive', { runtimeSessionId: lead, expectedGeneration: 1 }],
      ['dev.session.unarchive', { runtimeSessionId: child, expectedGeneration: 1 }],
      ['dev.session.delete', { runtimeSessionId: child, expectedGeneration: 1 }],
      [
        'dev.session.transferInput',
        {
          runtimeSessionId: lead,
          expectedGeneration: 1,
          fromView: 'chat',
          toView: 'dev',
          expectedOwnerVersion: 1,
        },
      ],
      ['dev.session.events', { runtimeSessionId: child, expectedGeneration: 1, direction: 'read' }],
    ] as const)
      expect([operation, await refusal(() => call(operation, body))]).toEqual([
        operation,
        'capability_unavailable',
      ])
  })

  test('history binds the session resource at generation 1', async () => {
    const { call } = composed()
    expect(
      await refusal(() =>
        call(
          'dev.session.history',
          { runtimeSessionId: lead, expectedGeneration: 1 },
          { kind: 'runtime_session', id: child, generation: 1 }
        )
      )
    ).toBe('identity_mismatch')
    expect(
      await refusal(() =>
        call(
          'dev.session.history',
          { runtimeSessionId: lead, expectedGeneration: 2 },
          { kind: 'runtime_session', id: lead, generation: 1 }
        )
      )
    ).toBe('stale_generation')
  })
})
