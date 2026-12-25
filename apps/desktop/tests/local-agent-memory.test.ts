// An agent's memory on this machine (#440): a fact the agent proposes waits for the person's
// review and is never memory before it; reject leaves nothing; a stale or wrong-agent review
// changes nothing; Reset clears one agent's memory and no other's; review and facts survive a
// restart; each fact says where it came from, or that its source no longer opens.
import { Database } from 'bun:sqlite'
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  generateContentKey,
  importContentKey,
  sealContent,
} from '@adea-ai/runtime-gateway-protocol/content-key'

import {
  agentMemoryPromptSource,
  agentMemorySource,
  decideAgentMemoryReview,
} from '../shell/src/local-agent/agent-memory'
import { createLocalAgent } from '../shell/src/local-agent/service'
import { openLocalAgentStore } from '../shell/src/local-agent/store'
import { recordLocalLeadJobTasks } from '../shell/src/local-agent/tasks'
import { derivePiDeviceIdentity } from '../shell/src/pi-device/identity'
import { deriveLocalPiDevicePairing } from '../shell/src/pi-device/local-pairing'

type LocalAgentHost = ReturnType<Parameters<typeof createLocalAgent>[0]['host']>

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const WORKSPACE = 'wrk_personal'
const base = `/v1/workspaces/${WORKSPACE}`
const identity = derivePiDeviceIdentity(Buffer.alloc(32, 9))
const pairing = deriveLocalPiDevicePairing(Buffer.alloc(32, 9), identity)

function open(file: string, host?: LocalAgentHost) {
  const store = openLocalAgentStore(file)
  const local = createLocalAgent({
    store,
    scope: () => ({ identity, pairing }),
    host: () => host,
  })
  const call = async (
    method: string,
    path: string,
    body?: unknown,
    headers?: Record<string, string>
  ) => {
    const result = await local.request({
      method,
      path: `${base}${path}`,
      ...(headers ? { headers } : {}),
      ...(body === undefined ? {} : { body }),
    })
    if (!result.handled) throw new Error(`unhandled ${method} ${path}`)
    return result as { handled: true; status: number; body: any }
  }
  return { store, local, call }
}

function setup(host?: LocalAgentHost) {
  const dir = mkdtempSync(join(tmpdir(), 'local-agent-memory-'))
  dirs.push(dir)
  const path = join(dir, 'memory.sqlite')
  return { path, ...open(path, host) }
}

type Context = ReturnType<typeof setup>

/** A direct chat with an agent, and one turn in it the agent can propose a fact from. */
async function chatTurn(context: Context, agentId: string, title?: string) {
  const channel = (
    await context.call(
      'POST',
      '/channels',
      { kind: 'direct_agent', agentId, ...(title ? { title } : {}) },
      { 'Idempotency-Key': crypto.randomUUID() }
    )
  ).body.channel
  const intentId = crypto.randomUUID()
  context.store.insertLeadTurn({
    intentId,
    channelId: channel.id,
    messageId: crypto.randomUUID(),
    status: {},
    requested: null,
    admittedAt: new Date().toISOString(),
  })
  return { channel, intentId }
}

const memoryOf = async (context: Context, agentId: string) =>
  (await context.call('GET', `/agents/${agentId}/memory`)).body as {
    memory: any[]
    proposals: any[]
  }

