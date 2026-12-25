import { describe, expect, test } from 'bun:test'

import { expandAll, formatToken } from '@adea-ai/ui/components/conversation/paste-tokens'

import {
  encodeCbor,
  type DevReply,
  type RuntimeEvent,
  type RuntimeSession,
  type Scope,
} from '@adea-ai/types/dev-runtime'
import type { DevRuntimeService, DevStreamTransportSocket } from '../src/platform'
import {
  CHAT_CLOSED_TRANSCRIPTS_KEPT,
  createChatConversationModel,
  deriveConversationStatus,
  deriveConversationTitle,
  projectChatConversations,
  type ChatUserInput,
} from '../src/chat/model'
import { beginInitialReply, createRendererFirstReply } from '../src/chat/model/renderer-first-reply'
import {
  acceptRuntimeEvent,
  acceptRuntimeStreamFrame,
  createTranscriptAccumulator,
  transcriptHistoryNotice,
  transcriptWindow,
  type TranscriptAccumulator,
} from '../src/chat/model/transcript'

const SCOPE: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}

function session(overrides: Partial<RuntimeSession> = {}): RuntimeSession {
  return {
    id: '00000000-0000-4000-8000-000000000010',
    scope: SCOPE,
    projectId: 'project-1',
    repoId: 'repo-1',
    worktreeId: 'worktree-1',
    lifecycle: 'active',
    archived: false,
    projection: 'structured',
    generation: 1,
    version: 1,
    ...overrides,
  }
}

function event(overrides: Partial<RuntimeEvent> = {}): RuntimeEvent {
  return {
    schemaVersion: 1,
    eventId: 'event-1',
    runtimeSessionId: session().id,
    generation: 1,
    seq: '1',
    occurredAt: '2026-09-22T10:00:00.000Z',
    receivedAt: '2026-09-22T10:00:00.000Z',
    source: 'host',
    sourceEventId: 'source-1',
    confidence: 'authoritative',
    classification: 'workspace_metadata',
    kind: 'session.created',
    payload: {},
    ...overrides,
  }
}

function ok<T>(operation: DevReply['operation'], value: T, requestId = 'request-1'): DevReply {
  return {
    schemaVersion: 1,
    operation,
    requestId,
    ok: true,
    value,
    observedAt: '2026-09-22T10:00:00.000Z',
  } as DevReply
}

function hierarchyReply(operation: DevReply['operation']): DevReply | undefined {
  if (operation === 'dev.project.list')
    return ok(operation, {
      items: [
        {
          id: 'project-1',
          scope: SCOPE,
          repoIds: ['repo-1'],
          lifecycle: 'ready',
          version: 1,
        },
      ],
      observedAt: '2026-09-22T10:00:00Z',
    })
  return undefined
}

describe('projectChatConversations', () => {
  test('projects bindings and sessions with no chat-owned identity and canonical title', () => {
    const first = session({ displayName: 'Runtime label' })
    const second = session({
      id: '00000000-0000-4000-8000-000000000011',
      lifecycle: 'completed',
      projectId: 'project-2',
    })
    const projected = projectChatConversations({
      scope: SCOPE,
      projectNames: new Map([['project-1', 'Adea']]),
      projects: [
        {
          id: 'project-1',
          scope: SCOPE,
          repoIds: ['repo-1'],
          lifecycle: 'ready',
          version: 1,
        },
        {
          id: 'project-2',
          scope: SCOPE,
          repoIds: ['repo-1'],
          lifecycle: 'ready',
          version: 1,
        },
      ],
      sessions: [first, second],
      events: new Map([
        [
          first.id,
          [
            event({
              runtimeSessionId: first.id,
              kind: 'turn.user_input',
              payload: { text: '  Fix the login flow  ' },
            }),
          ],
        ],
      ]),
    })

    expect(projected.conversations).toHaveLength(2)
    expect(projected.conversations[0]).toMatchObject({
      runtimeSessionId: first.id,
      title: 'Fix the login flow',
      status: 'active',
      retention: { complete: false },
    })
    expect(projected.conversations[1]).toMatchObject({
      runtimeSessionId: second.id,
      title: 'New conversation',
      status: 'completed',
    })
    expect('conversationId' in projected.conversations[0]!).toBe(false)
    expect('groupIds' in projected.conversations[0]!).toBe(false)

    // Names come from the host's cloud project list; unknown ids show the short id.
    expect(projected.projects.map((project) => project.name)).toEqual(['Adea', 'project'])
    expect(
      projectChatConversations({
        scope: SCOPE,
        projects: [],
        sessions: [first],
      }).conversations
    ).toHaveLength(0)
  })

  test('projects the session task id for task-linked lead resolution', () => {
    const tasked = session({ taskId: '00000000-0000-4000-8000-0000000000f1' })
    const plain = session({ id: '00000000-0000-4000-8000-000000000011' })
    const projected = projectChatConversations({
      scope: SCOPE,
      projects: [
        { id: 'project-1', scope: SCOPE, repoIds: ['repo-1'], lifecycle: 'ready', version: 1 },
      ],
      sessions: [tasked, plain],
    })
    const byId = new Map(projected.conversations.map((item) => [item.runtimeSessionId, item]))
    expect(byId.get(tasked.id)?.taskId).toBe('00000000-0000-4000-8000-0000000000f1')
    expect('taskId' in (byId.get(plain.id) ?? {})).toBe(false)
  })

  test('attaches by walking legal session list pages without an id filter', async () => {
    const target = session({ id: '00000000-0000-4000-8000-000000000012' })
    const other = session({ id: '00000000-0000-4000-8000-000000000013' })
    const listBodies: Array<Record<string, unknown>> = []
    const service = fakeService(async (command) => {
      const hierarchy = hierarchyReply(command.operation)
      if (hierarchy) return hierarchy
      if (command.operation === 'dev.session.list') {
        listBodies.push(command.body)
        return command.body.cursor === 'page-2'
          ? ok(command.operation, { items: [target], observedAt: '2026-09-22T10:00:00Z' })
          : ok(command.operation, {
              items: [other],
              nextCursor: 'page-2',
              observedAt: '2026-09-22T10:00:00Z',
            })
      }
      throw new Error(`unexpected ${command.operation}`)
    })
    const model = createChatConversationModel(service, SCOPE)

    await expect(model.attach(target.id)).resolves.toMatchObject({
      runtimeSessionId: target.id,
    })
    expect(listBodies).toEqual([{ limit: 500 }, { cursor: 'page-2', limit: 500 }])
    expect(listBodies.every((body) => !('runtimeSessionId' in body))).toBe(true)
  })

  test('rejects a partial agent profile before creating a durable session', async () => {
    const calls: string[] = []
    const service = fakeService(async (command) => {
      const hierarchy = hierarchyReply(command.operation)
      if (hierarchy) return hierarchy
      calls.push(command.operation)
      throw new Error(`unexpected ${command.operation}`)
    })
    const model = createChatConversationModel(service, SCOPE)

    await expect(
      model.create({
        projectId: 'project-1',
        repoId: 'repo-1',
        worktreeId: 'worktree-1',
        agentProfileId: 'profile-1',
      })
    ).rejects.toMatchObject({ code: 'invalid_state' })
    expect(calls).toEqual([])
  })

  test('ignores events belonging to another runtime session', async () => {
    const current = session()
    const other = session({ id: '00000000-0000-4000-8000-000000000014' })
    const service = fakeService(async (command) => {
      const hierarchy = hierarchyReply(command.operation)
      if (hierarchy) return hierarchy
      if (command.operation === 'dev.session.list')
        return ok(command.operation, { items: [current], observedAt: '2026-09-22T10:00:00Z' })
      throw new Error(`unexpected ${command.operation}`)
    })
    const model = createChatConversationModel(service, SCOPE)
    await model.attach(current.id)

    model.remember(current, [event({ runtimeSessionId: other.id })])
    expect(model.project().conversations[0]?.events).toEqual([])
  })

  test('bounds remembered session events to canonical retention', async () => {
    const current = session()
    const service = fakeService(async (command) => {
      const hierarchy = hierarchyReply(command.operation)
      if (hierarchy) return hierarchy
      if (command.operation === 'dev.session.list')
        return ok(command.operation, { items: [current], observedAt: '2026-09-22T10:00:00Z' })
      throw new Error(`unexpected ${command.operation}`)
    })
    const model = createChatConversationModel(service, SCOPE)
    await model.attach(current.id)
    const retained = Array.from({ length: 1_001 }, (_, index) =>
      event({
        eventId: `event-${index}`,
        sourceEventId: `source-${index}`,
        seq: String(index),
      })
    )

    model.remember(current, retained)
    const conversation = model.project().conversations[0]!
    expect(conversation.events).toHaveLength(1_000)
    expect(conversation.events[0]?.seq).toBe('1')
    expect(conversation.events.at(-1)?.seq).toBe('1000')
  })

  test('retains the current generation when sequence numbers restart', async () => {
    const current = session({ generation: 2 })
    const service = fakeService(async (command) => {
      const hierarchy = hierarchyReply(command.operation)
      if (hierarchy) return hierarchy
      if (command.operation === 'dev.session.list')
        return ok(command.operation, { items: [current], observedAt: '2026-09-22T10:00:00Z' })
      throw new Error(`unexpected ${command.operation}`)
    })
    const model = createChatConversationModel(service, SCOPE)
    await model.attach(current.id)
    const retained = [
      ...Array.from({ length: 1_000 }, (_, index) =>
        event({
          eventId: `generation-1-${index}`,
          sourceEventId: `generation-1-${index}`,
          generation: 1,
          seq: String(index),
        })
      ),
      ...Array.from({ length: 100 }, (_, index) =>
        event({
          eventId: `generation-2-${index}`,
          sourceEventId: `generation-2-${index}`,
          generation: 2,
          seq: String(index),
        })
      ),
    ]

    model.remember(current, retained)
    const conversation = model.project().conversations[0]!
    expect(conversation.events).toHaveLength(1_000)
    expect(conversation.events.filter((item) => item.generation === 2)).toHaveLength(100)
    expect(conversation.events.find((item) => item.generation === 2)?.seq).toBe('0')
  })
})

