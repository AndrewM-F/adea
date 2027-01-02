import { describe, expect, test } from 'bun:test'

import {
  createMessage,
  getMessageForUser,
  listMessagesForUser,
  messageSummary,
} from '../../src/conversations/messages'
import {
  agents,
  artifacts,
  channels,
  messageArtifactReferences,
  messageMentions,
  messages,
  tasks,
  users,
  workspaceEventDispatches,
  workspaceEventSequences,
  workspaceEvents,
  workspaceMemberships,
} from '../../src/schema'
import { compareByStableKey } from '../../src/stable-hash'
import {
  recordingDatabase,
  renderSql,
  stepOf,
  type Entry,
  type Statement,
} from '../fixtures/recording-database'

const WORKSPACE = '00000000-0000-4000-8000-0000000000aa'
const CHANNEL = '00000000-0000-4000-8000-0000000000c1'
const USER = '00000000-0000-4000-8000-0000000000a1'
const OTHER_USER = '00000000-0000-4000-8000-0000000000a2'
const AGENT = '00000000-0000-4000-8000-0000000000b1'
const OTHER_AGENT = '00000000-0000-4000-8000-0000000000b2'
const MESSAGE = '00000000-0000-4000-8000-0000000000d1'
const ARTIFACT_A = '00000000-0000-4000-8000-0000000000e1'
const ARTIFACT_B = '00000000-0000-4000-8000-0000000000e2'
const BASE_DATE = new Date('2026-01-01T00:00:00.000Z')
const OWNER = { kind: 'user' as const, userId: USER }

type AnyFunction = (...args: never[]) => unknown
const ARRAY_NAMES = [
  'filter',
  'map',
  'flatMap',
  'some',
  'every',
  'find',
  'findIndex',
  'sort',
  'toSorted',
  'slice',
  'includes',
  'reduce',
] as const

async function withOperationCounters<T>(run: () => Promise<T> | T) {
  const counts: Record<string, number> = { jsonParse: 0, jsonStringify: 0 }
  const originals = new Map<string, AnyFunction>()
  for (const name of ARRAY_NAMES) {
    const original = (Array.prototype as unknown as Record<string, AnyFunction>)[name]!
    originals.set(name, original)
    ;(Array.prototype as unknown as Record<string, AnyFunction>)[name] = function (
      this: unknown[],
      ...args: never[]
    ) {
      counts[name] = (counts[name] ?? 0) + 1
      return original.apply(this, args)
    }
  }
  const parse = JSON.parse
  const stringify = JSON.stringify
  JSON.parse = ((...args: Parameters<typeof parse>) => {
    counts.jsonParse += 1
    return parse(...args)
  }) as typeof JSON.parse
  JSON.stringify = ((...args: Parameters<typeof stringify>) => {
    counts.jsonStringify += 1
    return stringify(...args)
  }) as typeof JSON.stringify
  try {
    return { result: await run(), counts }
  } finally {
    for (const [name, original] of originals)
      (Array.prototype as unknown as Record<string, AnyFunction>)[name] = original
    JSON.parse = parse
    JSON.stringify = stringify
  }
}

const messageRow = (index: number, overrides: Record<string, unknown> = {}) => {
  const id = `${String(index).padStart(8, '0')}-0000-4000-8000-0000000000d1`
  return {
    bodyContentRefId: null,
    bodySealed: {
      ckv: 1,
      ciphertext: 'YQ',
      field: 'body',
      messageId: id,
      nonce: 'AAAAAAAAAAAAAAAA',
      workspaceId: WORKSPACE,
    },
    bodyStatus: null,
    channelId: CHANNEL,
    createPayloadHash: 'a'.repeat(64),
    createdAt: BASE_DATE,
    deletedAt: null,
    editedAt: null,
    executionRef: null,
    externalSessionRef: null,
    id,
    idempotencyKey: `key-${index}`,
    replyToMessageId: null,
    senderAgentId: null,
    senderKind: 'user',
    senderSystemId: null,
    senderUserId: USER,
    sequence: index,
    taskId: null,
    threadRootMessageId: null,
    updatedAt: BASE_DATE,
    version: 1,
    workspaceId: WORKSPACE,
    ...overrides,
  }
}

