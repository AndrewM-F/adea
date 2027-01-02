import { describe, expect, test } from 'bun:test'
import { parseRequestedRoleModelSelections } from '../../src/lead-model-selections'
import { proveHistoricalLeadTurnReads, recentDirectLeadTurnsAtOnce } from '../../src/lead-turns'
import { sameLeadAudience, sameStoredRequestedModelSelections } from '../../src/lead-turns-hot'
import { channels, leadTurnIntents, leadTurnRuntime, messages } from '../../src/schema'
import { recordingDatabase, type Statement } from '../fixtures/recording-database'

const WORKSPACE = '00000000-0000-4000-8000-0000000000aa'
const USER = '00000000-0000-4000-8000-0000000000a1'
const AGENT = '00000000-0000-4000-8000-0000000000b1'
const CHANNEL = '00000000-0000-4000-8000-0000000000c1'
const MESSAGE = '00000000-0000-4000-8000-0000000000d1'
const PRINCIPAL = { kind: 'user' as const, userId: USER }
const AUDIENCE = [`agent:${AGENT}`, `user:${USER}`]

const tableNames = new Map<object, string>([
  [channels, 'channels'],
  [leadTurnIntents, 'lead_turn_intents'],
  [leadTurnRuntime, 'lead_turn_runtime'],
  [messages, 'messages'],
])
const tableName = (table: object) => tableNames.get(table) ?? 'unknown'

function intent(overrides: Record<string, unknown> = {}) {
  return {
    id: '00000000-0000-4000-8000-0000000000e1',
    channelId: CHANNEL,
    messageId: MESSAGE,
    actorUserId: USER,
    agentId: AGENT,
    controlPlaneAgentId: 'agt_00000000000000000000000001',
    profileId: 'lead',
    profileVersion: '1',
    profileRevision: 0,
    channelVersion: 1,
    channelVisibility: 'participants',
    audience: AUDIENCE,
    dispatchKey: 'lead-turn:00000000-0000-4000-8000-0000000000e1',
    handoffTargetSessionId: null,
    handoffTargetGeneration: null,
    handoffTargetTaskId: null,
    ...overrides,
  }
}

const agent = (overrides: Record<string, unknown> = {}) => ({
  id: AGENT,
  controlPlaneAgentId: 'agt_00000000000000000000000001',
  profileId: 'lead',
  profileVersion: '1',
  profileRevision: 0,
  lifecycleState: 'active',
  projectId: null,
  ...overrides,
})

type CounterName =
  | 'filter'
  | 'map'
  | 'flatMap'
  | 'some'
  | 'every'
  | 'find'
  | 'findIndex'
  | 'sort'
  | 'toSorted'
  | 'includes'
  | 'slice'