describe('ChatConversationModel', () => {
  test('remember refuses a session without a canonical project record', () => {
    const model = createChatConversationModel(
      fakeService(async () => {
        throw new Error('unexpected transport')
      }),
      SCOPE
    )
    expect(() => model.remember(session())).toThrow(
      'The canonical project registry has not resolved this session.'
    )
    expect(model.project().conversations).toHaveLength(0)
  })

  test('list projects canonical sessions and hierarchy and drops removed sessions', async () => {
    let listedSessions: RuntimeSession[] = [session()]
    const service = fakeService(async (command) => {
      if (command.operation === 'dev.session.list')
        return ok(command.operation, { items: listedSessions, observedAt: '2026-09-22T10:00:00Z' })
      if (command.operation === 'dev.project.list')
        return ok(command.operation, {
          items: [
            {
              id: 'project-1',
              scope: SCOPE,
              repoIds: ['repo-1'],
              lifecycle: 'ready',
              version: 1,
            },
          ],
          observedAt: '2026-09-22T10:00:00Z',
        })
      throw new Error(`unexpected ${command.operation}`)
    })
    const model = createChatConversationModel(service, SCOPE, {
      projectNames: () => new Map([['project-1', 'Canonical project']]),
    })
    expect(await model.list()).toHaveLength(1)
    expect(model.project().projects[0]).toMatchObject({ name: 'Canonical project' })
    expect('groups' in model.project()).toBe(false)

    listedSessions = []
    expect(await model.list()).toHaveLength(0)
    expect(model.project().conversations).toHaveLength(0)
  })

  test('Dev↔Chat repeated switching preserves the canonical session, draft, sequence, and scrollback', async () => {
    const current = session({ displayName: 'Shared Dev session' })
    const scrollback = [
      event({
        runtimeSessionId: current.id,
        eventId: 'event-0',
        sourceEventId: 'source-0',
        seq: '0',
        kind: 'turn.user_input',
        payload: { text: 'Keep this draft while switching views' },
      }),
      event({
        runtimeSessionId: current.id,
        eventId: 'event-1',
        seq: '1',
        kind: 'turn.assistant_message',
        payload: { text: 'The same runtime session remains attached.' },
      }),
    ]
    const calls: string[] = []
    const service = fakeService(async (command) => {
      calls.push(command.operation)
      const hierarchy = hierarchyReply(command.operation)
      if (hierarchy) return hierarchy
      if (command.operation === 'dev.session.list')
        return ok(command.operation, { items: [current], observedAt: '2026-09-22T10:00:00Z' })
      throw new Error(`unexpected ${command.operation}`)
    })
    const model = createChatConversationModel(service, SCOPE)
    await model.list()
    model.remember(current, scrollback)
    const pasteBlock = {
      id: 'paste-1',
      seq: 1,
      lines: 2,
      content: 'first line\nsecond line',
    }
    model.setDraft(current.id, {
      text: 'unfinished [ Paste #1 · 2 lines ] composer draft',
      blocks: [pasteBlock],
    })
    expect(model.draftRevision(current.id)).toBe(1)
    expect(
      model.setDraftIfCurrent(current.id, current.generation, { text: 'late clear', blocks: [] }, 0)
    ).toBeUndefined()
    expect(
      model.setDraftIfCurrent(current.id, current.generation + 1, {
        text: 'late old generation',
        blocks: [],
      })
    ).toBeUndefined()
    expect(model.project().conversations[0]).toMatchObject({
      draft: 'unfinished [ Paste #1 · 2 lines ] composer draft',
      draftBlocks: [pasteBlock],
    })

    const snapshot = () => {
      const conversation = model.project().conversations[0]
      if (!conversation) throw new Error('conversation disappeared during switch proof')
      return {
        runtimeSessionId: conversation.runtimeSessionId,
        generation: conversation.generation,
        eventSequence: conversation.events.map((item) => item.seq),
        eventIds: conversation.events.map((item) => item.eventId),
        draft: conversation.draft,
        draftBlocks: conversation.draftBlocks,
      }
    }
    const expected = snapshot()

    for (let cycle = 0; cycle < 3; cycle += 1) {
      model.switchTo(current.id)
      expect(snapshot()).toEqual(expected)
      await model.attach(current.id)
      expect(snapshot()).toEqual(expected)
    }

    expect(calls.filter((operation) => operation.startsWith('dev.session.'))).toEqual([
      'dev.session.list',
      'dev.session.list',
      'dev.session.list',
      'dev.session.list',
    ])
    expect(calls.some((operation) => operation.includes('launch'))).toBe(false)
    expect(calls.some((operation) => operation === 'dev.session.create')).toBe(false)
  })

  test('a paste added to a draft kept from before a restart does not lose either paste', async () => {
    const current = session({ displayName: 'Kept draft' })
    const service = fakeService(async (command) => {
      const hierarchy = hierarchyReply(command.operation)
      if (hierarchy) return hierarchy
      return ok(command.operation, { items: [current], observedAt: '2026-09-22T10:00:00Z' })
    })
    const paste = (model: ReturnType<typeof createChatConversationModel>, seq: number) => ({
      id: model.createPasteBlockId(current.id, current.generation),
      seq,
      lines: 1,
      content: `pasted text ${seq}`,
    })
    const before = createChatConversationModel(service, SCOPE)
    await before.list()
    const kept = paste(before, 1)

    const after = createChatConversationModel(service, SCOPE)
    await after.list()
    after.setDraft(current.id, { text: formatToken(kept), blocks: [kept] })
    const added = paste(after, 2)
    expect(expandAll(`${formatToken(kept)} ${formatToken(added)}`, [kept, added])).toBe(
      'pasted text 1 pasted text 2'
    )
  })

  test('allocates unique paste IDs for the current generation and preserves blocks across resume', async () => {
    const current = session({ displayName: 'Atomic draft' })
    const service = fakeService(async (command) => {
      const hierarchy = hierarchyReply(command.operation)
      if (hierarchy) return hierarchy
      if (command.operation === 'dev.session.list')
        return ok(command.operation, { items: [current], observedAt: '2026-09-22T10:00:00Z' })
      throw new Error(`unexpected ${command.operation}`)
    })
    const model = createChatConversationModel(service, SCOPE)
    await model.list()

    const firstId = model.createPasteBlockId(current.id, current.generation)
    const secondId = model.createPasteBlockId(current.id, current.generation)
    expect(firstId).toMatch(/^paste-[a-z0-9]+$/)
    expect(secondId).not.toBe(firstId)
    expect(() => model.createPasteBlockId(current.id, current.generation + 1)).toThrow(
      'Paste block identity does not belong to the current session generation'
    )

    const block = { id: firstId, seq: 1, lines: 1, content: 'private pasted line' }
    model.setDraft(current.id, { text: '[ Paste #1 · 1 lines ]', blocks: [block] })
    const resumed = { ...current, generation: current.generation + 1, version: current.version + 1 }
    model.remember(resumed)
    expect(() => model.createPasteBlockId(current.id, current.generation)).toThrow(
      'Paste block identity does not belong to the current session generation'
    )
    expect(model.createPasteBlockId(current.id, resumed.generation)).not.toBe(firstId)
    expect(model.project().conversations[0]).toMatchObject({
      generation: resumed.generation,
      draft: '[ Paste #1 · 1 lines ]',
      draftBlocks: [block],
    })
    expect(
      model.setDraftIfCurrent(current.id, current.generation, { text: '', blocks: [] }, 1)
    ).toBeUndefined()
    expect(model.project().conversations[0]?.draftBlocks).toEqual([block])
  })

  describe('initial model for a new launched conversation', () => {
    const input = {
      projectId: 'project-1',
      repoId: 'repo-1',
      worktreeId: 'worktree-1',
      agentProfileId: 'profile-1',
      agentProfileVersion: 1,
      initialPrompt: 'Fix the login flow',
    }
    test('launches with the resolved default model id', async () => {
      const { calls, service } = launchService()
      const model = createChatConversationModel(service, SCOPE, {
        initialModel: async () => ({ kind: 'model', modelId: 'gpt-5' }),
      })
      await model.create({ ...input, idempotencyKey: 'k-1' })
      expect(
        calls.find((call) => call.operation === 'dev.session.launchDefault')?.body
      ).toMatchObject({ modelId: 'gpt-5' })
    })

    test('an explicit model id is never replaced and the hook is not consulted', async () => {
      const { calls, service } = launchService()
      let consulted = 0
      const model = createChatConversationModel(service, SCOPE, {
        initialModel: () => {
          consulted += 1
          return { kind: 'model', modelId: 'default-model' }
        },
      })
      await model.create({ ...input, modelId: 'chosen-model', idempotencyKey: 'k-2' })
      expect(consulted).toBe(0)
      expect(
        calls.find((call) => call.operation === 'dev.session.launchDefault')?.body
      ).toMatchObject({ modelId: 'chosen-model' })
    })

    test('a harness picked for its own default model never takes the workspace default', async () => {
      const { calls, service } = launchService()
      let consulted = 0
      const model = createChatConversationModel(service, SCOPE, {
        initialModel: () => {
          consulted += 1
          return { kind: 'model', modelId: 'opencode-go/kimi-k2.6' }
        },
      })
      await model.create({ ...input, harnessDefaultModel: true, idempotencyKey: 'k-own' })
      expect(consulted).toBe(0)
      const body = calls.find((call) => call.operation === 'dev.session.launchDefault')?.body
      expect(body).not.toHaveProperty('modelId')
      expect(body).not.toHaveProperty('harnessDefaultModel')
    })

    test('a blocked default stops the create before any session exists', async () => {
      const { calls, service } = launchService()
      const model = createChatConversationModel(service, SCOPE, {
        initialModel: () => ({ kind: 'blocked', message: 'Reconnect the provider.' }),
      })
      await expect(model.create({ ...input, idempotencyKey: 'k-3' })).rejects.toThrow(
        'Reconnect the provider.'
      )
      expect(calls.some((call) => call.operation.startsWith('dev.session.'))).toBe(false)
    })

    test('the harness default sends no model id', async () => {
      const { calls, service } = launchService()
      const model = createChatConversationModel(service, SCOPE, {
        initialModel: () => ({ kind: 'harness_default' }),
      })
      await model.create({ ...input, idempotencyKey: 'k-4' })
      expect(
        calls.find((call) => call.operation === 'dev.session.launchDefault')?.body
      ).not.toHaveProperty('modelId')
    })

    test('a retry after a lost launch replays the original stored-default model', async () => {
      const { calls, service } = launchService(['dev.session.launchDefault'])
      const answers = [
        { kind: 'model', modelId: 'model-a' },
        { kind: 'model', modelId: 'model-b' },
      ] as const
      let asked = 0
      const model = createChatConversationModel(service, SCOPE, {
        initialModel: () => answers[Math.min(asked++, answers.length - 1)]!,
      })
      const request = { ...input, idempotencyKey: 'k-6' }
      await expect(model.create(request)).rejects.toThrow('transport lost')
      // The stored default changed to B while the first attempt was in flight.
      await model.create(request)
      expect(asked).toBe(1)
      expect(launches(calls).map((call) => call.body.modelId)).toEqual(['model-a', 'model-a'])
      expect(
        calls
          .filter((call) => call.operation !== 'dev.session.get')
          .map((call) => call.idempotencyKey)
      ).toEqual(
        Array(calls.filter((call) => call.operation !== 'dev.session.get').length).fill('k-6')
      )
    })

    test('a retry after a lost create replays the original choice too', async () => {
      const { calls, service } = launchService(['dev.session.create'])
      let asked = 0
      const model = createChatConversationModel(service, SCOPE, {
        initialModel: () =>
          ++asked === 1
            ? { kind: 'model', modelId: 'model-a' }
            : { kind: 'model', modelId: 'model-b' },
      })
      const request = { ...input, idempotencyKey: 'k-7' }
      await expect(model.create(request)).rejects.toThrow('transport lost')
      await model.create(request)
      expect(asked).toBe(1)
      expect(launches(calls).map((call) => call.body.modelId)).toEqual(['model-a'])
    })

    test('"no model" is a remembered choice: a retry does not adopt a default set meanwhile', async () => {
      const { calls, service } = launchService(['dev.session.launchDefault'])
      let asked = 0
      const model = createChatConversationModel(service, SCOPE, {
        initialModel: () =>
          ++asked === 1
            ? { kind: 'harness_default' }
            : { kind: 'model', modelId: 'newly-stored-default' },
      })
      const request = { ...input, idempotencyKey: 'k-8' }
      await expect(model.create(request)).rejects.toThrow('transport lost')
      await model.create(request)
      expect(asked).toBe(1)
      for (const launch of launches(calls)) expect(launch.body).not.toHaveProperty('modelId')
    })

    test('an unconfigured hook also replays as no model', async () => {
      const { calls, service } = launchService(['dev.session.launchDefault'])
      const model = createChatConversationModel(service, SCOPE)
      const request = { ...input, idempotencyKey: 'k-9' }
      await expect(model.create(request)).rejects.toThrow('transport lost')
      await model.create(request)
      for (const launch of launches(calls)) expect(launch.body).not.toHaveProperty('modelId')
    })

    test('an explicit model survives a lost launch and the hook is never asked', async () => {
      const { calls, service } = launchService(['dev.session.launchDefault'])
      let asked = 0
      const model = createChatConversationModel(service, SCOPE, {
        initialModel: () => {
          asked += 1
          return { kind: 'model', modelId: 'default-model' }
        },
      })
      const request = { ...input, modelId: 'chosen-model', idempotencyKey: 'k-10' }
      await expect(model.create(request)).rejects.toThrow('transport lost')
      await model.create(request)
      expect(asked).toBe(0)
      expect(launches(calls).map((call) => call.body.modelId)).toEqual([
        'chosen-model',
        'chosen-model',
      ])
    })

    test('a blocked start is decided again on retry and creates nothing until it is ready', async () => {
      const { calls, service } = launchService()
      let ready = false
      let asked = 0
      const model = createChatConversationModel(service, SCOPE, {
        initialModel: () => {
          asked += 1
          return ready
            ? { kind: 'model', modelId: 'model-after-recovery' }
            : { kind: 'blocked', message: 'Reconnect the provider.' }
        },
      })
      const request = { ...input, idempotencyKey: 'k-11' }
      await expect(model.create(request)).rejects.toThrow('Reconnect the provider.')
      await expect(model.create(request)).rejects.toThrow('Reconnect the provider.')
      expect(calls.filter((call) => call.operation === 'dev.session.create')).toHaveLength(0)
      ready = true
      await model.create(request)
      expect(asked).toBe(3)
      expect(launches(calls).map((call) => call.body.modelId)).toEqual(['model-after-recovery'])
    })

    test('a different request under a new key decides afresh', async () => {
      const { calls, service } = launchService()
      let asked = 0
      const model = createChatConversationModel(service, SCOPE, {
        initialModel: () => ({ kind: 'model', modelId: asked++ === 0 ? 'model-a' : 'model-b' }),
      })
      await model.create({ ...input, idempotencyKey: 'k-12' })
      await model.create({ ...input, initialPrompt: 'Another task', idempotencyKey: 'k-13' })
      expect(launches(calls).map((call) => call.body.modelId)).toEqual(['model-a', 'model-b'])
    })

    test('an unlaunched session ignores the hook', async () => {
      const { calls, service } = launchService()
      let consulted = 0
      const model = createChatConversationModel(service, SCOPE, {
        initialModel: () => {
          consulted += 1
          return { kind: 'blocked', message: 'blocked' }
        },
      })
      await model.create({
        projectId: 'project-1',
        repoId: 'repo-1',
        worktreeId: 'worktree-1',
        idempotencyKey: 'k-5',
      })
      expect(consulted).toBe(0)
      expect(calls.map((call) => call.operation)).toEqual(['dev.session.create'])
    })
  })

  test('create is staged and idempotent, with one session, run, and prompt', async () => {
    const calls: Array<{
      operation: string
      idempotencyKey?: string
      body: Record<string, unknown>
    }> = []
    const created = session({ lifecycle: 'ready' })
    const run = {
      id: 'run-1',
      runtimeSessionId: created.id,
      generation: 1,
      state: 'starting',
    }
    const service = fakeService(async (command) => {
      const hierarchy = hierarchyReply(command.operation)
      if (hierarchy) return hierarchy
      calls.push({
        operation: command.operation,
        idempotencyKey: command.idempotencyKey,
        body: command.body,
      })
      if (command.operation === 'dev.session.create') return ok(command.operation, created)
      if (command.operation === 'dev.session.launchDefault') return ok(command.operation, run)
      if (command.operation === 'dev.session.get') return ok(command.operation, created)
      throw new Error(`unexpected ${command.operation}`)
    })
    const model = createChatConversationModel(service, SCOPE)
    beginInitialReply(SCOPE, 'chat-create-1')

    const first = await model.create({
      projectId: 'project-1',
      repoId: 'repo-1',
      worktreeId: 'worktree-1',
      agentProfileId: 'profile-1',
      agentProfileVersion: 1,
      initialPrompt: 'Fix the login flow',
      idempotencyKey: 'chat-create-1',
    })
    const retry = await model.create({
      projectId: 'project-1',
      repoId: 'repo-1',
      worktreeId: 'worktree-1',
      agentProfileId: 'profile-1',
      agentProfileVersion: 1,
      initialPrompt: 'Fix the login flow',
      idempotencyKey: 'chat-create-1',
    })

    expect(retry.runtimeSessionId).toBe(first.runtimeSessionId)
    const tracker = createRendererFirstReply(() => undefined)
    expect(tracker.adoptInitial(SCOPE, first.runtimeSessionId, first.generation)).toBe(true)
    expect(
      createRendererFirstReply(() => undefined).adoptInitial(
        SCOPE,
        retry.runtimeSessionId,
        retry.generation
      )
    ).toBe(false)
    tracker.dispose()
    expect(calls.map((call) => call.operation)).toEqual([
      'dev.session.create',
      'dev.session.launchDefault',
      'dev.session.get',
    ])
    expect(
      calls
        .filter((call) => call.operation !== 'dev.session.get')
        .every((call) => call.idempotencyKey === 'chat-create-1')
    ).toBe(true)
    expect(calls[1]?.body).toMatchObject({
      runtimeSessionId: created.id,
      initialPrompt: 'Fix the login flow',
    })
  })

  test('retries a rejected create with the same key after a transport loss', async () => {
    const created = session({ lifecycle: 'ready' })
    const calls: string[] = []
    const service = fakeService(async (command) => {
      const hierarchy = hierarchyReply(command.operation)
      if (hierarchy) return hierarchy
      calls.push(command.operation)
      if (command.operation === 'dev.session.create') {
        expect(command.idempotencyKey).toBe('retry-key')
        if (calls.filter((operation) => operation === 'dev.session.create').length === 1)
          throw new Error('transport lost after host committed the session')
        return ok(command.operation, created)
      }
      if (command.operation === 'dev.session.launchDefault')
        return ok(command.operation, {
          id: 'run-1',
          runtimeSessionId: created.id,
          state: 'starting',
        })
      if (command.operation === 'dev.session.get') return ok(command.operation, created)
      throw new Error(`unexpected ${command.operation}`)
    })
    const model = createChatConversationModel(service, SCOPE)
    const input = {
      projectId: 'project-1',
      repoId: 'repo-1',
      worktreeId: 'worktree-1',
      agentProfileId: 'profile-1',
      agentProfileVersion: 1,
      initialPrompt: 'Start here',
      idempotencyKey: 'retry-key',
    }

    await expect(model.create(input)).rejects.toThrow('transport lost')
    await expect(model.create({ ...input, initialPrompt: 'Different prompt' })).rejects.toThrow(
      'idempotency key'
    )
    expect((await model.create(input)).runtimeSessionId).toBe(created.id)
    expect(calls).toEqual([
      'dev.session.create',
      'dev.session.create',
      'dev.session.launchDefault',
      'dev.session.get',
    ])
  })

  test('expires create fingerprints after the seven-day replay window', async () => {
    const created = session({ lifecycle: 'ready' })
    let currentTime = Date.parse('2026-09-22T10:00:00.000Z')
    let createCalls = 0
    const service = fakeService(async (command) => {
      const hierarchy = hierarchyReply(command.operation)
      if (hierarchy) return hierarchy
      if (command.operation === 'dev.session.create') {
        createCalls += 1
        return ok(command.operation, created)
      }
      if (command.operation === 'dev.session.launchDefault')
        return ok(command.operation, {
          id: `run-${createCalls}`,
          runtimeSessionId: created.id,
          state: 'starting',
        })
      if (command.operation === 'dev.session.get') return ok(command.operation, created)
      throw new Error(`unexpected ${command.operation}`)
    })
    const model = createChatConversationModel(service, SCOPE, {
      now: () => new Date(currentTime),
    })
    const input = {
      projectId: 'project-1',
      repoId: 'repo-1',
      worktreeId: 'worktree-1',
      agentProfileId: 'profile-1',
      agentProfileVersion: 1,
      initialPrompt: 'First prompt',
      idempotencyKey: 'expiring-key',
    }

    await model.create(input)
    currentTime += 7 * 24 * 60 * 60 * 1_000 + 1
    await expect(model.create({ ...input, initialPrompt: 'Second prompt' })).resolves.toBeDefined()
    expect(createCalls).toBe(2)
  })

  test('expires an indefinitely pending create before retrying the host key', async () => {
    const created = session({ lifecycle: 'ready' })
    let currentTime = Date.parse('2026-09-22T10:00:00.000Z')
    let createCalls = 0
    let launchCalls = 0
    let resolveFirstCreate: ((reply: DevReply) => void) | undefined
    const service = fakeService(async (command) => {
      const hierarchy = hierarchyReply(command.operation)
      if (hierarchy) return hierarchy
      if (command.operation === 'dev.session.create') {
        createCalls += 1
        if (createCalls === 1)
          return await new Promise<DevReply>((resolve) => {
            resolveFirstCreate = resolve
          })
        return ok(command.operation, created)
      }
      if (command.operation === 'dev.session.launchDefault') {
        launchCalls += 1
        return ok(command.operation, {
          id: 'run-1',
          runtimeSessionId: created.id,
          state: 'starting',
        })
      }
      if (command.operation === 'dev.session.get') return ok(command.operation, created)
      throw new Error(`unexpected ${command.operation}`)
    })
    const model = createChatConversationModel(service, SCOPE, {
      now: () => new Date(currentTime),
    })
    const input = {
      projectId: 'project-1',
      repoId: 'repo-1',
      worktreeId: 'worktree-1',
      agentProfileId: 'profile-1',
      agentProfileVersion: 1,
      initialPrompt: 'Retain this only through the retry window',
      idempotencyKey: 'pending-expiring-key',
    }

    const first = model.create(input)
    await Promise.resolve()
    currentTime += 8 * 24 * 60 * 60 * 1_000
    await expect(model.create(input)).resolves.toMatchObject({ runtimeSessionId: created.id })
    expect(createCalls).toBe(2)
    expect(launchCalls).toBe(1)

    resolveFirstCreate!(ok('dev.session.create', created))
    await expect(first).resolves.toMatchObject({ runtimeSessionId: created.id })
    // The expired request may finish after its safe host retry, but it must
    // not launch the same session a second time.
    expect(launchCalls).toBe(1)
  })

  test('does not let a late expired create overwrite a newer canonical projection', async () => {
    const stale = session({ lifecycle: 'preparing', version: 1 })
    const retried = session({ lifecycle: 'ready', version: 2, activeHarnessRunId: 'run-2' })
    let currentTime = Date.parse('2026-09-22T10:00:00.000Z')
    let createCalls = 0
    let launchCalls = 0
    let resolveFirstCreate: ((reply: DevReply) => void) | undefined
    const service = fakeService(async (command) => {
      const hierarchy = hierarchyReply(command.operation)
      if (hierarchy) return hierarchy
      if (command.operation === 'dev.session.create') {
        createCalls += 1
        if (createCalls === 1)
          return await new Promise<DevReply>((resolve) => {
            resolveFirstCreate = resolve
          })
        return ok(command.operation, retried)
      }
      if (command.operation === 'dev.session.launchDefault') {
        launchCalls += 1
        return ok(command.operation, {
          id: 'run-2',
          runtimeSessionId: retried.id,
          state: 'starting',
        })
      }
      if (command.operation === 'dev.session.get') return ok(command.operation, retried)
      throw new Error(`unexpected ${command.operation}`)
    })
    const model = createChatConversationModel(service, SCOPE, {
      now: () => new Date(currentTime),
    })
    const input = {
      projectId: 'project-1',
      repoId: 'repo-1',
      worktreeId: 'worktree-1',
      agentProfileId: 'profile-1',
      agentProfileVersion: 1,
      initialPrompt: 'Do not regress the newer session state',
      idempotencyKey: 'late-projection-key',
    }

    const first = model.create(input)
    await Promise.resolve()
    currentTime += 8 * 24 * 60 * 60 * 1_000
    await expect(model.create(input)).resolves.toMatchObject({
      runtimeSessionId: retried.id,
      version: 2,
      activeHarnessRunId: 'run-2',
    })
    expect(launchCalls).toBe(1)

    resolveFirstCreate!(ok('dev.session.create', stale))
    await expect(first).resolves.toMatchObject({ runtimeSessionId: stale.id })
    expect(model.project().conversations[0]).toMatchObject({
      runtimeSessionId: retried.id,
      status: 'ready',
      version: 2,
      activeHarnessRunId: 'run-2',
    })
    expect(launchCalls).toBe(1)
  })

  test('resume, cancel, archive, and explicit input preserve the canonical session', async () => {
    const current = session({ activeHarnessRunId: 'run-1' })
    const calls: string[] = []
    const inputs: ChatUserInput[] = []
    const service = fakeService(async (command) => {
      const hierarchy = hierarchyReply(command.operation)
      if (hierarchy) return hierarchy
      calls.push(command.operation)
      if (command.operation === 'dev.session.resumeHarness')
        return ok(command.operation, {
          id: 'run-2',
          runtimeSessionId: current.id,
          generation: 2,
          state: 'starting',
        })
      if (command.operation === 'dev.session.cancelHarness')
        return ok(command.operation, {
          id: 'run-2',
          runtimeSessionId: current.id,
          generation: 2,
          state: 'cancelled',
        })
      if (command.operation === 'dev.session.archive')
        return ok(command.operation, {
          id: 'archive-1',
          scope: SCOPE,
          runtimeSessionId: current.id,
          worktreeId: current.worktreeId,
          state: 'archived',
          archivedAt: '2026-09-22T10:00:00.000Z',
          archivedBy: 'owner',
          generation: 2,
        })
      if (command.operation === 'dev.session.list')
        return ok(command.operation, {
          items: [current],
          observedAt: '2026-09-22T10:00:00Z',
        })
      if (command.operation === 'dev.session.get')
        return ok(command.operation, {
          ...current,
          generation: 2,
          archived: command.body.runtimeSessionId === current.id,
        })
      throw new Error(`unexpected ${command.operation}`)
    })
    const model = createChatConversationModel(service, SCOPE, {
      sendInput: async (input) => inputs.push(input),
    })
    await model.attach(current.id)
    calls.length = 0

    const resumed = await model.resume(current.id, 'run-1')
    expect(resumed.generation).toBe(2)
    await model.cancel(current.id, 'run-2')
    await model.archive(current.id, 'archive me')
    await expect(model.send(current.id, 'hello')).rejects.toMatchObject({ code: 'invalid_state' })
    expect(calls).toEqual([
      'dev.session.resumeHarness',
      'dev.session.get',
      'dev.session.cancelHarness',
      'dev.session.get',
      'dev.session.archive',
      'dev.session.get',
    ])
    expect(inputs).toEqual([])

    const live = session({
      archived: false,
      generation: 2,
      lifecycle: 'active',
      activeHarnessRunId: 'run-2',
    })
    model.remember(live)
    await model.send(live.id, 'hello')
    expect(inputs[0]).toMatchObject({
      runtimeSessionId: live.id,
      generation: 2,
      source: 'chat_user',
      text: 'hello',
    })
    // The dedicated input transport is text only: files are refused, never silently dropped.
    await expect(
      model.send(live.id, 'with a file', {
        attachmentIds: ['00000000-0000-4000-8000-0000000000aa'],
      })
    ).rejects.toMatchObject({ code: 'capability_unavailable' })
    expect(inputs).toHaveLength(1)
  })

  test('with no input transport a message joins the follow-up queue and is delivered when the harness is ready', async () => {
    const live = session({ archived: false, generation: 2, lifecycle: 'active' })
    const operations: string[] = []
    const bodies: Record<string, unknown>[] = []
    let delivery: 'ready' | 'busy' = 'ready'
    const snapshot = (version: number, items: unknown[] = []) => ({
      schemaVersion: 1,
      runtimeSessionId: live.id,
      generation: 2,
      version,
      delivery,
      items,
    })
    const service = fakeService(async (command) => {
      const hierarchy = hierarchyReply(command.operation)
      if (hierarchy) return hierarchy
      operations.push(command.operation)
      if (command.operation === 'dev.session.list')
        return ok(command.operation, { items: [live], observedAt: '2026-09-22T10:00:00Z' })
      if (command.operation === 'dev.session.followUps') {
        bodies.push(command.body)
        const action = command.body.action
        if (action === 'read') return ok(command.operation, snapshot(3))
        if (action === 'enqueue')
          return ok(
            command.operation,
            snapshot(4, [
              { id: command.body.messageId, text: command.body.text, bytes: 5, state: 'queued' },
            ])
          )
        return ok(command.operation, snapshot(5))
      }
      throw new Error(`unexpected ${command.operation}`)
    })
    const model = createChatConversationModel(service, SCOPE)
    await model.attach(live.id)
    await model.send(live.id, '  hello  ')
    expect(bodies.map((body) => body.action)).toEqual(['read', 'enqueue', 'deliver'])
    expect(bodies[1]).toMatchObject({ expectedVersion: 3, text: 'hello' })
    expect(bodies[2]).toMatchObject({ expectedVersion: 4 })
    // While the harness is busy the message waits in the queue.
    delivery = 'busy'
    bodies.length = 0
    await model.send(live.id, 'later')
    expect(bodies.map((body) => body.action)).toEqual(['read', 'enqueue'])
    // Stored attachments ride on the queued message (#1392); the host opens them at delivery.
    bodies.length = 0
    const attachmentIds = ['00000000-0000-4000-8000-0000000000aa']
    await model.send(live.id, 'files', { attachmentIds })
    expect(bodies[1]).toMatchObject({ action: 'enqueue', text: 'files', attachmentIds })
  })

  test("reads the state of the session's active run from the host", async () => {
    const live = session({
      archived: false,
      generation: 2,
      lifecycle: 'active',
      activeHarnessRunId: 'run-9',
    })
    const service = fakeService(async (command) => {
      const hierarchy = hierarchyReply(command.operation)
      if (hierarchy) return hierarchy
      if (command.operation === 'dev.session.list')
        return ok(command.operation, { items: [live], observedAt: '2026-09-22T10:00:00Z' })
      if (command.operation === 'dev.harness.runs')
        return ok(command.operation, {
          items: [
            { id: 'run-1', state: 'completed' },
            { id: 'run-9', state: 'awaiting_input' },
          ],
        })
      throw new Error(`unexpected ${command.operation}`)
    })
    const model = createChatConversationModel(service, SCOPE)
    await model.attach(live.id)
    expect(await model.runState(live.id)).toBe('awaiting_input')
    model.remember({ ...live, activeHarnessRunId: undefined })
    expect(await model.runState(live.id)).toBeUndefined()
  })

  test('runtime event stream returns credit even when replay arrives during attach', async () => {
    const current = session()
    const firstEvent = event({ seq: '0' })
    const bytes = encodeCbor(firstEvent)
    const sent: Array<{ type: string; throughSequence?: string; availableCreditBytes?: number }> =
      []
    const service: DevRuntimeService = {
      ...fakeService(async (command) => {
        const hierarchy = hierarchyReply(command.operation)
        if (hierarchy) return hierarchy
        if (command.operation === 'dev.session.list')
          return ok(command.operation, {
            items: [current],
            observedAt: '2026-09-22T10:00:00Z',
          })
        if (command.operation === 'dev.session.events')
          return ok(command.operation, {
            schemaVersion: 1,
            grantId: 'grant-1',
            protocol: 'runtime-events-v1',
            channelId: 'channel-1',
            scope: SCOPE,
            resource: { kind: 'runtime_session', id: current.id, generation: 1 },
            direction: 'read',
            fromSequence: '0',
            expiresAt: '2026-09-22T10:01:00Z',
            maxFrameBytes: 1_024,
          })
        throw new Error(`unexpected ${command.operation}`)
      }),
      streams: () => ({
        connect: (_grant, handlers) => {
          handlers.onFrame({
            type: 'opened',
            protocol: 'runtime-events-v1',
            generation: 1,
            nextSequence: '0',
          })
          handlers.onFrame({ type: 'data', sequence: '0', bytes })
          return {
            open: true,
            send: (frame) => sent.push(frame),
            close: () => undefined,
          }
        },
      }),
    }
    const model = createChatConversationModel(service, SCOPE)
    await model.attach(current.id)
    const transcript = await model.openTranscript(current.id)
    expect(transcript.state().events).toHaveLength(1)
    await untilSent(sent, 1)
    expect(sent).toEqual([
      { type: 'ack', throughSequence: '0', availableCreditBytes: bytes.byteLength },
    ])
  })

  test('does not acknowledge data for another session or generation', async () => {
    const current = session()
    const bytes = [
      encodeCbor(event({ seq: '0' })),
      encodeCbor(event({ seq: '1', runtimeSessionId: '00000000-0000-4000-8000-000000000015' })),
      encodeCbor(event({ seq: '2', generation: 2 })),
    ]
    const sent: Array<{ type: string; throughSequence?: string }> = []
    const service: DevRuntimeService = {
      ...fakeService(async (command) => {
        const hierarchy = hierarchyReply(command.operation)
        if (hierarchy) return hierarchy
        if (command.operation === 'dev.session.list')
          return ok(command.operation, { items: [current], observedAt: '2026-09-22T10:00:00Z' })
        if (command.operation === 'dev.session.events')
          return ok(command.operation, {
            schemaVersion: 1,
            grantId: 'grant-1',
            protocol: 'runtime-events-v1',
            channelId: 'channel-1',
            scope: SCOPE,
            resource: { kind: 'runtime_session', id: current.id, generation: 1 },
            direction: 'read',
            fromSequence: '0',
            expiresAt: '2026-09-22T10:01:00Z',
            maxFrameBytes: 1_024,
          })
        throw new Error(`unexpected ${command.operation}`)
      }),
      streams: () => ({
        connect: (_grant, handlers) => {
          handlers.onFrame({
            type: 'opened',
            protocol: 'runtime-events-v1',
            generation: 1,
            nextSequence: '0',
          })
          handlers.onFrame({ type: 'data', sequence: '0', bytes: bytes[0]! })
          handlers.onFrame({ type: 'data', sequence: '1', bytes: bytes[1]! })
          handlers.onFrame({ type: 'data', sequence: '2', bytes: bytes[2]! })
          return {
            open: true,
            send: (frame) => {
              if (frame.type === 'ack') sent.push(frame)
            },
            close: () => undefined,
          }
        },
      }),
    }
    const model = createChatConversationModel(service, SCOPE)
    await model.attach(current.id)
    await model.openTranscript(current.id)

    await untilSent(sent, 1)
    // A short grace after the owed ack, so a second (wrong) ack would have time to show.
    await Bun.sleep(30)
    expect(sent).toEqual([
      { type: 'ack', throughSequence: '0', availableCreditBytes: bytes[0]!.byteLength },
    ])
  })

  // The transcript surface re-renders from a subscription, not a timer. A
  // poller would wake the UI thread for the whole time the surface was open,
  // including while nothing streamed, and would still render up to a tick
  // stale; a subscriber is told when a frame is accepted and stops when the
  // handle closes.
  test('subscribers are notified per accepted frame and released on close', async () => {
    const current = session()
    let handlers:
      | {
          onFrame: (frame: { type: string; sequence?: string; bytes?: Uint8Array }) => void
          onClose: (code: string, reason: string) => void
        }
      | undefined
    let closed = false
    const service: DevRuntimeService = {
      ...fakeService(async (command) => {
        const hierarchy = hierarchyReply(command.operation)
        if (hierarchy) return hierarchy
        if (command.operation === 'dev.session.list')
          return ok(command.operation, { items: [current], observedAt: '2026-09-22T10:00:00Z' })
        if (command.operation === 'dev.session.events')
          return ok(command.operation, {
            schemaVersion: 1,
            grantId: 'grant-1',
            protocol: 'runtime-events-v1',
            channelId: 'channel-1',
            scope: SCOPE,
            resource: { kind: 'runtime_session', id: current.id, generation: 1 },
            direction: 'read',
            fromSequence: '0',
            expiresAt: '2026-09-22T10:01:00Z',
            maxFrameBytes: 1_024,
          })
        throw new Error(`unexpected ${command.operation}`)
      }),
      streams: () => ({
        connect: (_grant, next) => {
          handlers = next as never
          next.onFrame({
            type: 'opened',
            protocol: 'runtime-events-v1',
            generation: 1,
            nextSequence: '0',
          })
          return {
            open: true,
            send: () => undefined,
            close: () => {
              closed = true
            },
          }
        },
      }),
    }
    const model = createChatConversationModel(service, SCOPE)
    await model.attach(current.id)
    const transcript = await model.openTranscript(current.id)
    const seen: number[] = []
    const unsubscribe = transcript.subscribe((state) => seen.push(state.events.length))

    handlers!.onFrame({
      type: 'data',
      sequence: '0',
      bytes: encodeCbor(event({ seq: '0', eventId: 'event-0', sourceEventId: 'source-0' })),
    })
    handlers!.onFrame({
      type: 'data',
      sequence: '1',
      bytes: encodeCbor(event({ seq: '1', eventId: 'event-1', sourceEventId: 'source-1' })),
    })
    expect(seen).toEqual([1, 2])

    // Unsubscribing stops delivery; closing the handle releases the rest and
    // tells the socket to close exactly once.
    unsubscribe()
    handlers!.onFrame({
      type: 'data',
      sequence: '2',
      bytes: encodeCbor(event({ seq: '2', eventId: 'event-2', sourceEventId: 'source-2' })),
    })
    expect(seen).toEqual([1, 2])
    expect(transcript.state().events).toHaveLength(3)

    transcript.close()
    expect(closed).toBe(true)
  })

  // Each conversation holds up to 1,000 events with their tool output. A day of moving between
  // sessions kept every one of them until the app was restarted.
  test('keeps the events of open and recently closed conversations only', async () => {
    const sessions = Array.from({ length: CHAT_CLOSED_TRANSCRIPTS_KEPT + 12 }, (_, index) =>
      session({ id: `00000000-0000-4000-8000-0000000001${String(index).padStart(2, '0')}` })
    )
    const service: DevRuntimeService = {
      ...fakeService(async (command) => {
        const hierarchy = hierarchyReply(command.operation)
        if (hierarchy) return hierarchy
        if (command.operation === 'dev.session.list')
          return ok(command.operation, { items: sessions, observedAt: '2026-09-22T10:00:00Z' })
        if (command.operation === 'dev.session.events')
          return ok(command.operation, {
            schemaVersion: 1,
            grantId: 'grant-1',
            protocol: 'runtime-events-v1',
            channelId: 'channel-1',
            scope: SCOPE,
            resource: {
              kind: 'runtime_session',
              id: (command.body as { runtimeSessionId: string }).runtimeSessionId,
              generation: 1,
            },
            direction: 'read',
            fromSequence: '0',
            expiresAt: '2026-09-22T10:01:00Z',
            maxFrameBytes: 1_024,
          })
        throw new Error(`unexpected ${command.operation}`)
      }),
      streams: () => ({
        connect: (grant, handlers) => {
          const runtimeSessionId = (grant as { resource: { id: string } }).resource.id
          handlers.onFrame({
            type: 'opened',
            protocol: 'runtime-events-v1',
            generation: 1,
            nextSequence: '0',
          })
          handlers.onFrame({
            type: 'data',
            sequence: '0',
            bytes: encodeCbor(event({ seq: '0', runtimeSessionId })),
          })
          return { open: true, send: () => undefined, close: () => undefined }
        },
      }),
    }
    const model = createChatConversationModel(service, SCOPE)
    const held = () =>
      model
        .project()
        .conversations.filter((item) => item.events.length > 0)
        .map((item) => item.runtimeSessionId)
    const ids = sessions.map((item) => item.id)
    // The first conversation stays on screen in another pane throughout.
    await model.attach(ids[0]!)
    const pinned = await model.openTranscript(ids[0]!)
    let shown: Awaited<ReturnType<typeof model.openTranscript>> | undefined
    for (const id of ids.slice(1)) {
      // As the view does: the next conversation is read, then the one shown closes.
      await model.attach(id)
      shown?.close()
      shown = await model.openTranscript(id)
    }
    expect(held()).toEqual([ids[0]!, ...ids.slice(-CHAT_CLOSED_TRANSCRIPTS_KEPT)])

    // Going back to the oldest one kept finds its events, although closing the shown one comes first.
    const back = ids.at(-CHAT_CLOSED_TRANSCRIPTS_KEPT)!
    expect((await model.attach(back)).events).toHaveLength(1)
    shown?.close()
    expect(model.switchTo(back).events).toHaveLength(1)

    pinned.close()
    expect(held()).toHaveLength(CHAT_CLOSED_TRANSCRIPTS_KEPT)
    // A dropped conversation is read again from the host.
    const reopened = await model.openTranscript(ids[1]!)
    expect(reopened.state().events).toHaveLength(1)
  })
})