const channelRow = (overrides: Record<string, unknown> = {}) => ({
  agentId: null,
  archiveSource: 'individual',
  createdAt: BASE_DATE,
  createPayloadHash: null,
  id: CHANNEL,
  idempotencyKey: 'channel-key',
  isPrimaryProjectChannel: false,
  kind: 'project',
  latestMessageSequence: 0,
  lifecycleState: 'active',
  projectId: null,
  sortOrder: 0,
  taskId: null,
  title: 'Project channel',
  updatedAt: BASE_DATE,
  version: 1,
  visibility: 'workspace',
  workspaceId: WORKSPACE,
  ...overrides,
})

const statementsOf = (log: readonly Entry[]) =>
  log.filter(
    (entry): entry is Statement =>
      entry.op === 'select' ||
      entry.op === 'insert' ||
      entry.op === 'update' ||
      entry.op === 'delete'
  )

async function measurePage(messageCount: number) {
  const rows = Array.from({ length: messageCount }, (_, index) => messageRow(index + 1))
  const mentionsByMessage = rows.flatMap((row) =>
    [USER, OTHER_USER].map((userId) => ({
      agentId: null,
      artifactId: null,
      kind: 'mention' as const,
      messageId: row.id,
      principalKind: 'user' as const,
      userId,
    }))
  )
  const artifactRows = rows.map((row) => ({
    agentId: null,
    artifactId: ARTIFACT_A,
    kind: 'artifact' as const,
    messageId: row.id,
    principalKind: null,
    userId: null,
  }))
  const executed: string[] = []
  const { database } = recordingDatabase((statement) => {
    if (statement.op === 'select' && statement.table === workspaceMemberships) {
      executed.push('scope')
      return [{ memberRole: null, projectId: null, role: 'owner' }]
    }
    if (statement.op === 'select' && statement.table === channels) {
      executed.push('channel')
      return [channelRow()]
    }
    if (statement.op === 'select' && statement.table === messages) {
      executed.push('page')
      return rows
    }
    if (statement.op === 'select' && statement.table === messageMentions) {
      executed.push('children')
      return [...mentionsByMessage, ...artifactRows]
    }
    return []
  })
  const { result, counts } = await withOperationCounters(() =>
    listMessagesForUser(database, WORKSPACE, CHANNEL, OWNER, { limit: 100 })
  )
  expect(result.messages).toHaveLength(messageCount)
  return { counts, executed, result }
}