/** Counts the JavaScript parsing, serialization and array scans a hot path performs. */
async function withOperationCounters<T>(run: () => Promise<T> | T) {
  const counts: Record<string, number> = { jsonParse: 0, jsonStringify: 0 }
  const arrayNames: CounterName[] = [
    'filter',
    'map',
    'flatMap',
    'some',
    'every',
    'find',
    'findIndex',
    'sort',
    'toSorted',
    'includes',
    'slice',
  ]
  type AnyFunction = (...args: never[]) => unknown
  const originals = new Map<string, AnyFunction>()
  for (const name of arrayNames) {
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

describe('lead turn hot-path comparisons', () => {
  test('audience equality checks code-unit order without serializing or copying', async () => {
    const { result, counts } = await withOperationCounters(() => {
      const left = [...AUDIENCE]
      const right = [...AUDIENCE]
      return {
        same: sameLeadAudience(left, right),
        reordered: sameLeadAudience([...AUDIENCE].toReversed(), right),
        shorter: sameLeadAudience([AUDIENCE[0]!], right),
        different: sameLeadAudience([`agent:${'x'.repeat(36)}`, AUDIENCE[1]!], right),
      }
    })
    expect(result).toEqual({ same: true, reordered: false, shorter: false, different: false })
    expect(counts.jsonParse).toBe(0)
    expect(counts.jsonStringify).toBe(0)
  })

  test('stored requested selections compare canonically without serializing', async () => {
    const lead = { selectionRef: `msel_${'a'.repeat(32)}`, selectionRevision: 2 }
    const child = { selectionRef: `msel_${'b'.repeat(32)}`, selectionRevision: 1 }
    const requested = parseRequestedRoleModelSelections({ lead, child })
    const { result, counts } = await withOperationCounters(() => ({
      matching: sameStoredRequestedModelSelections({ child, lead }, requested),
      changed: sameStoredRequestedModelSelections(
        { child, lead: { ...lead, selectionRevision: 3 } },
        requested
      ),
      missing: sameStoredRequestedModelSelections(null, requested),
      bothAbsent: sameStoredRequestedModelSelections(null, undefined),
      absentChanged: sameStoredRequestedModelSelections(undefined, requested),
    }))
    expect(result.matching).toBe(true)
    expect(result.changed).toBe(false)
    expect(result.missing).toBe(false)
    expect(result.bothAbsent).toBe(true)
    expect(result.absentChanged).toBe(false)
    expect(counts.jsonParse).toBe(0)
    expect(counts.jsonStringify).toBe(0)
    expect(() =>
      sameStoredRequestedModelSelections({ lead: { ...lead, extra: 1 } }, requested)
    ).toThrow('Invalid requested model selections')
    expect(() => sameStoredRequestedModelSelections({ lead, extra: true }, requested)).toThrow(
      'Invalid requested model selections'
    )
  })
})

const directRow = (
  channelId: string,
  sequence: number,
  options: Readonly<{
    intent?: Record<string, unknown> | null
    participants?: readonly string[]
    projectId?: string | null
    takesTurns?: boolean
    agent?: Record<string, unknown>
    runtime?: { dispatchId: string | null; state: string } | null
    refused?: boolean
  }> = {}
) => ({
  agent: agent(options.agent),
  takesTurns: options.takesTurns ?? true,
  channelId,
  channelVersion: 1,
  channelVisibility: 'participants',
  controlPlaneWorkspaceId: 'wsp_control',
  intent:
    options.intent === undefined
      ? intent({ id: `intent-${sequence}`, channelId, messageId: `message-${sequence}` })
      : options.intent,
  participants: options.participants ?? AUDIENCE,
  projectId: options.projectId ?? null,
  refused: options.refused ?? false,
  runtime: options.runtime ?? { dispatchId: `dispatch-${sequence}`, state: 'awaiting_input' },
  sequence,
})

describe('recentDirectLeadTurnsAtOnce hermetic bounds and security', () => {
  test('one statement, no JSON or sorting copies, one linear membership scan per row', async () => {
    const rows = [
      directRow(CHANNEL, 20),
      directRow(CHANNEL, 10, { runtime: { dispatchId: null, state: 'prepared' } }),
    ]
    let executed = 0
    const { database, log } = recordingDatabase((statement: Statement) => {
      if (tableName(statement.table as object) !== 'channels') return []
      executed += 1
      return rows
    })
    const run = () =>
      recentDirectLeadTurnsAtOnce(
        database,
        WORKSPACE,
        [CHANNEL],
        PRINCIPAL,
        2,
        false,
        undefined,
        false
      )
    const first = await withOperationCounters(run)
    const second = await withOperationCounters(run)
    expect(executed).toBe(2)
    expect(log.length).toBeGreaterThan(1) // the SQL builders construct subqueries too
    expect(first.counts.jsonParse).toBe(0)
    expect(first.counts.jsonStringify).toBe(0)
    expect(first.counts.toSorted ?? 0).toBe(0)
    expect(first.counts.includes).toBe(rows.length * 2)
    expect(second.counts).toEqual(first.counts)
    const proven = first.result.get(CHANNEL)!
    expect(proven.controlPlaneWorkspaceId).toBe('wsp_control')
    expect(proven.turns.map((turn) => turn.sequence)).toEqual([20, 10])
    expect(proven.turns.map((turn) => turn.intent.id)).toEqual(['intent-20', 'intent-10'])
    expect(second.result.get(CHANNEL)!.turns.map((turn) => turn.intent.id)).toEqual([
      'intent-20',
      'intent-10',
    ])
  })

  test('refuses hidden projects, outsiders, missing Agents and pin conflicts per conversation', async () => {
    const hiddenProject = directRow('channel-hidden-project', 9, { projectId: 'project-hidden' })
    const visibleProject = directRow('channel-visible-project', 8, { projectId: 'project-visible' })
    const outsider = directRow('channel-outsider', 7, {
      participants: [`agent:${AGENT}`, `user:${'00000000-0000-4000-8000-0000000000ff'}`],
    })
    const missingAgent = directRow('channel-missing-agent', 6, {
      participants: [`user:${USER}`],
    })
    const wrongPin = directRow('channel-wrong-pin', 5, {
      intent: intent({
        id: 'intent-wrong-pin',
        agentId: '00000000-0000-4000-8000-0000000000b2',
        messageId: 'message-5',
      }),
    })
    const wrongAudience = directRow('channel-wrong-audience', 4, {
      intent: intent({
        id: 'intent-wrong-audience',
        audience: [...AUDIENCE].toReversed(),
        messageId: 'message-4',
      }),
    })
    const archivedAgent = directRow('channel-archived-agent', 3, {
      agent: { lifecycleState: 'archived' },
    })
    const rows = [
      hiddenProject,
      visibleProject,
      outsider,
      missingAgent,
      wrongPin,
      wrongAudience,
      archivedAgent,
    ]
    const { database } = recordingDatabase(() => rows)
    const scope = {
      hiddenProjectIds: ['project-hidden'],
      memberRoles: new Map(),
      membersOnlyProjectIds: new Set(['project-hidden', 'project-visible']),
      privileged: false,
      role: 'member' as const,
      userId: USER,
    }
    const proven = await recentDirectLeadTurnsAtOnce(
      database,
      WORKSPACE,
      rows.map((row) => row.channelId),
      PRINCIPAL,
      1,
      true,
      scope,
      true
    )
    expect([...proven.keys()]).toEqual(['channel-visible-project'])
    expect(proven.get('channel-visible-project')?.turns).toHaveLength(1)
    expect(proven.get('channel-visible-project')?.turns[0]?.intent.id).toBe('intent-8')
    expect(proven.has('channel-hidden-project')).toBe(false)
    expect(proven.has('channel-outsider')).toBe(false)
    expect(proven.has('channel-missing-agent')).toBe(false)
    expect(proven.has('channel-wrong-pin')).toBe(false)
    expect(proven.has('channel-wrong-audience')).toBe(false)
    expect(proven.has('channel-archived-agent')).toBe(false)
  })

  test('allowOwnDirectWithoutLead accepts an empty own conversation without widening other checks', async () => {
    const noLead = directRow('channel-no-lead', 2, { takesTurns: false, intent: null })
    const outsiderNoLead = directRow('channel-outsider-no-lead', 1, {
      takesTurns: false,
      intent: null,
      participants: [`agent:${AGENT}`, `user:${'00000000-0000-4000-8000-0000000000ff'}`],
    })
    const rows = [noLead, outsiderNoLead]
    const { database } = recordingDatabase(() => rows)
    const allowed = await recentDirectLeadTurnsAtOnce(
      database,
      WORKSPACE,
      rows.map((row) => row.channelId),
      PRINCIPAL,
      1,
      true
    )
    expect([...allowed.keys()]).toEqual(['channel-no-lead'])
    expect(allowed.get('channel-no-lead')?.turns).toEqual([])
    const refused = await recentDirectLeadTurnsAtOnce(
      database,
      WORKSPACE,
      rows.map((row) => row.channelId),
      PRINCIPAL,
      1,
      false
    )
    expect(refused.size).toBe(0)
  })
})

describe('proveHistoricalLeadTurnReads hermetic bounds and visibility', () => {
  const directAuthority = {
    actorUserId: USER,
    agentId: AGENT,
    controlPlaneAgentId: agent().controlPlaneAgentId,
    profileId: 'lead',
    profileVersion: '1',
    profileRevision: 0,
    channelVersion: 1,
    channelVisibility: 'participants',
    audience: AUDIENCE,
  }
  const directAccess = {
    lifecycleState: 'active' as const,
    channel: {
      id: CHANNEL,
      agentId: AGENT,
      version: 1,
      lifecycleState: 'active' as const,
    },
    authority: directAuthority,
    controlPlaneWorkspaceId: 'wsp_control',
  }

  test('one set proof uses three statements and refuses wrong channel, pin or sender per id', async () => {
    const good = intent()
    const wrongChannel = intent({ id: 'intent-wrong-channel', channelId: 'other-channel' })
    const wrongPin = intent({ id: 'intent-wrong-pin', profileRevision: 4 })
    const wrongSender = intent({ id: 'intent-wrong-sender', messageId: 'message-wrong-sender' })
    const missingTrigger = intent({
      id: 'intent-missing-trigger',
      messageId: 'message-missing-trigger',
    })
    const intents = [good, wrongChannel, wrongPin, wrongSender, missingTrigger]
    const triggers = [
      {
        id: MESSAGE,
        workspaceId: WORKSPACE,
        channelId: CHANNEL,
        senderUserId: USER,
        replyToMessageId: null,
        threadRootMessageId: null,
      },
      {
        id: 'message-wrong-sender',
        workspaceId: WORKSPACE,
        channelId: CHANNEL,
        senderUserId: 'other-sender',
        replyToMessageId: null,
        threadRootMessageId: null,
      },
    ]
    let executed = 0
    const { database } = recordingDatabase((statement: Statement) => {
      executed += 1
      switch (tableName(statement.table as object)) {
        case 'lead_turn_intents':
          return intents
        case 'lead_turn_runtime':
          return [{ dispatchId: 'dispatch-good', intentId: good.id, state: 'running' }]
        case 'messages':
          return triggers
        default:
          return []
      }
    })
    const outcomes = await proveHistoricalLeadTurnReads(
      database as never,
      WORKSPACE,
      CHANNEL,
      PRINCIPAL,
      [...intents.map((row) => row.id), 'intent-missing'],
      directAccess
    )
    expect(executed).toBe(3)
    expect(outcomes.get(good.id)).toEqual({
      ok: true,
      receipt: expect.objectContaining({ intentId: good.id }),
    })
    expect(outcomes.get(wrongChannel.id)).toMatchObject({
      ok: false,
      error: new Error('Lead turn unavailable'),
    })
    expect(outcomes.get(wrongPin.id)).toMatchObject({
      ok: false,
      error: new Error('Lead turn version conflict'),
    })
    expect(outcomes.get(wrongSender.id)).toMatchObject({
      ok: false,
      error: new Error('Lead turn unavailable'),
    })
    expect(outcomes.get(missingTrigger.id)).toMatchObject({
      ok: false,
      error: new Error('Lead turn unavailable'),
    })
    expect(outcomes.get('intent-missing')).toMatchObject({
      ok: false,
      error: new Error('Lead turn unavailable'),
    })
  })

  test('group read proof checks join-point visibility and never reads runtime', async () => {
    const visibleIntent = intent({ id: 'intent-visible', messageId: 'message-visible' })
    const hiddenIntent = intent({ id: 'intent-hidden', messageId: 'message-hidden' })
    const triggers = [
      {
        id: 'message-visible',
        workspaceId: WORKSPACE,
        channelId: CHANNEL,
        senderUserId: USER,
        replyToMessageId: null,
        threadRootMessageId: null,
      },
      {
        id: 'message-hidden',
        workspaceId: WORKSPACE,
        channelId: CHANNEL,
        senderUserId: USER,
        replyToMessageId: null,
        threadRootMessageId: null,
      },
    ]
    let executed = 0
    let messageCall = 0
    const tables: string[] = []
    const { database } = recordingDatabase((statement: Statement) => {
      executed += 1
      const name = tableName(statement.table as object)
      tables.push(name)
      if (name === 'lead_turn_intents') return [visibleIntent, hiddenIntent]
      if (name === 'messages') {
        messageCall += 1
        // First the visible-trigger filter, then the trigger row read.
        return messageCall === 1 ? [{ id: 'message-visible', channelId: CHANNEL }] : triggers
      }
      return []
    })
    const groupAccess = {
      lifecycleState: 'active' as const,
      channel: {
        id: CHANNEL,
        agentId: null,
        version: 1,
        lifecycleState: 'active' as const,
      },
      groupHistory: new Map([
        [
          CHANNEL,
          { joinedSequence: 5, includesEarlierHistory: false, includesEarlierSummary: false },
        ],
      ]),
      controlPlaneWorkspaceId: 'wsp_control',
    }
    const outcomes = await proveHistoricalLeadTurnReads(
      database as never,
      WORKSPACE,
      CHANNEL,
      PRINCIPAL,
      [visibleIntent.id, hiddenIntent.id],
      groupAccess
    )
    expect(executed).toBe(3)
    expect(tables).toEqual(['lead_turn_intents', 'messages', 'messages'])
    expect(tables).not.toContain('lead_turn_runtime')
    expect(outcomes.get(visibleIntent.id)?.ok).toBe(true)
    expect(outcomes.get(hiddenIntent.id)).toMatchObject({
      ok: false,
      error: new Error('Lead turn unavailable'),
    })
  })
})
