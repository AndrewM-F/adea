// #388: a group conversation on this machine with several agents (Octy, a named Pi agent and a
// Grok Bot that lives with its provider). Only the agents a person's message addresses run, one
// turn each, attributed to that agent and replying to the message. The Pi host is a fake session;
// the relay and the Grok routine are fakes that keep what the real ones keep.
import { Database } from 'bun:sqlite'
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { sealExternalAgentReply, sha256Hex } from '@adea-ai/api-client/external-agents'
import { type RelayLeadAnswer, RelayLeadError } from '@adea-ai/api-client/relay-lead'

import type { ExternalAgentCloud } from '../shell/src/local-agent/external-agents'
import { createLocalAgent } from '../shell/src/local-agent/service'
import { openLocalAgentStore } from '../shell/src/local-agent/store'
import { derivePiDeviceIdentity } from '../shell/src/pi-device/identity'
import { deriveLocalPiDevicePairing } from '../shell/src/pi-device/local-pairing'

const dirs: string[] = []
const stops: (() => void)[] = []
afterEach(() => {
  for (const stop of stops.splice(0)) stop()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const WORKSPACE = 'wrk_personal'
const base = `/v1/workspaces/${WORKSPACE}`
const CONNECTION = '0f3f6f8e-6a8c-4a51-9d55-2d1f4b7c9a10'
const WEBHOOK = 'https://grok.test/routines/abc/webhook'

/** Adea's relay as far as the device sees it: claim hashes and sealed replies. */
function fakeRelay() {
  const relay = {
    recipientKey: '',
    deliveries: new Map<string, { key: string; claimDigest: string; conversationRef: string }>(),
    replies: [] as unknown[],
  }
  const cloud: ExternalAgentCloud = async (method, path, body) => {
    const input = (body ?? {}) as Record<string, any>
    const prefix = `/api/v1/account/external-agents/${CONNECTION}`
    if (method === 'POST' && path === '/api/v1/account/external-agents') {
      relay.recipientKey = input.recipientKey
      return {
        status: 201,
        body: {
          connection: { id: CONNECTION, provider: input.provider, state: 'pending' },
          token: `xat_${'t'.repeat(43)}`,
          mcpUrl: 'https://adea.test/api/mcp/external-agents',
        },
      }
    }
    if (method === 'POST' && path === `${prefix}/deliveries`) {
      relay.deliveries.set(input.deliveryKey, {
        key: input.deliveryKey,
        claimDigest: input.claimDigest,
        conversationRef: input.conversationRef,
      })
      return { status: 200, body: { delivery: {} } }
    }
    if (method === 'POST' && path.startsWith(`${prefix}/deliveries/`))
      return { status: 200, body: { delivery: {} } }
    if (method === 'GET' && path === `${prefix}/replies`)
      return { status: 200, body: { replies: relay.replies } }
    if (method === 'POST' && path === `${prefix}/replies/ack`) {
      relay.replies = relay.replies.filter(
        (reply) => !input.replyIds.includes((reply as { id: string }).id)
      )
      return { status: 200, body: {} }
    }
    return { status: 404, body: {} }
  }
  async function answer(claim: string, text: string, replyId: string) {
    const digest = await sha256Hex(claim)
    const delivery = [...relay.deliveries.values()].find((entry) => entry.claimDigest === digest)!
    relay.replies.push({
      id: crypto.randomUUID(),
      deliveryKey: delivery.key,
      replyId,
      late: false,
      sealed: await sealExternalAgentReply({
        recipientKey: relay.recipientKey,
        connectionId: CONNECTION,
        deliveryKey: delivery.key,
        reply: {
          schemaVersion: 'external-agent-reply/v1',
          text,
          replyId,
          receivedAt: new Date().toISOString(),
        },
      }),
    })
  }
  return { relay, cloud, answer }
}

/** A host's signed answer to one relayed call, as far as this computer reads it. */
const hostAnswer = (operation: string, status: number, body: Record<string, unknown>) =>
  ({
    operation,
    result: { targetDeviceId: 'this-mac' },
    plaintext: Buffer.from(
      JSON.stringify({ status, body: status < 300 ? { data: body } : { error: body } })
    ).toString('base64url'),
  }) as unknown as RelayLeadAnswer

function setup(
  options: {
    sessions?: boolean
    unanswered?: () => boolean
    dispatch?: () => Promise<unknown>
  } = {}
) {
  const dir = mkdtempSync(join(tmpdir(), 'local-agent-groups-'))
  dirs.push(dir)
  const identity = derivePiDeviceIdentity(Buffer.alloc(32, 7))
  const pairing = deriveLocalPiDevicePairing(Buffer.alloc(32, 7), identity)
  const storeFile = join(dir, 'groups.sqlite')
  const store = openLocalAgentStore(storeFile)
  const { relay, cloud, answer } = fakeRelay()
  const received: any[] = []
  const webhook = { answer: async () => 200 }
  const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
    expect(String(url)).toBe(WEBHOOK)
    received.push(JSON.parse(String(init?.body)))
    return new Response('{}', { status: await webhook.answer() })
  }) as typeof fetch
  const secrets = new Map<string, string>()
  // The Pi host: a session that keeps each conversation (or an older one that does not), and
  // records every intent it is handed.
  const delivered: any[] = []
  const lead = {
    device: async () => {
      if (options.unanswered?.())
        throw Object.assign(new Error('RELAY_UNAVAILABLE'), { code: 'RELAY_UNAVAILABLE' })
      return { features: { leadIntentConversationSession: options.sessions !== false } }
    },
    collectPrepare: async () => null,
    deliverIntent: async (intent: unknown) => {
      delivered.push(intent)
    },
    prepare: async () => {
      throw Object.assign(new Error('not in this test'), { code: 'RELAY_UNAVAILABLE' })
    },
    funding: async () => ({ answer: hostAnswer('model-selection.funding.get', 200, {}) }),
    dispatch: async () => options.dispatch!(),
  }
  const local = createLocalAgent({
    store,
    scope: () => ({ identity, pairing }),
    host: () => undefined,
    direct: {
      chosen: () => ({ kind: 'direct', id: 'this-mac' }),
      open: async () =>
        ({
          workspaceId: pairing.controlPlaneWorkspaceId,
          principalId: pairing.relay.principalId,
          deviceId: 'this-mac',
          lead,
        }) as never,
    },
    externalAgents: {
      cloud: () => cloud,
      secrets: {
        get: (account) => secrets.get(account),
        set: (account, value) => void secrets.set(account, value),
        delete: (account) => void secrets.delete(account),
      },
      fetchImpl,
    },
  })
  stops.push(() => local.externalAgents?.stop())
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
  const settle = async () => {
    await local.externalAgents!.tick()
    await local.externalAgents!.tick()
  }
  return {
    storeFile,
    local,
    store,
    call,
    settle,
    relay,
    answer,
    received,
    webhook,
    delivered,
    pairing,
  }
}