describe('message hot-path bounds', () => {
  test('one summary reads mentions and artifacts in one workspace-bound union and sorts once', async () => {
    const participants = [
      { kind: 'user' as const, userId: OTHER_USER },
      { agentId: OTHER_AGENT, kind: 'agent' as const },
      { kind: 'user' as const, userId: USER },
      { agentId: AGENT, kind: 'agent' as const },
      { kind: 'user' as const, userId: '00000000-0000-4000-8000-0000000000a3' },
      { agentId: '00000000-0000-4000-8000-0000000000b3', kind: 'agent' as const },
      { kind: 'user' as const, userId: '00000000-0000-4000-8000-0000000000a4' },
      { agentId: '00000000-0000-4000-8000-0000000000b4', kind: 'agent' as const },
    ]
    const mentionResults = participants.toReversed().map((participant) => ({
      agentId: participant.kind === 'agent' ? participant.agentId : null,
      artifactId: null,
      kind: 'mention' as const,
      messageId: MESSAGE,
      principalKind: participant.kind,
      userId: participant.kind === 'user' ? participant.userId : null,
    }))
    const artifactResults = [
      {
        agentId: null,
        artifactId: ARTIFACT_B,
        kind: 'artifact' as const,
        messageId: MESSAGE,
        principalKind: null,
        userId: null,
      },
      {
        agentId: null,
        artifactId: ARTIFACT_A,
        kind: 'artifact' as const,
        messageId: MESSAGE,
        principalKind: null,
        userId: null,
      },
    ]
    const executed: string[] = []
    const { database, log } = recordingDatabase((statement) => {
      const table = statement.table
      if (statement.op === 'select' && table === messageMentions) {
        executed.push('mentions+artifacts')
        return [...mentionResults, ...artifactResults]
      }
      if (statement.op === 'select' && table === messageArtifactReferences) {
        executed.push('artifact-separate')
        return artifactResults
      }
      return []
    })
    const row = messageRow(1, { id: MESSAGE })
    const { result, counts } = await withOperationCounters(() =>
      messageSummary(database, row as never)
    )
    expect(result.mentions).toEqual(participants.toSorted(compareByStableKey))
    expect(result.artifactIds).toEqual([ARTIFACT_A, ARTIFACT_B])
    expect(Object.isFrozen(result.mentions)).toBe(true)
    expect(Object.isFrozen(result.artifactIds)).toBe(true)
    expect(executed).toEqual(['mentions+artifacts'])
    expect(counts.jsonParse).toBe(0)
    expect(counts.jsonStringify).toBe(participants.length)
    expect(counts.sort ?? 0).toBe(1)
    // One keyed sort of participant refs plus one key-order serialization per participant.
    expect(counts.toSorted ?? 0).toBe(participants.length + 1)

    const statements = statementsOf(log)
    const union = statements.find((statement) => statement.table === messageMentions)!
    expect(stepOf(union, 'unionAll')).toBeDefined()
    for (const table of [messageMentions, messageArtifactReferences]) {
      const branch = statements.find((statement) => statement.table === table)!
      const rendered = renderSql(stepOf(branch, 'where')!.args[0])
      expect(rendered.sql).toContain('workspace_id')
      expect(rendered.params).toContain(WORKSPACE)
      expect(rendered.params).toContain(MESSAGE)
    }
  })

  test('a 10x page keeps fixed statements and linear mention work', async () => {
    const small = await measurePage(10)
    const large = await measurePage(100)
    expect(small.executed).toEqual(['scope', 'channel', 'page', 'children'])
    expect(large.executed).toEqual(small.executed)
    expect(small.result.messages[0]!.mentions).toHaveLength(2)
    expect(large.result.messages).toHaveLength(100)
    expect(small.counts.jsonParse).toBe(0)
    expect(large.counts.jsonParse).toBe(0)
    // Mention keys are encoded once per participant: the large page does ten times the work, not 100x.
    expect(small.counts.jsonStringify).toBe(20)
    expect(large.counts.jsonStringify).toBe(200)
    expect(large.counts.toSorted ?? 0).toBeLessThanOrEqual(large.counts.jsonStringify)
    expect(large.counts.flatMap ?? 0).toBe(0)
    expect((large.counts.map ?? 0) / (small.counts.map ?? 1)).toBeLessThanOrEqual(12)
  })
})