describe('runtime-events-v1 transcript projection', () => {
  test('bounded history notice describes the visible window without inventing checkpoint recovery', () => {
    const retention = {
      maxEvents: 1_000,
      oldestSequence: '20',
      newestSequence: '30',
      complete: false,
      reason: 'retention' as const,
    }
    expect(
      transcriptHistoryNotice(retention, {
        status: 'bounded',
        reason: 'retention',
        oldestSequence: '20',
      })
    ).toBe('Showing the latest events only.')
    expect(
      transcriptHistoryNotice(
        { ...retention, reason: 'checkpoint_required' },
        { status: 'bounded', reason: 'checkpoint_required', oldestSequence: '20' }
      )
    ).toBe('Showing the latest events only.')
    expect(
      transcriptHistoryNotice(retention, {
        status: 'resync_required',
        reason: 'sequence_gap',
        expectedSequence: '21',
        receivedSequence: '23',
      })
    ).toBeUndefined()
    expect(
      transcriptHistoryNotice(
        {
          maxEvents: 1_000,
          oldestSequence: '20',
          newestSequence: '30',
          complete: true,
        },
        { status: 'available' }
      )
    ).toBeUndefined()
  })

  test('a log numbered from 1 that opens at 1 when asked for 0 starts complete, with no gap', () => {
    let state = createTranscriptAccumulator({
      runtimeSessionId: session().id,
      generation: 1,
      fromSequence: '0',
    })
    state = acceptRuntimeStreamFrame(
      state,
      { type: 'opened', protocol: 'runtime-events-v1', generation: 1, nextSequence: '1' },
      'host'
    )
    expect(state.retention.complete).toBe(true)
    expect(state.availability).toEqual({ status: 'available' })
    state = acceptRuntimeStreamFrame(
      state,
      { type: 'data', sequence: '1', bytes: encodeCbor(event({ seq: '1' })) },
      'host'
    )
    expect(state.availability).toEqual({ status: 'available' })
    expect(state.events.map((item) => item.seq)).toEqual(['1'])
  })

  test('a host stream carries events the host relays from an ACP harness or a followed log', () => {
    const acp = encodeCbor({ ...event({ seq: '1' }), source: 'acp' })
    let state = createTranscriptAccumulator({
      runtimeSessionId: session().id,
      generation: 1,
      fromSequence: '0',
    })
    state = acceptRuntimeStreamFrame(
      state,
      { type: 'opened', protocol: 'runtime-events-v1', generation: 1, nextSequence: '1' },
      'host'
    )
    state = acceptRuntimeStreamFrame(state, { type: 'data', sequence: '1', bytes: acp }, 'host')
    expect(state.availability).toEqual({ status: 'available' })
    expect(state.events.map((item) => item.source)).toEqual(['acp'])
    // Chat UI over a live TUI: the host reads the harness's own session log and records its
    // turns as `native`. They are the transcript, not a gap.
    const native = encodeCbor({
      ...event({ seq: '2' }),
      source: 'native',
      sourceEventId: 'native-2',
    })
    state = acceptRuntimeStreamFrame(state, { type: 'data', sequence: '2', bytes: native }, 'host')
    expect(state.availability).toEqual({ status: 'available' })
    expect(state.events.map((item) => item.source)).toEqual(['acp', 'native'])
    // Any other source still has to match the stream's own.
    const other = encodeCbor({
      ...event({ seq: '3' }),
      source: 'terminal_fallback',
      confidence: 'bounded_projection',
      sourceEventId: 'fallback-3',
    })
    state = acceptRuntimeStreamFrame(state, { type: 'data', sequence: '3', bytes: other }, 'host')
    expect(state.availability).toMatchObject({ status: 'resync_required' })
  })

  test('requires an explicit checkpoint before accepting a bounded replay floor', () => {
    let state = createTranscriptAccumulator({
      runtimeSessionId: session().id,
      generation: 1,
      fromSequence: '0',
    })
    state = acceptRuntimeStreamFrame(
      state,
      { type: 'opened', protocol: 'runtime-events-v1', generation: 1, nextSequence: '0' },
      'host'
    )
    state = acceptRuntimeStreamFrame(
      state,
      { type: 'data', sequence: '502', bytes: encodeCbor(event({ seq: '502' })) },
      'host'
    )
    expect(state.availability).toMatchObject({ status: 'resync_required', reason: 'sequence_gap' })

    state = createTranscriptAccumulator({
      runtimeSessionId: session().id,
      generation: 1,
      fromSequence: '500',
    })
    state = acceptRuntimeStreamFrame(
      state,
      { type: 'opened', protocol: 'runtime-events-v1', generation: 1, nextSequence: '500' },
      'host'
    )
    state = acceptRuntimeStreamFrame(
      state,
      { type: 'resync', reason: 'checkpoint_required', checkpointSequence: '502' },
      'host'
    )
    state = acceptRuntimeStreamFrame(
      state,
      {
        type: 'data',
        sequence: '502',
        bytes: encodeCbor(event({ seq: '502', sourceEventId: 'source-502' })),
      },
      'host'
    )
    expect(state.availability).toMatchObject({ status: 'bounded', reason: 'checkpoint_required' })
    expect(state.expectedSequence).toBe('503')

    state = acceptRuntimeStreamFrame(
      state,
      {
        type: 'data',
        sequence: '504',
        bytes: encodeCbor(event({ seq: '504', sourceEventId: 'source-504' })),
      },
      'host'
    )
    expect(state.availability).toMatchObject({ status: 'resync_required', reason: 'sequence_gap' })
  })

  test('starts a bounded window at the requested sequence', () => {
    const events = Array.from({ length: 1_000 }, (_, index) =>
      event({
        eventId: `event-${index}`,
        sourceEventId: `source-${index}`,
        seq: String(index),
      })
    )
    const state = transcriptWindow(events, {
      runtimeSessionId: session().id,
      generation: 1,
      fromSequence: '500',
      limit: 500,
    })

    expect(state.events).toHaveLength(500)
    expect(state.events[0]?.seq).toBe('500')
    expect(state.events.at(-1)?.seq).toBe('999')
    expect(state.availability).toMatchObject({ status: 'available' })
  })

  test('dedupes canonical duplicate delivery and reports a sequence gap', () => {
    let state = createTranscriptAccumulator({ runtimeSessionId: session().id, generation: 1 })
    state = acceptRuntimeEvent(state, event())
    state = acceptRuntimeEvent(state, event())
    expect(state.events).toHaveLength(1)
    state = acceptRuntimeEvent(
      state,
      event({ seq: '3', eventId: 'event-3', sourceEventId: 'source-3' })
    )
    expect(state.availability).toMatchObject({ status: 'resync_required', reason: 'sequence_gap' })
    expect(state.events).toHaveLength(1)
  })

  test('decodes CBOR frames, keeps stale generation explicit, and surfaces retention bounds', () => {
    let state: TranscriptAccumulator = createTranscriptAccumulator({
      runtimeSessionId: session().id,
      generation: 1,
      fromSequence: '0',
    })
    state = acceptRuntimeStreamFrame(
      state,
      { type: 'opened', protocol: 'runtime-events-v1', generation: 1, nextSequence: '5' },
      'host'
    )
    state = acceptRuntimeStreamFrame(
      state,
      { type: 'data', sequence: '5', bytes: encodeCbor(event({ seq: '5' })) },
      'host'
    )
    expect(state.availability).toMatchObject({
      status: 'bounded',
      reason: 'retention',
      oldestSequence: '5',
    })
    state = acceptRuntimeStreamFrame(
      state,
      { type: 'close', code: 'stale_generation', reason: 'resumed' },
      'host'
    )
    expect(state.availability).toMatchObject({ status: 'stale_generation' })
  })
})