describe("an agent's memory review", () => {
  test('a proposal is never memory until the person saves it, and reject leaves nothing', async () => {
    const context = setup()
    const octy = (await context.call('GET', '/agents/lead')).body.lead
    const { intentId } = await chatTurn(context, octy.id)
    const proposed = await context.local.proposeAgentMemory({
      intentId,
      text: 'Design reviews are on Fridays',
      key: 'p1',
    })
    expect(proposed.status).toBe(201)
    // The same proposal retried is proposed once.
    await context.local.proposeAgentMemory({
      intentId,
      text: 'Design reviews are on Fridays',
      key: 'p1',
    })
    // Two reads of the finished turn file its proposals at once.
    const twice = await Promise.all(
      [1, 2].map(() =>
        context.local.proposeAgentMemory({ intentId, text: 'Prefers tabs', key: 'p2' })
      )
    )
    expect(twice.map(({ status }) => status).toSorted()).toEqual([200, 201])
    const view = await memoryOf(context, octy.id)
    expect(view.memory).toEqual([])
    // Proposals can share a creation timestamp and then sort by ID.
    expect(view.proposals.map((entry) => entry.text).toSorted()).toEqual([
      'Design reviews are on Fridays',
      'Prefers tabs',
    ])
    const fridays = view.proposals.find((entry) => entry.text === 'Design reviews are on Fridays')!
    const tabs = view.proposals.find((entry) => entry.text === 'Prefers tabs')!
    expect(fridays).toMatchObject({
      status: 'pending',
      revision: 1,
      source: { kind: 'conversation', available: true },
    })
    expect(context.store.agentMemory(octy.id, 'active')).toEqual([])

    const rejected = await context.call('POST', `/agents/${octy.id}/memory/${tabs.id}/review`, {
      decision: 'reject',
      expectedRevision: 1,
    })
    expect(rejected.status).toBe(200)
    expect(rejected.body.memory).toEqual([])
    expect(rejected.body.proposals.map((entry: any) => entry.id)).toEqual([fridays.id])
    // Nothing of a rejected proposal is kept, and it cannot be saved afterwards.
    expect(context.store.agentMemoryEntry(tabs.id)).toBeUndefined()
    const late = await context.call('POST', `/agents/${octy.id}/memory/${tabs.id}/review`, {
      decision: 'accept',
      expectedRevision: 1,
    })
    expect(late.status).toBe(404)
    expect((await memoryOf(context, octy.id)).memory).toEqual([])
  })

  test('a proposal from a Pi Roam chat waits for the same review and is filed once', async () => {
    const context = setup()
    const octy = (await context.call('GET', '/agents/lead')).body.lead
    const { roamMemory } = context.local
    const proposal = { chatId: 'roam-chat', text: 'Prefers green tea', key: 'k1' }
    expect(await roamMemory.propose(proposal)).toEqual({ status: 201 })
    expect(await roamMemory.propose(proposal)).toEqual({ status: 200 })
    const { memory, proposals } = await memoryOf(context, octy.id)
    expect(memory).toEqual([])
    expect(proposals).toHaveLength(1)
    expect(proposals[0].source).toEqual({ kind: 'conversation', available: false })
    expect(await roamMemory.recall()).toEqual([])
    await context.call('POST', `/agents/${octy.id}/memory/${proposals[0].id}/review`, {
      decision: 'accept',
      expectedRevision: 1,
    })
    expect(await roamMemory.recall()).toEqual([expect.stringContaining('Prefers green tea')])
    expect((await roamMemory.propose({ ...proposal, text: '', key: 'k2' })).status).toBe(400)
  })

  test('save applies the reviewed revision once, as edited; a stale review changes nothing', async () => {
    const context = setup()
    const octy = (await context.call('GET', '/agents/lead')).body.lead
    const { intentId } = await chatTurn(context, octy.id)
    await context.local.proposeAgentMemory({ intentId, text: 'Reviews on Friday' })
    const [proposal] = (await memoryOf(context, octy.id)).proposals
    const stale = await context.call('POST', `/agents/${octy.id}/memory/${proposal.id}/review`, {
      decision: 'accept',
      expectedRevision: 7,
    })
    expect(stale).toMatchObject({ status: 409, body: { code: 'memory_stale_revision' } })
    expect((await memoryOf(context, octy.id)).memory).toEqual([])

    const saved = await context.call('POST', `/agents/${octy.id}/memory/${proposal.id}/review`, {
      decision: 'accept',
      expectedRevision: 1,
      text: 'Design reviews are on Fridays at 2 PM',
    })
    expect(saved.status).toBe(200)
    expect(saved.body.proposals).toEqual([])
    expect(saved.body.memory).toEqual([
      expect.objectContaining({
        id: proposal.id,
        text: 'Design reviews are on Fridays at 2 PM',
        status: 'active',
        revision: 2,
        source: expect.objectContaining({ kind: 'conversation', available: true }),
      }),
    ])
    // Reviewed once: a second save is refused and changes nothing.
    const again = await context.call('POST', `/agents/${octy.id}/memory/${proposal.id}/review`, {
      decision: 'accept',
      expectedRevision: 2,
      text: 'Something else',
    })
    expect(again).toMatchObject({ status: 409, body: { code: 'memory_invalid_state' } })
    // A manual edit is at the revision shown, too.
    const staleEdit = await context.call('PATCH', `/agents/${octy.id}/memory/${proposal.id}`, {
      text: 'Old view',
      expectedRevision: 1,
    })
    expect(staleEdit.status).toBe(409)
    const edited = await context.call('PATCH', `/agents/${octy.id}/memory/${proposal.id}`, {
      text: 'Design reviews are on Fridays',
      expectedRevision: 2,
    })
    expect(edited.body.memory[0]).toMatchObject({
      text: 'Design reviews are on Fridays',
      revision: 3,
    })
  })

  test("a fact proposed in a task's conversation names the task", async () => {
    const context = setup()
    const octy = (await context.call('GET', '/agents/lead')).body.lead
    const { channel, intentId } = await chatTurn(context, octy.id)
    const task = (
      await context.call(
        'POST',
        '/tasks',
        { title: 'Review the Octy mobile wireframes', objective: 'Leave comments.' },
        { 'idempotency-key': 't1' }
      )
    ).body.task
    const linked = await context.call(
      'POST',
      `/tasks/${task.id}/conversation`,
      { channelId: channel.id },
      { 'if-match': String(task.version) }
    )
    expect(linked.status).toBe(200)
    await context.local.proposeAgentMemory({ intentId, text: 'Wireframes live in Figma' })
    const [proposal] = (await memoryOf(context, octy.id)).proposals
    expect(proposal.source).toEqual({
      kind: 'task',
      available: true,
      taskId: task.id,
      title: 'Review the Octy mobile wireframes',
    })
  })
})