/** Octy, a named Pi agent and a linked Grok Bot, and a group with all three. */
async function groupOfThree(context: ReturnType<typeof setup>) {
  const octy = (await context.call('GET', '/agents/lead')).body.lead
  const researcher = (
    await context.call('POST', '/agents', { name: 'Researcher', roleSummary: 'Finds sources.' })
  ).body.agent
  const grok = (
    await context.call('POST', '/external-agents', { provider: 'grok_bot', label: 'Grok Bot' })
  ).body.agent
  expect(grok.external).toMatchObject({ groups: true, sharedContext: true })
  await context.call('POST', `/external-agents/${grok.id}/webhook`, { url: WEBHOOK, key: 'k' })
  await context.settle()
  await context.answer(context.received[0]!.claim, 'pong', 'r-ping')
  await context.settle()
  context.received.length = 0
  const created = await context.call(
    'POST',
    '/channels',
    {
      kind: 'group',
      title: 'Launch plan',
      selection: {
        humans: [],
        agents: [octy, researcher, grok].map((agent) => ({
          agentId: agent.id,
          workspaceId: WORKSPACE,
        })),
      },
    },
    { 'Idempotency-Key': 'group-1' }
  )
  expect(created.status).toBe(201)
  return { octy, researcher, grok, group: created.body.channel }
}

async function post(
  context: ReturnType<typeof setup>,
  channelId: string,
  id: string,
  text: string,
  agentIds: readonly string[],
  key = id
) {
  return context.call(
    'POST',
    `/channels/${channelId}/messages`,
    {
      messageId: id,
      bodySealed: await context.local.content.seal(id, 'body', text),
      mentions: [],
      ...(agentIds.length
        ? { groupAddressRequest: { schemaVersion: 'group-address/v1', agentIds } }
        : {}),
    },
    { 'Idempotency-Key': key }
  )
}

/** Publishes a turn's answer as its host would, through the turn's own record. */
async function answerTurn(context: ReturnType<typeof setup>, intentId: string, text: string) {
  const turn = context.store.leadTurn(intentId)!
  context.store.saveLeadTurnStatus(intentId, {
    ...turn.status,
    state: 'running',
    dispatchId: `dsp-${intentId}`,
  })
  const sealed = await context.local.content.sealField(
    turn.status.messageId as string,
    'answer',
    text
  )
  const answers = [
    {
      operation: 'pi-durable.lead.status',
      plaintext: Buffer.from(
        JSON.stringify({
          status: 200,
          body: { data: { status: { state: 'completed', result: { output: { sealed } } } } },
        })
      ).toString('base64url'),
      result: { targetDeviceId: 'dev' },
    },
  ]
  return context.call('POST', `/lead-turns/${intentId}/relay/status`, { answers })
}

/** The message id an intent names to its host, which its seals are bound to. */
const promptIdOf = (intent: { messageRef: string }) => intent.messageRef.slice('message:'.length)

const messagesOf = async (context: ReturnType<typeof setup>, channelId: string) =>
  (await context.call('GET', `/channels/${channelId}/messages?limit=50`)).body.messages as any[]