describe('session-run cancellation preserves drafts', () => {
  test('cancel targets the register-bound run and keeps the live draft', async () => {
    const seen: string[] = []
    let stored = session({ activeHarnessRunId: 'run-1' })
    const service = fakeService(async (command) => {
      const hierarchy = hierarchyReply(command.operation)
      if (hierarchy) return hierarchy
      if (command.operation === 'dev.session.list')
        return ok(command.operation, { items: [stored], observedAt: '2026-09-22T10:00:00Z' })
      if (command.operation === 'dev.session.cancelHarness') {
        seen.push((command.body as { harnessRunId: string }).harnessRunId)
        return ok(command.operation, {
          id: 'run-1',
          scope: SCOPE,
          runtimeSessionId: stored.id,
          installationId: 'inst-1',
          agentProfile: {
            id: 'profile-1',
            version: 1,
            displayName: 'profile-1',
            capabilityPolicyVersion: 1,
          },
          state: 'cancelled',
          generation: stored.generation,
          version: 2,
        })
      }
      if (command.operation === 'dev.session.get') return ok(command.operation, stored)
      throw new Error(`unexpected ${command.operation}`)
    })
    const model = createChatConversationModel(service, SCOPE)
    const attached = await model.attach(stored.id)
    model.setDraft(attached.runtimeSessionId, 'do not lose this')
    const revisionBefore = model.draftRevision(attached.runtimeSessionId)

    // Cancelling stops the SESSION run only: the lead turn is untouched,
    // and the draft survives with its revision.
    const afterCancel = await model.cancel(attached.runtimeSessionId)
    expect(seen).toEqual(['run-1'])
    expect(afterCancel.draft).toBe('do not lose this')
    expect(model.draftRevision(attached.runtimeSessionId)).toBe(revisionBefore)
  })
})

