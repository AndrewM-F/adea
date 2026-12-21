import { expect, test } from 'bun:test'
import { AgentHqApiClient, MachineNotConnectedError } from '../../src/index'
import { memoryProposalsOf, memoryProposalsSeal } from '../../src/relay-lead-turn'

const seal = (recordId: string, field: string, text: string) => ({
  workspaceId: 'wsp',
  messageId: recordId,
  field,
  ckv: 1,
  nonce: 'n'.repeat(16),
  ciphertext: Buffer.from(text).toString('base64url'),
})
/** A content key whose seals are readable, so the test sees what was sealed. */
const content = {
  sealRecord: async (recordId: string, field: string, text: string) => seal(recordId, field, text),
  openField: async (messageId: string, field: string, body: { ciphertext: string }) => {
    if (field !== 'agent-memory' || !messageId) throw new Error('binding')
    return Buffer.from(body.ciphertext, 'base64url').toString()
  },
} as unknown as Parameters<AgentHqApiClient['useMachineContent']>[1]

const stored = (id: string, text: string, status: 'active' | 'pending', extra = {}) => ({
  id,
  agentId: 'agent',
  textSealed: seal(id, 'agent-memory', text),
  status,
  revision: 1,
  createdAt: '2026-12-21T00:00:00.000Z',
  updatedAt: '2026-12-21T00:00:00.000Z',
  source: { kind: 'conversation', available: true, channelId: 'chat', title: 'Plans' },
  ...extra,
})

test('a signed-in workspace keeps memory sealed: Adea gets no text, and this session opens it', async () => {
  const sent: { path: string; method: string; body: Record<string, unknown> | undefined }[] = []
  const client = new AgentHqApiClient({
    baseUrl: 'https://adea.test/api',
    fetchImpl: async (input, init) => {
      const body = init?.body ? JSON.parse(String(init.body)) : undefined
      sent.push({ path: String(input), method: init?.method ?? 'GET', body })
      if (String(input).endsWith('/memory') && init?.method === 'POST' && body?.proposals)
        return Response.json({ filed: body.proposals.length })
      return Response.json({
        memory: [stored('f1', 'Prefers short answers', 'active')],
        proposals: [
          stored('p1', 'Works on Adea', 'pending'),
          // A seal bound to another row never opens as this one.
          { ...stored('p2', 'x', 'pending'), textSealed: seal('other', 'agent-memory', 'x') },
        ],
      })
    },
  })
  client.useMachineContent('one', content)
  const view = await client.listAgentMemory('one', 'agent')
  expect(view.memory.map((entry) => entry.text)).toEqual(['Prefers short answers'])
  expect(view.proposals!.map((entry) => [entry.text, entry.unreadable ?? false])).toEqual([
    ['Works on Adea', false],
    ['', true],
  ])
  expect(view.memory[0]).not.toHaveProperty('textSealed')

  await client.saveAgentMemory('one', 'agent', { text: 'canary fact' }, 'key-1')
  const save = sent.at(-1)!
  expect(JSON.stringify(save.body)).not.toContain('canary fact')
  expect(save.body!.textSealed).toEqual(
    seal(save.body!.id as string, 'agent-memory', 'canary fact')
  )

  await client.reviewAgentMemory('one', 'agent', 'p1', {
    decision: 'accept',
    expectedRevision: 1,
    text: 'canary edit',
  })
  const review = sent.at(-1)!
  expect(review.path).toEndWith('/agents/agent/memory/p1/review')
  expect(review.body).toEqual({
    decision: 'accept',
    expectedRevision: 1,
    textSealed: seal('p1', 'agent-memory', 'canary edit'),
  })
  await client.reviewAgentMemory('one', 'agent', 'p1', { decision: 'reject', expectedRevision: 2 })
  expect(sent.at(-1)!.body).toEqual({ decision: 'reject', expectedRevision: 2 })

  await client.editAgentMemory('one', 'agent', 'f1', { text: 'canary change', expectedRevision: 1 })
  expect(sent.at(-1)!.body).toEqual({
    textSealed: seal('f1', 'agent-memory', 'canary change'),
    expectedRevision: 1,
  })

  const filed = await client.proposeAgentMemory('one', 'agent', 'intent', [
    { key: 'call-1', text: 'canary proposal' },
  ])
  expect(filed).toBe(1)
  const proposal = sent.at(-1)!.body as { intentId: string; proposals: { id: string }[] }
  expect(proposal.intentId).toBe('intent')
  expect(JSON.stringify(proposal)).not.toContain('canary proposal')

  // Without this session's content key nothing is sent: Adea never takes a fact's text.
  const before = sent.length
  await expect(
    client.saveAgentMemory('two', 'agent', { text: 'hi' }, 'key-2')
  ).rejects.toBeInstanceOf(MachineNotConnectedError)
  expect(sent).toHaveLength(before)
  // Read without a key, every fact says it cannot be read here.
  const unread = await client.listAgentMemory('two', 'agent')
  expect(unread.memory[0]).toMatchObject({ text: '', unreadable: true })
})

test('a status read carries a turn’s proposals sealed, and only well-formed ones are filed', () => {
  expect(memoryProposalsSeal({ memoryProposals: { ckv: 1, nonce: 'n', ciphertext: 'c' } })).toEqual(
    { ckv: 1, nonce: 'n', ciphertext: 'c' }
  )
  expect(memoryProposalsSeal({ memoryProposals: { ckv: 0, nonce: 'n', ciphertext: 'c' } })).toBe(
    undefined
  )
  expect(memoryProposalsSeal({})).toBeUndefined()
  expect(
    memoryProposalsOf(
      JSON.stringify([
        { key: 'a', text: ' Likes tea ', callId: 'c' },
        { key: 'b', text: '   ' },
        { key: 'has space', text: 'x' },
        { key: 'c', text: 'x'.repeat(2001) },
        'junk',
      ])
    )
  ).toEqual([{ key: 'a', text: 'Likes tea' }])
  expect(memoryProposalsOf('not json')).toEqual([])
})