test('a fact proposed in a chat that spun off a job names the chat, not the job', async () => {
  const context = setup()
  const octy = (await context.call('GET', '/agents/lead')).body.lead
  const { channel, intentId } = await chatTurn(context, octy.id, 'Plan the trip')
  recordLocalLeadJobTasks(
    context.store,
    { workspaceId: WORKSPACE, userId: 'me', now: () => '2026-12-19T00:00:00.000Z' },
    { intentId, channelId: channel.id, messageId: 'm' },
    [
      {
        delegationId: `dlg_${'0'.repeat(26)}`,
        childExecutionId: 'exe',
        role: 'researcher',
        state: 'running',
      },
    ]
  )
  await context.local.proposeAgentMemory({ intentId, text: 'Prefers trains' })
  const [proposal] = (await memoryOf(context, octy.id)).proposals
  expect(proposal.source).toEqual({
    kind: 'conversation',
    available: true,
    channelId: channel.id,
    title: 'Plan the trip',
  })
})

describe("the lead's proposals from its host", () => {
  /** The host's status answer for a finished turn, with its proposals sealed beside it. */
  const completed = async (
    context: Context,
    intentId: string,
    proposals: readonly { key: string; text: string; callId: string }[],
    answer?: string
  ) => {
    const turn = context.store.leadTurn(intentId)!
    const output = answer && {
      sealed: await context.local.content.sealField(turn.messageId, 'answer', answer),
    }
    const memoryProposals = await context.local.content.sealField(
      turn.messageId,
      'memory-proposals',
      JSON.stringify(proposals)
    )
    const body = {
      data: {
        intentId,
        dispatchId: 'dsp-1',
        state: 'completed',
        status: {
          state: 'completed',
          result: { outcome: 'completed', ...(output ? { output } : {}) },
        },
        memoryProposals,
      },
    }
    return context.call('POST', `/lead-turns/${intentId}/relay/status`, {
      answers: [
        {
          operation: 'pi-durable.lead.status',
          plaintext: Buffer.from(JSON.stringify({ status: 200, body })).toString('base64url'),
          result: { targetDeviceId: 'dev' },
        },
      ],
    })
  }

  test("a finished turn's proposals wait for review once, and a rejected one never returns", async () => {
    const context = setup()
    const octy = (await context.call('GET', '/agents/lead')).body.lead
    const { intentId } = await chatTurn(context, octy.id)
    const proposals = [
      { key: 'pi-memory-1', text: 'Ships on Thursdays', callId: 'call-1' },
      { key: 'pi-memory-2', text: 'Prefers short answers', callId: 'call-2' },
    ]
    expect((await completed(context, intentId, proposals)).status).toBe(200)
    const view = await memoryOf(context, octy.id)
    expect(view.memory).toEqual([])
    // Filed in the same instant, so their order is not asserted.
    expect(view.proposals.map((entry) => entry.text).toSorted()).toEqual([
      'Prefers short answers',
      'Ships on Thursdays',
    ])
    expect(view.proposals[0]).toMatchObject({
      status: 'pending',
      source: { kind: 'conversation', available: true },
    })
    // Pending proposals are never given to a turn.
    expect(context.store.agentMemory(octy.id, 'active')).toEqual([])

    const shorter = view.proposals.find((entry) => entry.text === 'Prefers short answers')!
    await context.call('POST', `/agents/${octy.id}/memory/${shorter.id}/review`, {
      decision: 'reject',
      expectedRevision: 1,
    })
    // A later read of the finished turn files nothing again.
    await completed(context, intentId, proposals)
    expect((await memoryOf(context, octy.id)).proposals.map((entry) => entry.text)).toEqual([
      'Ships on Thursdays',
    ])
  })

  /** Makes every new row of `table` fail, as a full disk does, until the answer is called. */
  const failing = (context: Context, table: 'messages' | 'agent_memory') => {
    const db = new Database(context.path)
    db.exec(`CREATE TRIGGER full BEFORE INSERT ON ${table} BEGIN SELECT RAISE(FAIL, 'full'); END`)
    return () => {
      db.exec('DROP TRIGGER full')
      db.close()
    }
  }

  test('an answer or a proposal that could not be written is written by the next read', async () => {
    const proposals = [{ key: 'pi-memory-1', text: 'Ships on Thursdays', callId: 'call-1' }]
    for (const table of ['messages', 'agent_memory'] as const) {
      const context = setup()
      const octy = (await context.call('GET', '/agents/lead')).body.lead
      const { channel, intentId } = await chatTurn(context, octy.id)
      const room = failing(context, table)
      await completed(context, intentId, proposals, 'The answer').catch(() => undefined)
      // A proposal that finds no room never keeps its turn open; the answer does.
      expect(context.store.leadTurn(intentId)!.status.state === 'completed').toBe(
        table === 'agent_memory'
      )
      room()
      await completed(context, intentId, proposals, 'The answer')
      const answer = context.store.messageByKey(channel.id, `answer:${intentId}`)
      expect(answer).toBeDefined()
      expect(context.store.leadTurn(intentId)!.status).toMatchObject({
        state: 'completed',
        availability: 'available',
        publishedMessageId: answer!.id,
      })
      expect((await memoryOf(context, octy.id)).proposals.map((entry) => entry.text)).toEqual([
        'Ships on Thursdays',
      ])
    }
  })

  test('reads of one finished turn at once publish its answer and file its proposals once', async () => {
    // Signed in: the host's seals open with the account's key and are sealed again for this machine.
    const account = 'wrk_account'
    const key = await importContentKey(1, (await generateContentKey(1)).raw)
    const context = setup({
      hostOrigin: 'http://127.0.0.1:9',
      ready: () => false,
      pairing: { ...pairing, controlPlaneWorkspaceId: account },
      identity,
      signedIn: { sessionId: 'session-1', contentKeys: async () => [key] },
    })
    const octy = (await context.call('GET', '/agents/lead')).body.lead
    const { channel, intentId } = await chatTurn(context, octy.id)
    const { messageId } = context.store.leadTurn(intentId)!
    const seal = (field: string, text: string) =>
      sealContent(key, { workspaceId: account, messageId, field }, text)
    const proposals = [{ key: 'pi-memory-1', text: 'Ships on Thursdays', callId: 'call-1' }]
    const data = {
      state: 'completed',
      status: {
        state: 'completed',
        result: { outcome: 'completed', output: { sealed: await seal('answer', 'The answer') } },
      },
      memoryProposals: await seal('memory-proposals', JSON.stringify(proposals)),
    }
    const answers = [
      {
        operation: 'pi-durable.lead.status',
        plaintext: Buffer.from(JSON.stringify({ status: 200, body: { data } })).toString(
          'base64url'
        ),
        result: { targetDeviceId: 'dev' },
      },
    ]
    const read = () => context.call('POST', `/lead-turns/${intentId}/relay/status`, { answers })
    const reads = await Promise.all([read(), read(), read()])
    const answer = context.store.messageByKey(channel.id, `answer:${intentId}`)
    for (const { status, body } of reads) {
      expect(status).toBe(200)
      expect(body.leadTurn).toMatchObject({
        availability: 'available',
        publishedMessageId: answer!.id,
      })
    }
    expect(context.store.leadTurn(intentId)!.status).toMatchObject({
      availability: 'available',
      publishedMessageId: answer!.id,
    })
    expect((await memoryOf(context, octy.id)).proposals).toHaveLength(1)
  })

  test('proposals the app could not file yet are filed on the next read, once each', async () => {
    const context = setup()
    const octy = (await context.call('GET', '/agents/lead')).body.lead
    const { intentId } = await chatTurn(context, octy.id)
    const proposals = [
      { key: 'pi-memory-1', text: 'Ships on Thursdays', callId: 'call-1' },
      { key: 'pi-memory-2', text: 'Prefers short answers', callId: 'call-2' },
    ]
    // Stopped after the first one was written, as a kill or a full disk would.
    const insert = context.store.insertAgentMemory
    let writes = 0
    context.store.insertAgentMemory = (entry) => {
      if (++writes === 2) throw new Error('disk full')
      return insert(entry)
    }
    // It never keeps the turn itself from completing.
    expect((await completed(context, intentId, proposals)).status).toBe(200)
    expect(context.store.leadTurn(intentId)!.status).toMatchObject({ state: 'completed' })
    for (let read = 0; read < 2; read += 1)
      expect(
        (await memoryOf(context, octy.id)).proposals.map((entry) => entry.text).toSorted()
      ).toEqual(['Prefers short answers', 'Ships on Thursdays'])
  })

  test('a turn reads completed only once its proposals are filed', async () => {
    const context = setup()
    const octy = (await context.call('GET', '/agents/lead')).body.lead
    const { intentId } = await chatTurn(context, octy.id)
    const save = context.store.saveLeadTurnStatus
    let filedBefore = -1
    context.store.saveLeadTurnStatus = (id, status) => {
      if (status.state === 'completed') filedBefore = context.store.agentMemoryCount(octy.id)
      return save(id, status)
    }
    await completed(context, intentId, [{ key: 'k', text: 'Ships on Thursdays', callId: 'c' }])
    expect(filedBefore).toBe(1)
  })

  test('two reads of a finished turn at once file its proposal once, and both answer', async () => {
    const context = setup()
    const octy = (await context.call('GET', '/agents/lead')).body.lead
    const { intentId } = await chatTurn(context, octy.id)
    const proposals = [{ key: 'k', text: 'Ships on Thursdays', callId: 'c' }]
    const answers = await Promise.all([
      completed(context, intentId, proposals),
      completed(context, intentId, proposals),
    ])
    expect(answers.map((answer) => answer.status)).toEqual([200, 200])
    expect((await memoryOf(context, octy.id)).proposals).toHaveLength(1)
  })

  test("a turn's proposals are its own agent's, and a list that does not open files nothing", async () => {
    const context = setup()
    const octy = (await context.call('GET', '/agents/lead')).body.lead
    const ada = (
      await context.call(
        'POST',
        '/agents',
        { name: 'Ada', roleSummary: 'Research' },
        { 'Idempotency-Key': crypto.randomUUID() }
      )
    ).body.agent
    const { intentId } = await chatTurn(context, ada.id)
    await completed(context, intentId, [{ key: 'k', text: 'Reads papers on Mondays', callId: 'c' }])
    expect((await memoryOf(context, ada.id)).proposals.map((entry) => entry.text)).toEqual([
      'Reads papers on Mondays',
    ])
    expect((await memoryOf(context, octy.id)).proposals).toEqual([])

    const other = await chatTurn(context, octy.id)
    const misbound = await context.local.content.sealField(
      intentId,
      'memory-proposals',
      JSON.stringify([{ key: 'x', text: 'Never filed', callId: 'c' }])
    )
    const body = {
      data: {
        state: 'completed',
        status: { state: 'completed', result: { outcome: 'completed' } },
        memoryProposals: misbound,
      },
    }
    await context.call('POST', `/lead-turns/${other.intentId}/relay/status`, {
      answers: [
        {
          operation: 'pi-durable.lead.status',
          plaintext: Buffer.from(JSON.stringify({ status: 200, body })).toString('base64url'),
          result: { targetDeviceId: 'dev' },
        },
      ],
    })
    expect((await memoryOf(context, octy.id)).proposals).toEqual([])
  })
})