/** Credit is owed per frame and sent on the next animation frame (a timer here): wait for `count`. */
async function untilSent(sent: readonly unknown[], count: number): Promise<void> {
  const deadline = Date.now() + 1_000
  while (sent.length < count && Date.now() < deadline) await Bun.sleep(1)
}

function fakeService(execute: DevRuntimeService['execute']): DevRuntimeService {
  return {
    state: () => ({ status: 'ready' }),
    capabilitySnapshot: async () => ({
      scope: SCOPE,
      granted: [],
      unavailable: [],
      channelGeneration: 1,
      observedAt: '',
    }),
    execute,
  }
}

void (null as unknown as DevStreamTransportSocket)

// The title and status derivations are exported and previously had no direct
// test at all. Both were rewritten from a full sort to a linear scan, so this
// pins the cases a naive rewrite gets wrong: an earlier event that carries no
// prompt text must not shadow the first event that does, and status must come
// from the current generation only.
describe('conversation derivations from canonical events', () => {
  const subject = {
    displayName: 'Aurora',
    generation: 2,
    id: '00000000-0000-4000-8000-0000000000aa',
    lifecycle: 'idle',
  } as unknown as RuntimeSession

  function derived(overrides: Partial<RuntimeEvent>): RuntimeEvent {
    return event({
      eventId: 'e',
      runtimeSessionId: subject.id,
      sourceEventId: 's',
      ...overrides,
    })
  }

  test('the title is the first prompt that actually carries text', () => {
    // seq 1 is a non-prompt event, so a scan that takes the minimum over ALL
    // events and then reads its text would miss the prompt at seq 2.
    const title = deriveConversationTitle(subject, [
      derived({ eventId: 'a', sourceEventId: 'a', seq: '1', kind: 'session.starting' }),
      derived({
        eventId: 'b',
        sourceEventId: 'b',
        seq: '2',
        kind: 'turn.user_input',
        payload: { text: 'first real prompt' },
      }),
      derived({
        eventId: 'c',
        sourceEventId: 'c',
        seq: '3',
        kind: 'turn.user_input',
        payload: { text: 'later prompt' },
      }),
    ])
    expect(title).toBe('first real prompt')
  })

  test('the naming style chosen in Settings decides the title, and a change applies on the next read', async () => {
    const { setThreadTitleStyle } = await import('../src/chat/model/thread-title')
    const events = [
      derived({
        eventId: 'p',
        sourceEventId: 'p',
        seq: '1',
        kind: 'turn.user_input',
        payload: {
          text: 'Hey, can you please fix the flaky checkout test in the payments package? It fails on CI only.',
        },
      }),
    ]
    try {
      setThreadTitleStyle('tidy')
      expect(deriveConversationTitle(subject, events)).toBe(
        'Fix the flaky checkout test in the payments…'
      )
      setThreadTitleStyle('default')
      expect(deriveConversationTitle(subject, events)).toBe('Aurora')
      setThreadTitleStyle('typed')
      expect(deriveConversationTitle(subject, events)).toBe(
        'Hey, can you please fix the flaky checkout test in the payments package? It fails on CI '
          .slice(0, 80)
          .trim()
      )
    } finally {
      setThreadTitleStyle('typed')
    }
  })

  test('the title ignores other sessions and later generations, and falls back truthfully', () => {
    const other = derived({
      eventId: 'o',
      sourceEventId: 'o',
      runtimeSessionId: '00000000-0000-4000-8000-0000000000bb',
      seq: '0',
      kind: 'turn.user_input',
      payload: { text: 'someone else' },
    })
    const future = derived({
      eventId: 'f',
      sourceEventId: 'f',
      generation: 3,
      seq: '1',
      kind: 'turn.user_input',
      payload: { text: 'from the future' },
    })
    expect(deriveConversationTitle(subject, [other, future])).toBe('Aurora')
    expect(
      deriveConversationTitle({ ...subject, displayName: undefined } as RuntimeSession, [
        other,
        future,
      ])
    ).toBe('New conversation')
  })

  test('the title picks the earliest across generations, not the newest generation alone', () => {
    const title = deriveConversationTitle(subject, [
      derived({
        eventId: 'g1',
        sourceEventId: 'g1',
        generation: 1,
        seq: '9',
        kind: 'turn.user_input',
        payload: { text: 'from generation one' },
      }),
      derived({
        eventId: 'g2',
        sourceEventId: 'g2',
        generation: 2,
        seq: '1',
        kind: 'turn.user_input',
        payload: { text: 'from generation two' },
      }),
    ])
    expect(title).toBe('from generation one')
  })

  test('status reads the latest event of the CURRENT generation only', () => {
    const status = deriveConversationStatus(subject, [
      derived({
        eventId: 'a',
        sourceEventId: 'a',
        generation: 1,
        seq: '1',
        kind: 'session.completed',
      }),
      derived({
        eventId: 'b',
        sourceEventId: 'b',
        generation: 2,
        seq: '1',
        kind: 'session.ready',
      }),
      // A future generation must not decide the current status.
      derived({
        eventId: 'c',
        sourceEventId: 'c',
        generation: 3,
        seq: '9',
        kind: 'session.completed',
      }),
    ])
    expect(status).toBe('ready')
  })

  test('out-of-order windows still derive the same first prompt and latest status', () => {
    // Arrival order is not sequence order; the derivations must order by
    // sequence, not by position in the array.
    const events = [
      derived({
        eventId: 'b',
        sourceEventId: 'b',
        generation: 2,
        seq: '5',
        kind: 'session.completed',
      }),
      derived({
        eventId: 'a',
        sourceEventId: 'a',
        generation: 2,
        seq: '2',
        kind: 'turn.user_input',
        payload: { text: 'earlier prompt' },
      }),
    ]
    expect(deriveConversationTitle(subject, events)).toBe('earlier prompt')
    expect(deriveConversationStatus(subject, events)).toBe('completed')
  })
})

