import { describe, expect, mock, test } from 'bun:test'

mock.module('server-only', () => ({}))

const { agentMemoryPayload, parseAgentMemoryEdit, parseAgentMemoryReview, parseAgentMemorySave } =
  await import('../src/server/agent-memory-programs')
const { parseAgentModelProfileInput, parseAgentModelProfilePick, parseAgentModelProfileUpdate } =
  await import('../src/server/agent-model-profile-programs')
const { homeAnswer, homeApprovalOpen, homeData } = await import('../src/lib/home-data')

const ENTRY = '0b9f4a52-3c1e-4d7a-9e21-6f0c2b8d4a11'
const OTHER = '7d2e1f30-8a4b-4c6d-b9e0-1a2b3c4d5e6f'
const INTENT = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d'

const seal = (messageId: string, overrides: Record<string, unknown> = {}) => ({
  workspaceId: 'ws_1',
  messageId,
  field: 'agent-memory',
  ckv: 1,
  nonce: 'AAAAAAAAAAAAAAAA',
  ciphertext: 'c2VhbGVk',
  ...overrides,
})

const turnProposal = (key: string, id: string) => ({ key, id, textSealed: seal(id) })

describe('signed-in Agent memory requests (adea#440)', () => {
  test('a typed fact carries one seal bound to the id the session chose', () => {
    expect(parseAgentMemorySave({ id: ENTRY, textSealed: seal(ENTRY) })).toEqual({
      kind: 'manual',
      id: ENTRY,
      textSealed: seal(ENTRY),
    })
    // A seal bound to another row, another field or with extra keys is refused.
    expect(parseAgentMemorySave({ id: ENTRY, textSealed: seal(OTHER) })).toBeUndefined()
    expect(
      parseAgentMemorySave({ id: ENTRY, textSealed: seal(ENTRY, { field: 'body' }) })
    ).toBeUndefined()
    expect(
      parseAgentMemorySave({ id: ENTRY, textSealed: { ...seal(ENTRY), text: 'plain' } })
    ).toBeUndefined()
    expect(parseAgentMemorySave({ id: 'not-a-uuid', textSealed: seal('not-a-uuid') })).toBe(
      undefined
    )
  })

  test("a turn's proposals are 1 to 5, each with a unique printable key", () => {
    expect(
      parseAgentMemorySave({ intentId: INTENT, proposals: [turnProposal('likes-tea', ENTRY)] })
    ).toEqual({
      kind: 'proposals',
      intentId: INTENT,
      proposals: [{ key: 'likes-tea', id: ENTRY, textSealed: seal(ENTRY) }],
    })
    expect(parseAgentMemorySave({ intentId: INTENT, proposals: [] })).toBeUndefined()
    expect(
      parseAgentMemorySave({
        intentId: INTENT,
        proposals: [turnProposal('same', ENTRY), turnProposal('same', OTHER)],
      })
    ).toBeUndefined()
    expect(
      parseAgentMemorySave({ intentId: INTENT, proposals: [turnProposal('has space', ENTRY)] })
    ).toBeUndefined()
    expect(
      parseAgentMemorySave({
        intentId: INTENT,
        proposals: Array.from({ length: 6 }, (_, index) => turnProposal(`k${index}`, ENTRY)),
      })
    ).toBeUndefined()
  })

  test('review and edit hold the revision the person saw', () => {
    expect(parseAgentMemoryReview({ decision: 'reject', expectedRevision: 2 }, ENTRY)).toEqual({
      decision: 'reject',
      expectedRevision: 2,
    })
    expect(
      parseAgentMemoryReview(
        { decision: 'reject', expectedRevision: 2, textSealed: seal(ENTRY) },
        ENTRY
      )
    ).toBeUndefined()
    expect(parseAgentMemoryReview({ decision: 'accept', expectedRevision: 1 }, ENTRY)).toEqual({
      decision: 'accept',
      expectedRevision: 1,
    })
    expect(
      parseAgentMemoryReview(
        { decision: 'accept', expectedRevision: 1, textSealed: seal(ENTRY) },
        ENTRY
      )
    ).toEqual({ decision: 'accept', expectedRevision: 1, textSealed: seal(ENTRY) })
    expect(parseAgentMemoryReview({ decision: 'accept', expectedRevision: 0 }, ENTRY)).toBe(
      undefined
    )
    expect(parseAgentMemoryEdit({ textSealed: seal(ENTRY), expectedRevision: 3 }, ENTRY)).toEqual({
      textSealed: seal(ENTRY),
      expectedRevision: 3,
    })
    expect(parseAgentMemoryEdit({ textSealed: seal(OTHER), expectedRevision: 3 }, ENTRY)).toBe(
      undefined
    )
  })

  test('the payload names the agent and keeps each seal as stored', () => {
    const row = {
      id: ENTRY,
      status: 'pending',
      revision: 1,
      textSealed: seal(ENTRY),
      createdAt: '2026-12-20T00:00:00.000Z',
      updatedAt: '2026-12-20T00:00:00.000Z',
      source: { kind: 'conversation', channelId: 'ch_1' },
    }
    const payload = agentMemoryPayload('agt_1', {
      memory: [],
      proposals: [row],
    } as unknown as Parameters<typeof agentMemoryPayload>[1])
    expect(payload).toEqual({ memory: [], proposals: [{ ...row, agentId: 'agt_1' }] })
  })
})