function createMessageHarness(options: {
  mentions: readonly Record<string, unknown>[]
  artifactIds: readonly string[]
  relatedRows?: readonly Record<string, unknown>[]
  insertedMentions?: readonly Record<string, unknown>[]
  insertedArtifacts?: readonly Record<string, unknown>[]
}) {
  const executed: string[] = []
  const { database, log } = recordingDatabase((statement) => {
    if (statement.op === 'select' && statement.table === users) {
      executed.push('author')
      return [{ disabledAt: null }]
    }
    if (statement.op === 'select' && statement.table === workspaceMemberships) {
      if (stepOf(statement, 'leftJoin')) {
        executed.push('scope')
        return [{ memberRole: null, projectId: null, role: 'owner' }]
      }
      executed.push('validate-users')
      return options.mentions
        .filter((entry) => entry.kind === 'user')
        .map((entry) => ({ id: entry.userId }))
    }
    if (statement.op === 'select' && statement.table === agents) {
      executed.push('validate-agents')
      return options.mentions
        .filter((entry) => entry.kind === 'agent')
        .map((entry) => ({ id: entry.agentId }))
    }
    if (statement.op === 'select' && statement.table === channels) {
      executed.push('channel')
      return [channelRow()]
    }
    if (statement.op === 'select' && statement.table === artifacts) {
      executed.push('artifacts')
      return options.artifactIds.map((id) => ({ id }))
    }
    if (statement.op === 'select' && statement.table === messages) {
      executed.push('related')
      return [...(options.relatedRows ?? [])]
    }
    if (statement.op === 'insert' && statement.table === messages) {
      executed.push('insert-message')
      const values = stepOf(statement, 'values')!.args[0] as Record<string, unknown>
      return [
        messageRow(7, {
          bodySealed: values.bodySealed,
          id: values.id ?? MESSAGE,
          idempotencyKey: values.idempotencyKey,
          replyToMessageId: values.replyToMessageId ?? null,
          senderKind: values.senderKind,
          senderUserId: values.senderUserId,
          threadRootMessageId: values.threadRootMessageId ?? null,
        }),
      ]
    }
    if (statement.op === 'update' && statement.table === channels) {
      executed.push('advance-channel')
      return []
    }
    if (statement.op === 'insert' && statement.table === messageMentions) {
      executed.push('insert-mentions')
      const values = stepOf(statement, 'values')!.args[0] as Record<string, unknown>[]
      const returned =
        options.insertedMentions ??
        values.map((row) => ({
          agentId: row.agentId,
          principalKind: row.principalKind,
          userId: row.userId,
        }))
      return returned.toReversed()
    }
    if (statement.op === 'insert' && statement.table === messageArtifactReferences) {
      executed.push('insert-artifacts')
      const values = stepOf(statement, 'values')!.args[0] as Record<string, unknown>[]
      const returned =
        options.insertedArtifacts ?? values.map((row) => ({ artifactId: row.artifactId }))
      return returned.toReversed()
    }
    if (statement.op === 'select' && statement.table === tasks) {
      executed.push('reopen-tasks')
      return []
    }
    if (statement.op === 'insert' && statement.table === workspaceEventSequences) {
      executed.push('event-sequence')
      return [{ lastSequence: 1 }]
    }
    if (statement.op === 'insert' && statement.table === workspaceEvents) {
      executed.push('event')
      return [{ id: 'event-1', occurredAt: BASE_DATE, workspaceSequence: 1 }]
    }
    if (statement.op === 'insert' && statement.table === workspaceEventDispatches) {
      executed.push('event-dispatch')
      return []
    }
    return []
  })
  return { database, executed, log }
}