/** `lose` names operations whose first dispatch is lost after the host may have committed it. */
function launchService(lose: readonly string[] = []) {
  const calls: Array<{
    operation: string
    body: Record<string, unknown>
    idempotencyKey?: string
  }> = []
  const lost = new Set(lose)
  const created = session({ lifecycle: 'ready' })
  const service = fakeService(async (command) => {
    const hierarchy = hierarchyReply(command.operation)
    if (hierarchy) return hierarchy
    calls.push({
      operation: command.operation,
      body: command.body,
      ...(command.idempotencyKey ? { idempotencyKey: command.idempotencyKey } : {}),
    })
    if (lost.delete(command.operation)) throw new Error('transport lost')
    if (command.operation === 'dev.session.create') return ok(command.operation, created)
    if (
      command.operation === 'dev.session.launchDefault' ||
      command.operation === 'dev.session.launchHarness'
    )
      return ok(command.operation, { id: 'run-1', runtimeSessionId: created.id })
    if (command.operation === 'dev.session.get') return ok(command.operation, created)
    if (command.operation === 'dev.session.list') return ok(command.operation, { items: [created] })
    throw new Error(`unexpected ${command.operation}`)
  })
  return { calls, service }
}

const launches = (calls: ReadonlyArray<{ operation: string; body: Record<string, unknown> }>) =>
  calls.filter((call) => call.operation === 'dev.session.launchDefault')