describe('signed-in model profile requests (adea#437)', () => {
  const input = {
    name: '  Fast  ',
    connectionRef: 'conn_1',
    providerModel: 'deepseek/v4.1-flash',
    thinkingLevel: 'low',
  }

  test('a profile has a short name, a model and a known effort', () => {
    expect(parseAgentModelProfileInput(input)).toEqual({ ...input, name: 'Fast' })
    expect(parseAgentModelProfileInput({ ...input, thinkingLevel: undefined })).toEqual({
      ...input,
      name: 'Fast',
      thinkingLevel: null,
    })
    expect(parseAgentModelProfileInput({ ...input, name: 'x'.repeat(41) })).toBeUndefined()
    expect(parseAgentModelProfileInput({ ...input, name: 'a\nb' })).toBeUndefined()
    expect(parseAgentModelProfileInput({ ...input, thinkingLevel: 'huge' })).toBeUndefined()
    expect(parseAgentModelProfileInput({ ...input, providerModel: 'has space' })).toBeUndefined()
    expect(parseAgentModelProfileInput({ ...input, extra: true })).toBeUndefined()
  })

  test('an update needs the revision it read', () => {
    expect(parseAgentModelProfileUpdate({ ...input, expectedRevision: 2 })).toEqual({
      ...input,
      name: 'Fast',
      expectedRevision: 2,
    })
    expect(parseAgentModelProfileUpdate(input)).toBeUndefined()
    expect(parseAgentModelProfileUpdate({ ...input, expectedRevision: 0 })).toBeUndefined()
  })

  test("an Agent's pick is a profile id or null for the default", () => {
    expect(parseAgentModelProfilePick({ modelProfileId: null })).toBeNull()
    expect(parseAgentModelProfilePick({ modelProfileId: ENTRY.toUpperCase() })).toBe(ENTRY)
    expect(parseAgentModelProfilePick({ modelProfileId: 'nope' })).toBeUndefined()
    expect(parseAgentModelProfilePick({ modelProfileId: null, other: 1 })).toBeUndefined()
  })
})

const homeProposal = (unreadable = false) => ({
  agentId: 'agt_1',
  agentName: 'Octy',
  entry: {
    id: ENTRY,
    text: unreadable ? '' : 'Prefers tea',
    revision: 2,
    ...(unreadable ? { unreadable: true } : {}),
    source: { channelId: 'ch_9' },
  },
})

describe('Needs you lists Agent memory to review', () => {
  test('a readable proposal offers Save and Reject and opens its chat', () => {
    const item = homeData({ agentMemories: [homeProposal()] }).approvals!.find((approval) =>
      approval.id.startsWith('agent-memory:')
    )!
    expect(item).toMatchObject({ who: 'Octy', title: 'Prefers tea', detail: 'Memory to review' })
    expect(item.choices.map((choice) => choice.id)).toEqual(['accept', 'reject'])
    expect(homeAnswer(item.id, 'accept')).toEqual({
      kind: 'agent-memory',
      agentId: 'agt_1',
      entryId: ENTRY,
      expectedRevision: 2,
      decision: 'accept',
    })
    expect(homeAnswer(item.id, 'approve')).toBeUndefined()
    expect(homeApprovalOpen(item.id, undefined, [], [homeProposal()])).toEqual({
      kind: 'channel',
      channelId: 'ch_9',
    })
    expect(homeApprovalOpen(item.id, undefined, [], [])).toEqual({ kind: 'tasks' })
  })

  test('text this device cannot read is only ever rejected', () => {
    const item = homeData({ agentMemories: [homeProposal(true)] }).approvals!.find((approval) =>
      approval.id.startsWith('agent-memory:')
    )!
    expect(item.title).toBe('Memory to review')
    expect(item.choices.map((choice) => choice.id)).toEqual(['reject'])
  })
})