describe('message write hot-path bounds', () => {
  test('a send dedupes and sorts mentions, sorts artifact ids, and reads no child rows back', async () => {
    const inputMentions = [
      { kind: 'agent' as const, agentId: OTHER_AGENT },
      { kind: 'user' as const, userId: OTHER_USER },
      { kind: 'user' as const, userId: USER },
      { userId: OTHER_USER, kind: 'user' as const },
      { kind: 'agent' as const, agentId: AGENT },
    ]
    const harness = createMessageHarness({
      mentions: inputMentions,
      artifactIds: [ARTIFACT_B, ARTIFACT_A],
    })
    const bodySealed = {
      ckv: 1,
      ciphertext: 'YQ',
      field: 'body' as const,
      messageId: MESSAGE,
      nonce: 'AAAAAAAAAAAAAAAA',
      workspaceId: WORKSPACE,
    }
    const { result, counts } = await withOperationCounters(() =>
      createMessage(harness.database, WORKSPACE, CHANNEL, OWNER, {
        artifactIds: [ARTIFACT_B, ARTIFACT_A, ARTIFACT_B],
        bodySealed,
        id: MESSAGE,
        idempotencyKey: 'send-key',
        mentions: inputMentions,
        sender: OWNER,
      })
    )
    const deduped = [
      { agentId: AGENT, kind: 'agent' as const },
      { agentId: OTHER_AGENT, kind: 'agent' as const },
      { kind: 'user' as const, userId: OTHER_USER },
      { kind: 'user' as const, userId: USER },
    ]
    expect(result.mentions).toEqual(deduped.toSorted(compareByStableKey))
    expect(result.artifactIds).toEqual([ARTIFACT_A, ARTIFACT_B])
    expect(Object.isFrozen(result.mentions)).toBe(true)
    expect(Object.isFrozen(result.artifactIds)).toBe(true)
    expect(harness.executed).toContain('insert-mentions')
    expect(harness.executed).toContain('insert-artifacts')
    expect(
      harness.executed.filter(
        (entry) => entry === 'insert-mentions' || entry === 'insert-artifacts'
      )
    ).toHaveLength(2)
    const statements = statementsOf(harness.log)
    expect(
      statements.some(
        (statement) =>
          statement.op === 'select' &&
          (statement.table === messageMentions || statement.table === messageArtifactReferences)
      )
    ).toBe(false)
    // One insert bound all three distinct artifacts and one bound four distinct mentions.
    const artifactInsert = statements.find(
      (statement) => statement.op === 'insert' && statement.table === messageArtifactReferences
    )!
    const artifactValues = stepOf(artifactInsert, 'values')!.args[0] as unknown[]
    expect(artifactValues).toHaveLength(2)
    const mentionInsert = statements.find(
      (statement) => statement.op === 'insert' && statement.table === messageMentions
    )!
    const mentionValues = stepOf(mentionInsert, 'values')!.args[0] as unknown[]
    expect(mentionValues).toHaveLength(4)
    expect(counts.jsonParse).toBe(0)
    expect(counts.jsonStringify).toBeLessThanOrEqual(inputMentions.length * 3 + 4)
  })

  test('reply and root lookups share one workspace-bound statement and keep error ordering', async () => {
    const harness = createMessageHarness({
      artifactIds: [],
      mentions: [],
      relatedRows: [],
    })
    await expect(
      createMessage(harness.database, WORKSPACE, CHANNEL, OWNER, {
        bodySealed: {
          ckv: 1,
          ciphertext: 'YQ',
          field: 'body',
          messageId: MESSAGE,
          nonce: 'AAAAAAAAAAAAAAAA',
          workspaceId: WORKSPACE,
        },
        id: MESSAGE,
        idempotencyKey: 'reply-key',
        replyToMessageId: '00000000-0000-4000-8000-0000000000d2',
        sender: OWNER,
        threadRootMessageId: '00000000-0000-4000-8000-0000000000d3',
      })
    ).rejects.toThrow('Message unavailable')
    expect(harness.executed.filter((entry) => entry === 'related')).toHaveLength(1)
    const related = statementsOf(harness.log).find(
      (statement) => statement.op === 'select' && statement.table === messages
    )!
    const rendered = renderSql(stepOf(related, 'where')!.args[0])
    expect(rendered.sql).toContain('workspace_id')
    expect(rendered.params).toContain(WORKSPACE)
    expect(rendered.params).toContain('00000000-0000-4000-8000-0000000000d2')
    expect(rendered.params).toContain('00000000-0000-4000-8000-0000000000d3')
  })
})

async function readMessageRefusal(rows: readonly Record<string, unknown>[]) {
  const executed: string[] = []
  const { database } = recordingDatabase((statement) => {
    if (statement.op === 'select' && statement.table === workspaceMemberships) {
      executed.push('membership+message')
      return [...rows]
    }
    if (statement.op === 'select' && statement.table === channels) executed.push('channel')
    return []
  })
  const outcome = await getMessageForUser(database, WORKSPACE, MESSAGE, OWNER).then(
    () => 'resolved',
    (error: Error) => error.message
  )
  return { executed, outcome }
}

describe('message read authorization refusals stay membership-first', () => {
  test('a non-member is refused before any message or channel read', async () => {
    expect(await readMessageRefusal([])).toEqual({
      executed: ['membership+message'],
      outcome: 'Channel unavailable',
    })
  })

  test('a member with a missing message is refused as unavailable without a channel read', async () => {
    expect(await readMessageRefusal([{ membershipId: 'membership-1', message: null }])).toEqual({
      executed: ['membership+message'],
      outcome: 'Message unavailable',
    })
  })
})