describe('launching an agent in an existing session', () => {
  const profile = { agentProfileId: 'profile-1', agentProfileVersion: 1 }

  test('launches the named installation in that session, with its model and prompt', async () => {
    const { calls, service } = launchService()
    const model = createChatConversationModel(service, SCOPE, {
      initialModel: () => ({ kind: 'model', modelId: 'stored-default' }),
    })
    await model.launch(session().id, {
      ...profile,
      harnessInstallationId: 'inst-pi',
      modelId: 'opencode-go/mimo-v2.6-flash',
      initialPrompt: 'Fix the login flow',
      attachTerminal: false,
      idempotencyKey: 'k-launch',
    })
    expect(calls.some((call) => call.operation === 'dev.session.create')).toBe(false)
    const launch = calls.find((call) => call.operation === 'dev.session.launchHarness')
    expect(launch?.idempotencyKey).toBe('k-launch')
    expect(launch?.body).toEqual({
      runtimeSessionId: session().id,
      expectedGeneration: 1,
      ...profile,
      harnessInstallationId: 'inst-pi',
      modelId: 'opencode-go/mimo-v2.6-flash',
      initialPrompt: 'Fix the login flow',
      attachTerminal: false,
    })
  })

  test('with no installation it asks for the device default, on the initial model', async () => {
    const { calls, service } = launchService()
    const model = createChatConversationModel(service, SCOPE, {
      initialModel: () => ({ kind: 'model', modelId: 'stored-default' }),
    })
    await model.launch(session().id, { ...profile, initialPrompt: 'Hi' })
    expect(launches(calls)[0]?.body).toMatchObject({ modelId: 'stored-default' })
  })

  test('a blocked default launches nothing', async () => {
    const { calls, service } = launchService()
    const model = createChatConversationModel(service, SCOPE, {
      initialModel: () => ({ kind: 'blocked', message: 'Reconnect the provider.' }),
    })
    await expect(model.launch(session().id, { ...profile, initialPrompt: 'Hi' })).rejects.toThrow(
      'Reconnect the provider.'
    )
    expect(calls.some((call) => call.operation.startsWith('dev.session.launch'))).toBe(false)
  })

  test('reopening an earlier run carries its id, and only to the harness that held it', async () => {
    const { calls, service } = launchService()
    const model = createChatConversationModel(service, SCOPE)
    await model.launch(session().id, {
      ...profile,
      harnessInstallationId: 'inst-claude',
      harnessDefaultModel: true,
      resumeFromHarnessRunId: 'run-earlier',
    })
    const launch = calls.find((call) => call.operation === 'dev.session.launchHarness')
    expect(launch?.body).toMatchObject({ resumeFromHarnessRunId: 'run-earlier' })
    calls.length = 0
    await expect(
      model.launch(session().id, { ...profile, resumeFromHarnessRunId: 'run-earlier' })
    ).rejects.toThrow('needs the harness')
    expect(calls.some((call) => call.operation.startsWith('dev.session.launch'))).toBe(false)
  })

  test('a session the runtime does not list is not launched', async () => {
    const { calls, service } = launchService()
    const model = createChatConversationModel(service, SCOPE)
    await expect(model.launch('missing-session', profile)).rejects.toThrow('was not found')
    expect(calls.some((call) => call.operation.startsWith('dev.session.launch'))).toBe(false)
  })
})