describe("an agent's memory stays its own", () => {
  test("no agent sees, reviews or forgets another's memory, and Reset clears one agent only", async () => {
    const context = setup()
    const octy = (await context.call('GET', '/agents/lead')).body.lead
    const researcher = (await context.call('POST', '/agents', { name: 'Researcher' })).body.agent
    const octyChat = await chatTurn(context, octy.id)
    const researcherChat = await chatTurn(context, researcher.id)
    await context.call(
      'POST',
      `/agents/${octy.id}/memory`,
      { text: 'Prefers short replies' },
      { 'Idempotency-Key': 'o1' }
    )
    await context.call(
      'POST',
      `/agents/${researcher.id}/memory`,
      { text: 'Cites primary sources' },
      { 'Idempotency-Key': 'r1' }
    )
    await context.local.proposeAgentMemory({ intentId: octyChat.intentId, text: 'Octy only' })
    await context.local.proposeAgentMemory({
      intentId: researcherChat.intentId,
      text: 'Researcher only',
    })

    const octyView = await memoryOf(context, octy.id)
    const researcherView = await memoryOf(context, researcher.id)
    expect(octyView.memory.map((entry) => entry.text)).toEqual(['Prefers short replies'])
    expect(octyView.memory[0].source).toEqual({ kind: 'user', available: true })
    expect(octyView.proposals.map((entry) => entry.text)).toEqual(['Octy only'])
    expect(researcherView.memory.map((entry) => entry.text)).toEqual(['Cites primary sources'])
    expect(researcherView.proposals.map((entry) => entry.text)).toEqual(['Researcher only'])

    // Octy's proposal and fact cannot be reached through the Researcher.
    const [octyProposal] = octyView.proposals
    const [octyFact] = octyView.memory
    const wrongReview = await context.call(
      'POST',
      `/agents/${researcher.id}/memory/${octyProposal.id}/review`,
      { decision: 'accept', expectedRevision: 1 }
    )
    expect(wrongReview.status).toBe(404)
    expect(
      (await context.call('DELETE', `/agents/${researcher.id}/memory/${octyFact.id}`)).status
    ).toBe(404)
    expect(
      (
        await context.call('PATCH', `/agents/${researcher.id}/memory/${octyFact.id}`, {
          text: 'Hijacked',
          expectedRevision: 1,
        })
      ).status
    ).toBe(404)
    expect(await memoryOf(context, octy.id)).toEqual(octyView)

    // Reset names its scope, and clears Octy's facts and proposals only.
    expect((await context.call('POST', `/agents/${octy.id}/memory/reset`, {})).status).toBe(400)
    const reset = await context.call('POST', `/agents/${octy.id}/memory/reset`, {
      scope: 'agent',
    })
    expect(reset.body).toEqual({ memory: [], proposals: [], forgotten: 2 })
    expect(context.store.agentMemory(octy.id)).toEqual([])
    expect(await memoryOf(context, researcher.id)).toEqual(researcherView)
  })

  test('a proposal for a turn this machine does not have is refused', async () => {
    const context = setup()
    const result = await context.local.proposeAgentMemory({
      intentId: crypto.randomUUID(),
      text: 'Nobody asked',
    })
    expect(result.status).toBe(404)
  })

  test('review and facts survive a restart', async () => {
    const context = setup()
    const octy = (await context.call('GET', '/agents/lead')).body.lead
    const { intentId } = await chatTurn(context, octy.id)
    await context.call(
      'POST',
      `/agents/${octy.id}/memory`,
      { text: 'Lives in Puerto Rico' },
      { 'Idempotency-Key': 'k' }
    )
    await context.local.proposeAgentMemory({ intentId, text: 'Ships daily at 4 AM' })
    const before = await memoryOf(context, octy.id)
    const reopened = open(context.path)
    const after = (await reopened.call('GET', `/agents/${octy.id}/memory`)).body
    expect(after).toEqual(before)
    const saved = await reopened.call(
      'POST',
      `/agents/${octy.id}/memory/${before.proposals[0].id}/review`,
      { decision: 'accept', expectedRevision: 1 }
    )
    expect(saved.body.memory.map((entry: any) => entry.text).toSorted()).toEqual([
      'Lives in Puerto Rico',
      'Ships daily at 4 AM',
    ])
  })
})