describe('a group on this machine', () => {
  test('holds Octy, a named agent and a Grok Bot, and lists them as its participants', async () => {
    const context = setup()
    const { octy, researcher, grok, group } = await groupOfThree(context)
    expect(group).toMatchObject({
      kind: 'group',
      title: 'Launch plan',
      groupTurns: 'every_addressed_agent',
    })
    expect(group.agentId).toBeUndefined()
    expect(group.participants).toEqual([
      { kind: 'user', userId: expect.any(String) },
      { kind: 'agent', agentId: octy.id },
      { kind: 'agent', agentId: researcher.id },
      { kind: 'agent', agentId: grok.id },
    ])
    const listed = (await context.call('GET', '/channels')).body
    expect(listed.find((channel: any) => channel.id === group.id).participants).toHaveLength(4)
    // The external agent says it can join groups.
    const agents = (await context.call('GET', '/agents')).body
    expect(agents.find((agent: any) => agent.id === grok.id).external).toMatchObject({
      sharedContext: true,
    })
    // The same key converges on the group; a different roster under it is a conflict.
    const again = await context.call(
      'POST',
      '/channels',
      {
        kind: 'group',
        selection: {
          humans: [],
          agents: [octy, researcher, grok].map((agent) => ({
            agentId: agent.id,
            workspaceId: WORKSPACE,
          })),
        },
      },
      { 'Idempotency-Key': 'group-1' }
    )
    expect(again.status).toBe(200)
    expect(again.body.channel.id).toBe(group.id)
    const conflicting = await context.call(
      'POST',
      '/channels',
      {
        kind: 'group',
        selection: { humans: [], agents: [{ agentId: octy.id, workspaceId: WORKSPACE }] },
      },
      { 'Idempotency-Key': 'group-1' }
    )
    expect(conflicting.status).toBe(409)
  })

  test('a group made before groups ran here stays a conversation with the lead', async () => {
    const context = setup()
    const octy = (await context.call('GET', '/agents/lead')).body.lead
    const stamp = new Date().toISOString()
    context.store.insertChannel({
      id: 'legacy-group',
      kind: 'direct_agent',
      title: 'Old group',
      agentId: octy.id,
      version: 1,
      lifecycleState: 'active',
      visibility: 'participants',
      sortOrder: 0,
      createdAt: stamp,
      updatedAt: stamp,
      idempotencyKey: 'group:old',
    })
    const again = await context.call(
      'POST',
      '/channels',
      {
        kind: 'group',
        selection: { humans: [], agents: [{ agentId: octy.id, workspaceId: WORKSPACE }] },
      },
      { 'Idempotency-Key': 'old' }
    )
    expect(again.status).toBe(200)
    expect(again.body.channel).toMatchObject({ id: 'legacy-group', kind: 'direct_agent' })
  })

  test('refuses a person, an unknown agent, and a group with no agent', async () => {
    const context = setup()
    const octy = (await context.call('GET', '/agents/lead')).body.lead
    const refused = await context.call(
      'POST',
      '/channels',
      {
        kind: 'group',
        selection: {
          humans: ['usr_someone'],
          agents: [
            { agentId: octy.id, workspaceId: WORKSPACE },
            { agentId: 'agt_elsewhere', workspaceId: WORKSPACE },
          ],
        },
      },
      { 'Idempotency-Key': 'g' }
    )
    expect(refused).toMatchObject({ status: 400, body: { code: 'group_grant_rejected' } })
    expect(refused.body.rejections).toEqual([
      { participant: { kind: 'user', userId: 'usr_someone' }, reason: 'participant_cross_tenant' },
      { participant: { kind: 'agent', agentId: 'agt_elsewhere' }, reason: 'agent_unknown' },
    ])
    const empty = await context.call(
      'POST',
      '/channels',
      { kind: 'group', selection: { humans: [], agents: [] } },
      { 'Idempotency-Key': 'g2' }
    )
    expect(empty.status).toBe(400)
    expect((await context.call('GET', '/channels')).body).toEqual([])
  })

  test('a message addressing two agents starts one turn and one delivery, each answered as itself', async () => {
    const context = setup()
    const { researcher, grok, group } = await groupOfThree(context)
    const posted = await post(context, group.id, 'msg-1', 'Who should we invite?', [
      researcher.id,
      grok.id,
    ])
    expect(posted.status).toBe(201)
    expect(posted.body.message.hasGroupAddressRequest).toBe(true)
    const outcomes = posted.body.groupAddressRequest.outcomes
    expect(outcomes.map((entry: any) => [entry.agentId, entry.status])).toEqual([
      [researcher.id, 'admitted'],
      [grok.id, 'admitted'],
    ])
    // One lead turn, for the named agent only, carrying its agent; one delivery to the provider.
    const turns = context.store.messageLeadTurns('msg-1')
    expect(turns.map((turn) => turn.agentId)).toEqual([researcher.id])
    expect(turns[0]!.intentId).toMatch(/^[A-Za-z0-9._:-]{1,128}$/)
    expect(turns[0]!.intentId).not.toBe('msg-1')
    await context.settle()
    expect(context.received).toHaveLength(1)
    expect(context.received[0]).toMatchObject({ messageId: 'msg-1', text: 'Who should we invite?' })

    const listed = (await context.call('GET', `/channels/${group.id}/turns`)).body.turns
    expect(listed.map((turn: any) => [turn.agentId, turn.state])).toEqual([
      [researcher.id, 'claimed'],
      [grok.id, 'dispatching'],
    ])
    expect(listed[0].leadTurnIntentId).toBe(turns[0]!.intentId)
    expect(listed[1]).toMatchObject({ leadTurnIntentId: null, external: { delivery: 'sent' } })

    await answerTurn(context, turns[0]!.intentId, 'Invite the design team.')
    await context.answer(context.received[0]!.claim, 'And the press.', 'r-1')
    await context.settle()
    const messages = await messagesOf(context, group.id)
    const answers = messages.filter((message) => message.sender.kind === 'agent')
    expect(answers.map((message) => [message.sender.agentId, message.replyToMessageId])).toEqual([
      [researcher.id, 'msg-1'],
      [grok.id, 'msg-1'],
    ])
    expect(
      await Promise.all(answers.map((message) => context.local.content.open(message.bodySealed)))
    ).toEqual(['Invite the design team.', 'And the press.'])
    const settled = (await context.call('GET', `/channels/${group.id}/turns`)).body.turns
    expect(settled.map((turn: any) => turn.state)).toEqual(['responded', 'responded'])
    expect(settled.map((turn: any) => turn.responseMessageId)).toEqual(answers.map((m) => m.id))
    // The address request reads back for the message, in the order it named the agents.
    const request = await context.call('GET', `/channels/${group.id}/turns?requestMessageId=msg-1`)
    expect(request.body.groupAddressRequest.outcomes).toEqual(outcomes)
  })

  test('the turns behind one already read are read without the ones before it', async () => {
    const context = setup()
    const { octy, researcher, group } = await groupOfThree(context)
    for (const id of ['msg-1', 'msg-10', 'msg-2'])
      await post(context, group.id, id, 'Both of you.', [octy.id, researcher.id])
    const read = async (after?: string) =>
      (
        await context.call(
          'GET',
          `/channels/${group.id}/turns${after ? `?after=${encodeURIComponent(after)}` : ''}`
        )
      ).body
    const all = await read()
    expect(all.appendOnly).toBe(true)
    expect(all.turns).toHaveLength(6)
    // From the middle of a message, from its end, from the newest turn, and from one it has not.
    expect((await read(all.turns[0].id)).turns).toEqual(all.turns.slice(1))
    expect((await read(all.turns[3].id)).turns).toEqual(all.turns.slice(4))
    expect((await read(all.turns[5].id)).turns).toEqual([])
    expect((await read('turn:gone:agent:1')).turns).toEqual(all.turns)
  })

  test('an unaddressed message runs nobody, and an answer never starts another agent', async () => {
    const context = setup()
    const { octy, researcher, group } = await groupOfThree(context)
    const posted = await post(context, group.id, 'msg-1', 'Just thinking out loud.', [])
    expect(posted.status).toBe(201)
    expect(posted.body.groupAddressRequest).toBeUndefined()
    expect(posted.body.message.hasGroupAddressRequest).toBeUndefined()
    expect(context.store.messageLeadTurns('msg-1')).toEqual([])
    await context.settle()
    expect(context.received).toHaveLength(0)

    // Octy answers a message addressed to it, naming the researcher: nobody else runs.
    await post(context, group.id, 'msg-2', 'Octy, summarize.', [octy.id])
    const [turn] = context.store.messageLeadTurns('msg-2')
    await answerTurn(context, turn!.intentId, `@Researcher please check this.`)
    expect((await context.call('GET', `/channels/${group.id}/turns`)).body.turns).toHaveLength(1)
    expect(context.store.channelLeadTurns(group.id, 10)).toHaveLength(1)
    await context.settle()
    expect(context.received).toHaveLength(0)
    expect(researcher.id).toBeDefined()
  })

  test('@mentions address agents too; a non-participant or too many are refused', async () => {
    const context = setup()
    const { octy, researcher, group } = await groupOfThree(context)
    const outsider = (await context.call('POST', '/agents', { name: 'Outsider' })).body.agent
    const refused = await post(context, group.id, 'msg-x', 'hi', [outsider.id])
    expect(refused).toMatchObject({ status: 400, body: { code: 'agent_not_participant' } })
    expect(context.store.message('msg-x')).toBeUndefined()
    const mentioned = await context.call(
      'POST',
      `/channels/${group.id}/messages`,
      {
        messageId: 'msg-m',
        bodySealed: await context.local.content.seal('msg-m', 'body', '@Researcher look'),
        mentions: [{ kind: 'agent', agentId: researcher.id }],
        groupAddressRequest: { schemaVersion: 'group-address/v1', agentIds: [octy.id] },
      },
      { 'Idempotency-Key': 'msg-m' }
    )
    expect(mentioned.body.groupAddressRequest.outcomes.map((entry: any) => entry.agentId)).toEqual([
      octy.id,
      researcher.id,
    ])
    const many = Array.from({ length: 9 }, () => octy.id)
    // The same agent twice is one address, so nine of one agent is one turn.
    expect((await post(context, group.id, 'msg-9', 'all', many)).status).toBe(201)
    expect(context.store.messageLeadTurns('msg-9')).toHaveLength(1)
  })

  test('a retry with the same key is the same message and the same turns, never new ones', async () => {
    const context = setup()
    const { octy, grok, group } = await groupOfThree(context)
    const first = await post(context, group.id, 'msg-1', 'Plan the launch.', [octy.id, grok.id])
    const again = await post(
      context,
      group.id,
      'msg-1b',
      'Plan the launch.',
      [octy.id, grok.id],
      'msg-1'
    )
    expect(again.status).toBe(200)
    expect(again.body.message.id).toBe(first.body.message.id)
    expect(again.body.groupAddressRequest).toEqual(first.body.groupAddressRequest)
    expect(context.store.messageLeadTurns('msg-1')).toHaveLength(1)
    await context.settle()
    expect(context.received).toHaveLength(1)
    expect((await messagesOf(context, group.id)).map((message) => message.id)).toEqual(['msg-1'])
  })

  test('a message to a linked agent that could not be handed over is not kept without it', async () => {
    const context = setup()
    const { grok, group } = await groupOfThree(context)
    const direct = (
      await context.call('POST', '/channels', { kind: 'direct_agent', agentId: grok.id })
    ).body.channel
    const inGroup = () => post(context, group.id, 'msg-g', 'In the group', [grok.id])
    const alone = async () =>
      context.call(
        'POST',
        `/channels/${direct.id}/messages`,
        {
          messageId: 'msg-d',
          bodySealed: await context.local.content.seal('msg-d', 'prompt', 'On its own'),
          leadTurn: true,
        },
        { 'Idempotency-Key': 'msg-d' }
      )
    // The app stops, or the disk is full, between the message and its hand-over.
    const file = new Database(context.storeFile)
    file.exec(
      "CREATE TRIGGER full BEFORE INSERT ON external_agent_deliveries BEGIN SELECT RAISE(ABORT, 'disk full'); END"
    )
    for (const send of [inGroup, alone]) await expect(send()).rejects.toThrow('disk full')
    file.exec('DROP TRIGGER full')
    file.close()
    for (const send of [inGroup, alone]) expect((await send()).status).toBe(201)
    await context.settle()
    expect(context.received.map(({ text }) => text)).toEqual(['In the group', 'On its own'])
  })

  test('a send repeated while the first still waits on the machine is the same message', async () => {
    const context = setup()
    const { octy, group } = await groupOfThree(context)
    // The second leaves before the first is kept, once under the same message id and once anew.
    for (const [first, second] of [
      ['msg-1', 'msg-1'],
      ['msg-2', 'msg-2b'],
    ] as const) {
      const groupAddressRequest = { schemaVersion: 'group-address/v1', agentIds: [octy.id] }
      const seal = (id: string) => context.local.content.seal(id, 'body', 'Plan the launch.')
      const sends = [
        { messageId: first, bodySealed: await seal(first), groupAddressRequest },
        { messageId: second, bodySealed: await seal(second), groupAddressRequest },
      ]
      const answers = await Promise.all(
        sends.map((body) =>
          context.call('POST', `/channels/${group.id}/messages`, body, { 'Idempotency-Key': first })
        )
      )
      expect(answers.map((answer) => answer.status).toSorted()).toEqual([200, 201])
      expect(answers[0]!.body.message.id).toBe(answers[1]!.body.message.id)
      expect(context.store.messageLeadTurns(answers[0]!.body.message.id)).toHaveLength(1)
    }
    expect(await messagesOf(context, group.id)).toHaveLength(2)
  })

  test("one agent's turns run one at a time; another agent's run beside them", async () => {
    const context = setup()
    const { octy, researcher, group } = await groupOfThree(context)
    await post(context, group.id, 'msg-1', 'First', [octy.id])
    await post(context, group.id, 'msg-2', 'Second', [octy.id, researcher.id])
    const [octyFirst] = context.store.messageLeadTurns('msg-1')
    const [octySecond, researcherSecond] = context.store.messageLeadTurns('msg-2')
    expect(researcherSecond!.agentId).toBe(researcher.id)
    context.store.saveLeadTurnStatus(octyFirst!.intentId, {
      ...octyFirst!.status,
      state: 'running',
      dispatchId: 'dsp-1',
    })
    // Octy's second turn waits for its first.
    const held = (await context.local.invoke('turns', 'prepare', [octySecond!.intentId])) as any
    expect(held.machineQueue).toMatchObject({ state: 'queued', reason: 'conversation' })
    expect(await context.local.invoke('turns', 'queued', [octySecond!.intentId])).toBe(true)
    // The researcher's turn for the same message goes to the host at once.
    await context.local.invoke('turns', 'prepare', [researcherSecond!.intentId]).catch(() => null)
    expect(context.delivered.map((intent) => intent.intentId)).toEqual([researcherSecond!.intentId])
    expect(await context.local.invoke('turns', 'queued', [researcherSecond!.intentId])).toBe(false)
    // A turn that ran out of time is over: it holds nothing back.
    context.store.saveLeadTurnStatus(octyFirst!.intentId, {
      ...octyFirst!.status,
      state: 'timed_out',
      dispatchId: 'dsp-1',
    })
    await context.local.invoke('turns', 'prepare', [octySecond!.intentId]).catch(() => null)
    expect(await context.local.invoke('turns', 'queued', [octySecond!.intentId])).toBe(false)
  })

  test('two turns of one agent started together: the refused one waits, then prepares again', async () => {
    const first = Promise.withResolvers<unknown>()
    const reached = Promise.withResolvers<void>()
    let busy = false
    const context = setup({
      // The host takes one turn of a conversation and refuses the next while it runs.
      dispatch: async () => {
        if (!busy) {
          busy = true
          reached.resolve()
          return first.promise
        }
        throw new RelayLeadError(
          'PI_CONVERSATION_BUSY',
          409,
          hostAnswer('pi-durable.lead.dispatch', 409, { code: 'PI_CONVERSATION_BUSY' })
        )
      },
    })
    const { octy, group } = await groupOfThree(context)
    await post(context, group.id, 'msg-1', 'First', [octy.id])
    await post(context, group.id, 'msg-2', 'Second', [octy.id])
    const [one, two] = ['msg-1', 'msg-2'].map((id) => {
      const [turn] = context.store.messageLeadTurns(id)
      const status = {
        ...turn!.status,
        state: 'prepared',
        availability: 'available',
        executionId: `exe-${id}`,
        attemptId: `att-${id}`,
        selectionRef: 'sel-1',
        selectionRevision: 1,
        preparationRef: `prp-${id}`,
      }
      context.store.saveLeadTurnStatus(turn!.intentId, status)
      return { intentId: turn!.intentId, status }
    })
    const starting = context.local.invoke('turns', 'start', [one!.intentId, one!.status])
    await reached.promise
    // The first start has not come back yet, so its record does not say it runs.
    const held = (await context.local.invoke('turns', 'start', [two!.intentId, two!.status])) as any
    expect(held.leadTurn).toMatchObject({ state: 'blocked', reasonCode: 'CONVERSATION_BUSY' })
    expect(held.machineQueue).toMatchObject({ state: 'queued', reason: 'conversation' })
    expect(held.machineRefusal).toBeUndefined()
    first.resolve({
      answer: hostAnswer('pi-durable.lead.dispatch', 202, { dispatchId: 'dsp-1' }),
    })
    expect(((await starting) as any).leadTurn.state).toBe('starting')
    // Once the first has ended, reading the second prepares it again.
    context.store.saveLeadTurnStatus(one!.intentId, { ...one!.status, state: 'completed' })
    await context.local
      .invoke('turns', 'status', [two!.intentId, held.leadTurn])
      .catch(() => undefined)
    expect(await context.local.invoke('turns', 'queued', [two!.intentId])).toBe(false)
    expect(context.delivered.at(-1)?.intentId).toBe(two!.intentId)
  })

  test('one damaged address or fact does not close a conversation or stop its agent', async () => {
    const context = setup()
    const { octy, researcher, group } = await groupOfThree(context)
    for (const text of ['Cites primary sources', 'Writes in French'])
      await context.call(
        'POST',
        `/agents/${researcher.id}/memory`,
        { text },
        { 'Idempotency-Key': text }
      )
    await post(context, group.id, 'msg-1', 'Kick off', [octy.id])
    await post(context, group.id, 'msg-2', 'Your view?', [researcher.id])
    const file = new Database(context.storeFile)
    file.exec("UPDATE message_addresses SET agent_ids = '[\"half' WHERE message_id = 'msg-1'")
    file.exec(
      "UPDATE agent_memory SET text_sealed = substr(text_sealed, 1, 9) WHERE idempotency_key = 'Writes in French'"
    )
    file.close()
    expect((await messagesOf(context, group.id)).map(({ id }) => id)).toEqual(['msg-1', 'msg-2'])
    expect((await context.call('GET', `/channels/${group.id}/turns`)).body.turns).toHaveLength(1)
    const { memory } = (await context.call('GET', `/agents/${researcher.id}/memory`)).body
    expect(memory.map(({ text }: { text: string }) => text)).toEqual(['Cites primary sources'])
    const [turn] = context.store.messageLeadTurns('msg-2')
    await context.local.invoke('turns', 'prepare', [turn!.intentId]).catch(() => null)
    expect(context.delivered.map(({ intentId }) => intentId)).toEqual([turn!.intentId])
  })

  test('a damaged message beside an answer does not hide the answer', async () => {
    const context = setup()
    const { grok, group } = await groupOfThree(context)
    await post(context, group.id, 'msg-1', 'Kick off', [grok.id])
    await context.settle()
    await context.answer(context.received[0]!.claim, 'Ready.', 'r-1')
    await context.settle()
    await context.call(
      'POST',
      `/channels/${group.id}/messages`,
      {
        messageId: 'msg-2',
        bodySealed: await context.local.content.seal('msg-2', 'body', 'And then?'),
        replyToMessageId: 'msg-1',
      },
      { 'Idempotency-Key': 'msg-2' }
    )
    const file = new Database(context.storeFile)
    file.exec("UPDATE messages SET sender = '{\"kind\":' WHERE id = 'msg-2'")
    file.close()
    const { turns } = (await context.call('GET', `/channels/${group.id}/turns`)).body
    expect(turns).toMatchObject([{ state: 'responded', responseMessageId: expect.any(String) }])
    // Sent again after its response was lost, it is still that message.
    expect((await post(context, group.id, 'msg-2', 'And then?', [])).status).toBe(200)
  })

  test("a host that does not answer keeps the turn waiting, never out of its conversation's session", async () => {
    let unanswered = true
    const context = setup({ unanswered: () => unanswered })
    const { octy, group } = await groupOfThree(context)
    await post(context, group.id, 'msg-1', 'First', [octy.id])
    const [turn] = context.store.messageLeadTurns('msg-1')
    const prepare = () =>
      context.local.invoke('turns', 'prepare', [turn!.intentId]).catch((error) => error.code)
    expect(await prepare()).toBe('RELAY_UNAVAILABLE')
    expect(context.delivered).toEqual([])
    unanswered = false
    await prepare()
    expect(context.store.leadTurn(turn!.intentId)!.delivery?.conversationRef).toStartWith('conv_')
  })

  test('a turn that ended any way, also out of time, holds no later turn', async () => {
    const context = setup()
    const { octy, group } = await groupOfThree(context)
    for (const state of ['completed', 'failed', 'cancelled', 'timed_out']) {
      await post(context, group.id, `${state}-1`, 'First', [octy.id])
      await post(context, group.id, `${state}-2`, 'Second', [octy.id])
      const [first] = context.store.messageLeadTurns(`${state}-1`)
      const [second] = context.store.messageLeadTurns(`${state}-2`)
      context.store.saveLeadTurnStatus(first!.intentId, {
        ...first!.status,
        state,
        dispatchId: `dsp-${state}`,
      })
      await context.local.invoke('turns', 'prepare', [second!.intentId]).catch(() => null)
      expect(context.delivered.at(-1)?.intentId).toBe(second!.intentId)
      expect(context.store.openLeadTurns(group.id).map((turn) => turn.intentId)).toEqual([
        second!.intentId,
      ])
      context.store.saveLeadTurnStatus(second!.intentId, { ...second!.status, state: 'completed' })
    }
  })

  test("each agent's host session is its own, and is told the group and what was said, by whom", async () => {
    const context = setup()
    const { octy, researcher, grok, group } = await groupOfThree(context)
    // A direct chat with the researcher, for its conversation reference.
    const direct = (
      await context.call('POST', '/channels', { kind: 'direct_agent', agentId: researcher.id })
    ).body.channel
    await context.call('POST', `/channels/${direct.id}/messages`, {
      messageId: 'dm-1',
      bodySealed: await context.local.content.seal('dm-1', 'prompt', 'Secret plan'),
      leadTurn: true,
    })
    await post(context, group.id, 'msg-1', 'Kick off', [grok.id])
    await context.settle()
    await context.answer(context.received[0]!.claim, 'Ready when you are.', 'r-1')
    await context.settle()
    await post(context, group.id, 'msg-2', 'Researcher and Octy, go.', [researcher.id, octy.id])
    const [researcherTurn, octyTurn] = context.store.messageLeadTurns('msg-2')
    const dmTurn = context.store.leadTurnForMessage('dm-1')!
    for (const turn of [researcherTurn!, octyTurn!, dmTurn])
      await context.local.invoke('turns', 'prepare', [turn.intentId]).catch(() => null)
    const [toResearcher, toOcty, toDirect] = context.delivered
    expect(toResearcher.intentId).toBe(researcherTurn!.intentId)
    // The host takes one turn for each message id and opens only a prompt sealed for that id.
    expect(promptIdOf(toResearcher)).not.toBe(promptIdOf(toOcty))
    for (const intent of [toResearcher, toOcty])
      expect(
        await context.local.content.openField(promptIdOf(intent), 'prompt', intent.sealedPrompt)
      ).toBe('Researcher and Octy, go.')
    expect(promptIdOf(toDirect)).toBe('dm-1')
    // One session per agent in the group, apart from the agent's direct chat.
    expect(new Set([toResearcher, toOcty, toDirect].map((i) => i.conversationRef)).size).toBe(3)
    const context1 = JSON.parse(
      await context.local.content.openField(
        promptIdOf(toResearcher),
        'lead-context',
        toResearcher.sealedContext
      )
    )
    const instructions: string = context1.instructions
    expect(instructions).toContain('You are Researcher')
    expect(instructions).toContain('"Launch plan"')
    expect(instructions).toContain('Octy, Researcher, Grok Bot')
    expect(instructions).toContain('addressed to: Researcher, Octy')
    expect(instructions).toContain('Answer only as Researcher')
    expect(instructions).toContain('Person: Kick off')
    expect(instructions).toContain('Grok Bot: Ready when you are.')
    // Never another conversation's messages.
    expect(instructions).not.toContain('Secret plan')
    const octyContext = JSON.parse(
      await context.local.content.openField(
        promptIdOf(toOcty),
        'lead-context',
        toOcty.sealedContext
      )
    ).instructions
    expect(octyContext).toContain('Answer only as Octy')

    // The researcher's next turn is told only what was said since its last turn.
    await answerTurn(context, researcherTurn!.intentId, 'On it.')
    await post(context, group.id, 'msg-between', 'The budget is 10k.', [])
    await post(context, group.id, 'msg-3', 'Anything new?', [researcher.id])
    const [next] = context.store.messageLeadTurns('msg-3')
    await context.local.invoke('turns', 'prepare', [next!.intentId]).catch(() => null)
    const latest = context.delivered.at(-1)
    expect(latest.conversationRef).toBe(toResearcher.conversationRef)
    const since = JSON.parse(
      await context.local.content.openField(
        promptIdOf(latest),
        'lead-context',
        latest.sealedContext
      )
    ).instructions
    expect(since).toContain('since your last turn')
    expect(since).toContain('Person: The budget is 10k.')
    expect(since).not.toContain('Kick off')
    expect(since).not.toContain('On it.')
  })

  test("a turn is given the agent's saved facts with their source, never a proposal", async () => {
    const context = setup({ sessions: false })
    const { researcher, group } = await groupOfThree(context)
    await context.call(
      'POST',
      `/agents/${researcher.id}/memory`,
      { text: 'Cites primary sources' },
      { 'Idempotency-Key': 'fact-1' }
    )
    await post(context, group.id, 'msg-1', 'Kick off', [researcher.id])
    const [first] = context.store.messageLeadTurns('msg-1')
    const proposed = await context.local.proposeAgentMemory({
      intentId: first!.intentId,
      text: 'Unreviewed guess',
    })
    expect(proposed.status).toBe(201)
    await answerTurn(context, first!.intentId, 'Ready.')
    await post(context, group.id, 'msg-2', 'Your view?', [researcher.id])
    const [turn] = context.store.messageLeadTurns('msg-2')
    await context.local.invoke('turns', 'prepare', [turn!.intentId]).catch(() => null)
    const prompt = await context.local.content.open(
      context.store.leadTurn(turn!.intentId)!.promptSealed!
    )
    expect(prompt).toContain('- Cites primary sources (the person told you, ')
    expect(prompt).not.toContain('Unreviewed guess')
  })

  test('an older host is given the group transcript in the prompt, labelled by author', async () => {
    const context = setup({ sessions: false })
    const { researcher, grok, group } = await groupOfThree(context)
    await post(context, group.id, 'msg-1', 'Kick off', [grok.id])
    await context.settle()
    await context.answer(context.received[0]!.claim, 'Ready.', 'r-1')
    await context.settle()
    await post(context, group.id, 'msg-2', 'Your view?', [researcher.id])
    const [turn] = context.store.messageLeadTurns('msg-2')
    await context.local.invoke('turns', 'prepare', [turn!.intentId]).catch(() => null)
    const kept = context.store.leadTurn(turn!.intentId)!.promptSealed!
    const prompt = await context.local.content.open(kept)
    expect(prompt).toContain('This group conversation ("Launch plan")')
    expect(prompt).toContain('Person: Kick off')
    expect(prompt).toContain('Grok Bot: Ready.')
    expect(prompt).toContain('Answer only as Researcher')
    expect(prompt.endsWith('Your view?')).toBe(true)
  })

  test('a Grok Bot in a group gets the history by author and a reference apart from its direct chat', async () => {
    const context = setup()
    const { octy, grok, group } = await groupOfThree(context)
    const direct = (
      await context.call('POST', '/channels', { kind: 'direct_agent', agentId: grok.id })
    ).body.channel
    await context.call('POST', `/channels/${direct.id}/messages`, {
      messageId: 'dm-1',
      bodySealed: await context.local.content.seal('dm-1', 'prompt', 'Just us'),
      leadTurn: true,
    })
    await post(context, group.id, 'msg-1', 'Octy, start.', [octy.id])
    const [turn] = context.store.messageLeadTurns('msg-1')
    await answerTurn(context, turn!.intentId, 'Started.')
    await post(context, group.id, 'msg-2', 'Grok, your turn.', [grok.id])
    await context.settle()
    const [toDirect, toGroup] = context.received
    expect(toDirect.messageId).toBe('dm-1')
    expect(toDirect.recentHistory).toEqual([])
    expect(toDirect.group).toBeUndefined()
    expect(toGroup.messageId).toBe('msg-2')
    expect(toGroup.conversationRef).toMatch(/^conv_[a-f0-9]{64}$/)
    expect(toGroup.conversationRef).not.toBe(toDirect.conversationRef)
    expect(toGroup.recentHistory).toEqual([
      { role: 'person', text: 'Octy, start.', author: 'Person' },
      { role: 'agent', text: 'Started.', author: 'Octy' },
    ])
    expect(toGroup.group).toEqual({
      title: 'Launch plan',
      participants: ['Octy', 'Researcher', 'Grok Bot'],
      addressed: ['Grok Bot'],
    })
    // Its delivery is keyed by the message and the agent, and the relay was given that key.
    expect([...context.relay.deliveries.keys()].some((key) => key.startsWith('group:'))).toBe(true)
  })

  test('stopping a message to a linked agent holds while an earlier one is being sent', async () => {
    const context = setup()
    const { grok, group } = await groupOfThree(context)
    // Each request waits for its answer. The second and third are queued while the first is out.
    let reply = (_status: number) => {}
    context.webhook.answer = () => new Promise((resolve) => (reply = resolve))
    const sent = async (count: number) => {
      const deadline = Date.now() + 2_000
      while (context.received.length < count && Date.now() < deadline) await Bun.sleep(5)
    }
    for (const id of ['msg-1', 'msg-2', 'msg-3']) await post(context, group.id, id, id, [grok.id])
    await sent(1)
    const first = context.local.externalAgents!.tick()
    await Bun.sleep(5)
    reply(200)
    await first
    const second = context.local.externalAgents!.tick()
    await sent(2)
    await Bun.sleep(5)
    const read = async () => (await context.call('GET', `/channels/${group.id}/turns`)).body.turns
    for (const turn of (await read()).slice(1))
      await context.call(
        'POST',
        `/channels/${group.id}/turns/${encodeURIComponent(turn.id)}/cancel`,
        {}
      )
    // The provider refuses the second, already on its way when it was stopped.
    context.webhook.answer = async () => 200
    reply(429)
    await second
    await context.settle()
    expect(context.received.map(({ text }) => text)).toEqual(['msg-1', 'msg-2'])
    expect((await read()).map(({ state }: any) => state)).toEqual([
      'dispatching',
      'cancelled',
      'cancelled',
    ])
  })

  test('a direct message is kept with its turn or its delivery, or not at all, so a retry is answered', async () => {
    const context = setup()
    const { octy, grok, group } = await groupOfThree(context)
    const send = async (channelId: string, id: string) =>
      context.call(
        'POST',
        `/channels/${channelId}/messages`,
        {
          messageId: id,
          bodySealed: await context.local.content.seal(id, 'prompt', 'hello'),
          leadTurn: true,
        },
        { 'Idempotency-Key': id }
      )
    const failOnce = (method: 'insertLeadTurn' | 'insertExternalDelivery') => {
      const store = context.store as Record<string, any>
      const real = store[method]
      store[method] = () => {
        store[method] = real
        throw new Error('database or disk is full')
      }
    }
    for (const [agent, method, id] of [
      [octy, 'insertLeadTurn', 'msg-lead'],
      [grok, 'insertExternalDelivery', 'msg-grok'],
    ] as const) {
      const channel = (
        await context.call('POST', '/channels', { kind: 'direct_agent', agentId: agent.id })
      ).body.channel
      failOnce(method)
      await expect(send(channel.id, id)).rejects.toThrow('disk is full')
      expect(context.store.message(id)).toBeUndefined()
      const retried = await send(channel.id, id)
      expect(retried.status).toBe(201)
      expect(retried.body.leadTurn ?? retried.body.externalDelivery).toMatchObject({
        messageId: id,
      })
      expect(await messagesOf(context, channel.id)).toHaveLength(1)
    }
    failOnce('insertExternalDelivery')
    await expect(post(context, group.id, 'msg-group', 'hello', [grok.id])).rejects.toThrow(
      'disk is full'
    )
    expect(context.store.message('msg-group')).toBeUndefined()
    expect((await post(context, group.id, 'msg-group', 'hello', [grok.id])).status).toBe(201)
    expect(context.store.externalDelivery('msg-group')).toBeUndefined()
    expect(
      context.store.channelExternalDeliveries(group.id, 5).map((delivery) => delivery.messageId)
    ).toEqual(['msg-group'])
  })

  test('an answer the disk had no room for is asked for again, and a late older read never reopens the turn', async () => {
    const context = setup()
    const { octy } = await groupOfThree(context)
    const channel = (
      await context.call('POST', '/channels', { kind: 'direct_agent', agentId: octy.id })
    ).body.channel
    await context.call('POST', `/channels/${channel.id}/messages`, {
      messageId: 'msg-full',
      bodySealed: await context.local.content.seal('msg-full', 'prompt', 'hello'),
      leadTurn: true,
    })
    const store = context.store as Record<string, any>
    const append = store.appendMessage
    store.appendMessage = () => {
      store.appendMessage = append
      // A store with no room left: SQLite's own refusal.
      const full = new Database(':memory:')
      full.run('CREATE TABLE messages (body)')
      full.run('PRAGMA max_page_count = 2')
      full.run('INSERT INTO messages VALUES (zeroblob(100000))')
    }
    await answerTurn(context, 'msg-full', 'Here it is.').catch(() => undefined)
    // Still running to the chat, which reads it again: a completed turn is not asked again.
    expect(context.store.leadTurn('msg-full')!.status.state).toBe('running')
    await answerTurn(context, 'msg-full', 'Here it is.')
    const done = context.store.leadTurn('msg-full')!.status
    expect(done).toMatchObject({ state: 'completed', publishedMessageId: expect.any(String) })
    expect(await messagesOf(context, channel.id)).toHaveLength(2)

    // A read answered before the turn finished lands after it.
    const late = {
      operation: 'pi-durable.lead.status',
      plaintext: Buffer.from(
        JSON.stringify({ status: 200, body: { data: { status: { state: 'running' } } } })
      ).toString('base64url'),
      result: { targetDeviceId: 'dev' },
    }
    await context.call('POST', '/lead-turns/msg-full/relay/status', { answers: [late] })
    expect(context.store.leadTurn('msg-full')!.status).toEqual(done)
  })

  test('cancelling a waiting turn withdraws it, and the members read as the owner alone', async () => {
    const context = setup()
    const { octy, group } = await groupOfThree(context)
    await post(context, group.id, 'msg-1', 'Go', [octy.id])
    const [turn] = (await context.call('GET', `/channels/${group.id}/turns`)).body.turns
    const cancelled = await context.call(
      'POST',
      `/channels/${group.id}/turns/${encodeURIComponent(turn.id)}/cancel`,
      {}
    )
    expect(cancelled.body).toMatchObject({
      runtimeCancelRequested: false,
      turn: { state: 'cancelled' },
    })
    const members = (await context.call('GET', '/members')).body.members
    expect(members).toEqual([{ userId: expect.any(String), role: 'owner', displayName: null }])
  })
})