describe('registry cost', () => {
  // Remembering each listed session used to project the whole registry, so a
  // list of N sessions cost O(N^2) (about 0.9 s for 2000, now about 25 ms);
  // one session's conversation is now projected alone.
  test('a long session list is remembered in linear time', async () => {
    const many = Array.from({ length: 2_000 }, (_, index) =>
      session({ id: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}` })
    )
    const service = fakeService(async (command) => {
      const hierarchy = hierarchyReply(command.operation)
      if (hierarchy) return hierarchy
      if (command.operation === 'dev.session.list')
        return ok(command.operation, { items: many, observedAt: '2026-09-22T10:00:00Z' })
      throw new Error(`unexpected ${command.operation}`)
    })
    const model = createChatConversationModel(service, SCOPE)
    const started = performance.now()
    const listed = await model.list()
    expect(listed).toHaveLength(2_000)
    expect(performance.now() - started).toBeLessThan(400)
  })
})

const harnessQuestion = (command: string) =>
  event({
    kind: 'question.requested',
    harnessRunId: 'run-1',
    classification: 'workspace_private',
    payload: {
      schemaVersion: 1,
      requestId: 'acp:conn:1:claude:q',
      eligibility: { eligible: true, command },
      questions: [{ id: 'q0', kind: 'text', prompt: 'Which target?', required: true }],
    },
  } as Partial<RuntimeEvent>)

// A local harness's permission request (`dev.harness.approval-answer`) is answered through the
// host op with the request's own ids and digest; the surface never names an option.
describe('answering a harness approval', () => {
  const digest = `sha256:${'a'.repeat(64)}`
  const requested = (eligibility: Record<string, unknown>, overrides: Partial<RuntimeEvent> = {}) =>
    event({
      kind: 'approval.requested',
      harnessRunId: 'run-1',
      classification: 'workspace_private',
      payload: {
        schemaVersion: 1,
        requestId: 'acp:conn:1:permission:n:7',
        prompt: 'Run npm test',
        eligibility,
        ...(eligibility.eligible ? { effectDigest: digest } : {}),
      },
      ...overrides,
    } as Partial<RuntimeEvent>)

  test('sends the host its own request facts and the decision', async () => {
    const current = session()
    const commands: Array<{ operation: string; body: unknown; resource: unknown }> = []
    const service = fakeService(async (command) => {
      const hierarchy = hierarchyReply(command.operation)
      if (hierarchy) return hierarchy
      if (command.operation === 'dev.session.list')
        return ok(command.operation, { items: [current], observedAt: '2026-09-22T10:00:00Z' })
      commands.push({
        operation: command.operation,
        body: command.body,
        resource: command.resource,
      })
      return ok(command.operation, {})
    })
    const model = createChatConversationModel(service, SCOPE)
    await model.attach(current.id)
    await model.answerApproval(
      requested({ eligible: true, command: 'dev.harness.approval-answer' }),
      'denied'
    )
    expect(commands).toEqual([
      {
        operation: 'dev.session.answerHarnessApproval',
        body: {
          runtimeSessionId: current.id,
          expectedGeneration: 1,
          harnessRunId: 'run-1',
          approvalRequestId: 'acp:conn:1:permission:n:7',
          effectDigest: digest,
          decision: 'denied',
        },
        resource: { kind: 'runtime_session', id: current.id, generation: 1 },
      },
    ])
  })

  test('sends the answers to a question the host marked answerable, and refuses any other', async () => {
    const current = session()
    const commands: Array<{ operation: string; body: unknown }> = []
    const service = fakeService(async (command) => {
      const hierarchy = hierarchyReply(command.operation)
      if (hierarchy) return hierarchy
      if (command.operation === 'dev.session.list')
        return ok(command.operation, { items: [current], observedAt: '2026-09-22T10:00:00Z' })
      commands.push({ operation: command.operation, body: command.body })
      return ok(command.operation, {})
    })
    const model = createChatConversationModel(service, SCOPE)
    await model.attach(current.id)
    const answers = [{ questionId: 'q0', text: 'Staging' }]
    await model.answerQuestion(harnessQuestion('dev.harness.question-answer'), answers)
    expect(commands).toEqual([
      {
        operation: 'dev.session.answerHarnessQuestion',
        body: {
          runtimeSessionId: current.id,
          expectedGeneration: 1,
          harnessRunId: 'run-1',
          questionRequestId: 'acp:conn:1:claude:q',
          answers,
        },
      },
    ])
    await expect(
      model.answerQuestion(harnessQuestion('pi-durable.lead.question-answer'), answers)
    ).rejects.toMatchObject({ code: 'capability_unavailable' })
  })

  test('refuses a request this host did not mark answerable here, or from another generation', async () => {
    const current = session({ generation: 2 })
    const service = fakeService(async (command) => {
      const hierarchy = hierarchyReply(command.operation)
      if (hierarchy) return hierarchy
      if (command.operation === 'dev.session.list')
        return ok(command.operation, { items: [current], observedAt: '2026-09-22T10:00:00Z' })
      throw new Error(`unexpected ${command.operation}`)
    })
    const model = createChatConversationModel(service, SCOPE)
    await model.attach(current.id)
    for (const candidate of [
      requested({ eligible: false, reason: 'response_unavailable' }, { generation: 2 }),
      requested({ eligible: true, command: 'pi-durable.lead.approval-answer' }, { generation: 2 }),
    ])
      await expect(model.answerApproval(candidate, 'approved')).rejects.toMatchObject({
        code: 'capability_unavailable',
      })
    await expect(
      model.answerApproval(
        requested({ eligible: true, command: 'dev.harness.approval-answer' }),
        'approved'
      )
    ).rejects.toMatchObject({ code: 'stale_generation' })
  })
})