describe('memory provenance', () => {
  const lookup = {
    channelTitle: () => undefined,
    messageOpens: () => false,
    taskTitle: () => undefined,
  }
  test('a source that no longer opens keeps no pointer and no title', () => {
    for (const sourceKind of ['message', 'conversation', 'task'] as const) {
      const source = agentMemorySource(
        {
          sourceKind,
          sourceMessageId: 'm1',
          sourceChannelId: 'c1',
          sourceTaskId: 't1',
        },
        lookup
      )
      expect(source).toEqual({ kind: sourceKind, available: false })
      expect(agentMemoryPromptSource(source, '2026-12-02T10:00:00.000Z')).toBe(
        'source no longer available, 2026-12-02'
      )
    }
  })

  test('the agent is told where each fact came from', () => {
    expect(
      agentMemoryPromptSource({ kind: 'user', available: true }, '2026-12-12T00:00:00.000Z')
    ).toBe('the person told you, 2026-12-12')
    expect(
      agentMemoryPromptSource(
        { kind: 'task', available: true, taskId: 't', title: 'Ship it' },
        '2026-12-12T00:00:00.000Z'
      )
    ).toBe('from the task "Ship it", approved by the person, 2026-12-12')
  })

  test('a review must be for a pending proposal of this agent at the revision shown', () => {
    const entry = { agentId: 'a', status: 'pending' as const, revision: 1 }
    const decide = (overrides: Record<string, unknown>) =>
      decideAgentMemoryReview({
        entry,
        agentId: 'a',
        decision: 'accept',
        expectedRevision: 1,
        ...overrides,
      })
    expect(decide({})).toEqual({ allowed: true, action: 'accept' })
    expect(decide({ agentId: 'b' })).toMatchObject({ allowed: false, reason: 'not_found' })
    expect(decide({ expectedRevision: 2 })).toMatchObject({ reason: 'memory_stale_revision' })
    expect(decide({ decision: 'maybe' })).toMatchObject({ reason: 'invalid_request' })
    expect(decide({ entry: { ...entry, status: 'active' } })).toMatchObject({
      reason: 'memory_invalid_state',
    })
  })
})
