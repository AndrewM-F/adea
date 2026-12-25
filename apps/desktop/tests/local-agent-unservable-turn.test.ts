// adea#392: after a Pi host upgrade changed the lead profile, a turn started before it could never
// be served again. Its waiting question and child jobs read as PI_LEAD_UNAVAILABLE, the turn stayed
// open, and every new message in the chat was held as CONVERSATION_BUSY behind it for good. A
// refusal that says the turn can never be served fails it and releases the chat; a transient one
// does not. The Pi host is a fake session on a paired machine; its answers are the host's own.
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { LeadTurnEventsError, RelayLeadError } from '@adea-ai/api-client/relay-lead'
import { MAX_RELAY_INTENT_LIFETIME_MS } from '@adea-ai/runtime-gateway-protocol/device-relay'

import { DEVICE_LEAD_PROFILE_PIN } from '../../../packages/types/src/device-lead-profile'
import { recordLeadStep } from '../shell/src/local-agent/lead-record'
import { createServedProfile } from '../shell/src/local-agent/served-profile'
import { createLocalAgent } from '../shell/src/local-agent/service'
import { openLocalAgentStore } from '../shell/src/local-agent/store'
import { derivePiDeviceIdentity } from '../shell/src/pi-device/identity'
import { deriveLocalPiDevicePairing } from '../shell/src/pi-device/local-pairing'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const WORKSPACE = 'wrk_personal'
const base = `/v1/workspaces/${WORKSPACE}`

/** One signed host answer, as the relay hands it on. */
const answerOf = (operation: string, status: number, body: unknown) => ({
  operation,
  plaintext: Buffer.from(JSON.stringify({ status, body })).toString('base64url'),
  result: { targetDeviceId: 'this-mac' },
})

/** The host's refusal of a lead call: its code, its status, and the signed answer carrying both. */
const refusal = (operation: string, code: string, status = 503, details?: object) =>
  new RelayLeadError(
    code,
    status,
    answerOf(operation, status, {
      error: { code, message: 'Lead dispatch request could not be completed', details },
    }) as never
  )

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'local-agent-unservable-'))
  dirs.push(dir)
  const identity = derivePiDeviceIdentity(Buffer.alloc(32, 7))
  const pairing = deriveLocalPiDevicePairing(Buffer.alloc(32, 7), identity)
  const store = openLocalAgentStore(join(dir, 'unservable.sqlite'))
  // What the host does with a turn's reads and commands; each test says.
  const host = {
    prepare: undefined as (() => Promise<never>) | undefined,
    status: async (_dispatchId: string): Promise<never> => {
      throw new Error('not set')
    },
    progress: async (): Promise<never> => {
      throw new Error('not set')
    },
    cancel: async (_dispatchId: string): Promise<never> => {
      throw new Error('not set')
    },
    answerQuestion: async (_request: unknown): Promise<never> => {
      throw new Error('not set')
    },
    leadTurnEvents: async (): Promise<never> => {
      throw new Error('not set')
    },
  }
  const logged: string[] = []
  const clock = { now: Date.now() }
  const paired = [{ id: 'this-mac', name: 'This Mac', usable: true }]
  const delivered: string[] = []
  const prompts = new Map<string, any>()
  const lead = {
    device: async () => ({ features: { leadIntentConversationSession: true } }),
    collectPrepare: async () => null,
    deliverIntent: async (intent: { intentId: string; sealedPrompt: unknown }) => {
      delivered.push(intent.intentId)
      prompts.set(intent.intentId, intent.sealedPrompt)
    },
    // Whether a follow-up prepares is all these tests read: it is handed over, then not answered.
    prepare: async () => {
      if (host.prepare) return host.prepare()
      throw Object.assign(new Error('not in this test'), { code: 'RELAY_UNAVAILABLE' })
    },
    status: (dispatchId: string) => host.status(dispatchId),
    lookup: async () => ({
      data: { receipt: null },
      answer: answerOf('pi-durable.lead.lookup', 200, { data: { receipt: null } }),
    }),
    progress: () => host.progress(),
    cancel: (dispatchId: string) => host.cancel(dispatchId),
    answerQuestion: (request: unknown) => host.answerQuestion(request),
    leadTurnEvents: () => host.leadTurnEvents(),
  }
  const local = createLocalAgent({
    store,
    scope: () => ({ identity, pairing }),
    host: () => undefined,
    log: (line) => logged.push(line),
    now: () => new Date(clock.now),
    direct: {
      chosen: () => ({ kind: 'direct', id: 'this-mac' }),
      machines: () => paired,
      open: async () =>
        ({
          workspaceId: pairing.controlPlaneWorkspaceId,
          principalId: pairing.relay.principalId,
          deviceId: 'this-mac',
          lead,
        }) as never,
    },
  })
  const call = async (method: string, path: string, body?: unknown) => {
    const result = await local.request({
      method,
      path: `${base}${path}`,
      ...(body === undefined ? {} : { body }),
    })
    if (!result.handled) throw new Error(`unhandled ${method} ${path}`)
    return result as { handled: true; status: number; body: any }
  }
  return { local, store, call, host, delivered, prompts, logged, clock, paired }
}

/**
 * A chat whose first turn waits on the person's answer to a question, and a follow-up sent since,
 * held behind it.
 */
async function heldBehindQuestion(context: ReturnType<typeof setup>) {
  const octy = (await context.call('GET', '/agents/lead')).body.lead
  const channel = (
    await context.call('POST', '/channels', { kind: 'direct_agent', agentId: octy.id })
  ).body.channel
  for (const id of ['msg-1', 'msg-2'])
    await context.call('POST', `/channels/${channel.id}/messages`, {
      messageId: id,
      bodySealed: await context.local.content.seal(id, 'prompt', `say ${id}`),
      leadTurn: true,
    })
  const first = context.store.leadTurnForMessage('msg-1')!
  const second = context.store.leadTurnForMessage('msg-2')!
  context.store.saveLeadTurnStatus(first.intentId, {
    ...first.status,
    state: 'awaiting_input',
    dispatchId: 'dsp-1',
    runtimeSessionId: 'ses-1',
  })
  // While the host answers nothing at all, the follow-up waits.
  context.host.status = async () => {
    throw Object.assign(new Error('offline'), { code: 'RELAY_UNAVAILABLE' })
  }
  const held = (await context.local.invoke('turns', 'prepare', [second.intentId])) as any
  expect(held.leadTurn.reasonCode).toBe('CONVERSATION_BUSY')
  expect(held.machineQueue).toMatchObject({ state: 'queued', reason: 'conversation' })
  expect(await context.local.invoke('turns', 'queued', [second.intentId])).toBe(true)
  return { channel, first, second }
}

/** The follow-up's own status read, as the client polls it while it is held. */
const pollFollowUp = (context: ReturnType<typeof setup>, intentId: string) =>
  context.local
    .invoke('turns', 'status', [intentId, context.store.leadTurn(intentId)!.status])
    .catch((error: unknown) => error)

describe('a turn its host can never serve again', () => {
  for (const code of [
    'PI_PRODUCTION_PRODUCT_CHANGED',
    'PI_STORED_RUNTIME_IDENTITY_MISMATCH',
    'PI_STORED_TOOL_POLICY_MISMATCH',
  ])
    test(`fails with why (${code}), closes its question and releases the held follow-up`, async () => {
      const context = setup()
      const { first, second } = await heldBehindQuestion(context)
      let asked = 0
      context.host.status = async () => {
        asked++
        throw refusal('pi-durable.lead.status', code)
      }
      await pollFollowUp(context, second.intentId)

      // The earlier turn failed, for good, and says why.
      const failed = context.store.leadTurn(first.intentId)!.status
      expect(failed).toMatchObject({
        state: 'failed',
        availability: 'available',
        reasonCode: 'RUNTIME_CHANGED',
        dispatchId: 'dsp-1',
      })
      // The follow-up is no longer held: it went to the host as its own turn.
      expect(context.delivered).toEqual([second.intentId])
      expect(await context.local.invoke('turns', 'queued', [second.intentId])).toBe(false)
      expect(context.store.leadTurn(second.intentId)!.status.reasonCode).not.toBe(
        'CONVERSATION_BUSY'
      )
      // Nothing waits on the person any more: its question takes no answer.
      const answered = await context.local
        .invoke('events', 'answerQuestion', [
          { dispatchId: 'dsp-1', messageId: 'msg-1', requestId: 'q-1', answers: [] },
        ])
        .catch((error: unknown) => error)
      expect(answered).toMatchObject({ code: 'PI_QUESTION_NOT_PENDING' })
      // The failure is final: its status is not asked of the host again, and stays as it is.
      const before = asked
      const read = (await context.local.invoke('turns', 'status', [first.intentId, failed])) as any
      expect(read.leadTurn).toEqual(failed)
      expect(asked).toBe(before)
      expect((await context.call('GET', `/lead-turns/${first.intentId}`)).body.leadTurn.state).toBe(
        'failed'
      )
    })

  test('answering its question is how it is found out, too', async () => {
    const context = setup()
    const { first, second } = await heldBehindQuestion(context)
    context.host.answerQuestion = async () => {
      throw refusal('pi-durable.lead.question-answer', 'PI_LEAD_UNAVAILABLE', 503, {
        reasonCode: 'PI_PRODUCTION_PRODUCT_CHANGED',
      })
    }
    const answered = await context.local
      .invoke('events', 'answerQuestion', [
        { dispatchId: 'dsp-1', messageId: 'msg-1', requestId: 'q-1', answers: [] },
      ])
      .catch((error: unknown) => error)
    expect(answered).toMatchObject({ code: 'PI_QUESTION_NOT_PENDING' })
    expect(context.store.leadTurn(first.intentId)!.status).toMatchObject({
      state: 'failed',
      reasonCode: 'RUNTIME_CHANGED',
    })
    await pollFollowUp(context, second.intentId)
    expect(context.delivered).toEqual([second.intentId])
  })
})

describe('a turn that timed out', () => {
  test('has ended: the follow-up behind it goes to the host at once', async () => {
    const context = setup()
    const { first, second } = await heldBehindQuestion(context)
    // The host ended the turn at its deadline: it answers, and will say so for good.
    context.host.status = async () =>
      ({
        data: { state: 'timed_out' },
        answer: answerOf('pi-durable.lead.status', 200, { data: { state: 'timed_out' } }),
      }) as never
    await pollFollowUp(context, second.intentId)
    expect(context.store.leadTurn(first.intentId)!.status.state).toBe('timed_out')
    expect(context.delivered).toEqual([second.intentId])
    expect(await context.local.invoke('turns', 'queued', [second.intentId])).toBe(false)
  })

  test('is not counted among the turns still running with an agent profile', async () => {
    const context = setup()
    const { channel, first, second } = await heldBehindQuestion(context)
    context.store.saveLeadTurnStatus(first.intentId, {
      ...context.store.leadTurn(first.intentId)!.status,
      state: 'timed_out',
    })
    expect(context.store.openLeadTurns(channel.id).map((turn) => turn.intentId)).toEqual([
      second.intentId,
    ])
  })
})

// A provider's error (a rate limit, a 500) leaves the run undecided until its deadline, five minutes
// away, and the host takes no other turn in the conversation until it is settled: the person's next
// message read "Queued. Sends after the current reply" behind a run that said nothing more would run.
describe('a run left undecided', () => {
  const undecided = async (causeCode: string) => {
    const context = setup()
    const held = await heldBehindQuestion(context)
    let state = 'unknown'
    const cancelled: string[] = []
    const reply = (operation: string, data: unknown) =>
      ({ answer: answerOf(operation, 200, { data }), data }) as never
    context.host.status = async () => reply('pi-durable.lead.status', { state })
    context.host.progress = async () =>
      reply('pi-durable.lead.progress', {
        events: [
          {
            sequence: 1,
            occurredAt: '2026-12-25T00:00:00.000Z',
            type: 'status',
            data: { state: 'running' },
          },
          {
            sequence: 2,
            occurredAt: '2026-12-25T00:00:01.000Z',
            type: 'status',
            data: { state: 'unknown', causeCode },
          },
        ],
      })
    context.host.cancel = async (dispatchId) => {
      cancelled.push(dispatchId)
      state = 'cancelled'
      return reply('pi-durable.lead.cancel', { dispatchId })
    }
    await pollFollowUp(context, held.second.intentId)
    return { context, cancelled, ...held }
  }

  test('by its model provider is ended for the next message, which then goes', async () => {
    const { context, cancelled, first, second } = await undecided('provider_error')
    expect(cancelled).toEqual(['dsp-1'])
    expect(context.store.leadTurn(first.intentId)!.status.state).toBe('cancelled')
    expect(context.delivered).toEqual([second.intentId])
  })

  test('for any other cause is not ended, and the next message waits', async () => {
    const { context, cancelled, second } = await undecided('sqlite_busy')
    expect(cancelled).toEqual([])
    expect(context.delivered).toEqual([])
    expect(await context.local.invoke('turns', 'queued', [second.intentId])).toBe(true)
  })
})

test('a turn refused by the spend cap goes once runs their provider stopped let go of theirs', async () => {
  const context = setup()
  const octy = (await context.call('GET', '/agents/lead')).body.lead
  // A wrong key, tried in one chat after another: each run stopped, and still holds its budget.
  const intents: string[] = []
  for (const id of ['msg-1', 'msg-2', 'msg-3', 'msg-4']) {
    const { channel } = (
      await context.call('POST', '/channels', { kind: 'direct_agent', agentId: octy.id })
    ).body
    await context.call('POST', `/channels/${channel.id}/messages`, {
      messageId: id,
      bodySealed: await context.local.content.seal(id, 'prompt', `say ${id}`),
      leadTurn: true,
    })
    intents.push(context.store.leadTurnForMessage(id)!.intentId)
  }
  const states = new Map([
    ['dsp-1', 'unknown'],
    ['dsp-2', 'unknown'],
    ['dsp-3', 'running'],
  ])
  for (const [index, [dispatchId, state]] of [...states].entries()) {
    const { intentId, status } = context.store.leadTurn(intents[index]!)!
    context.store.saveLeadTurnStatus(intentId, { ...status, state, dispatchId })
  }
  const reply = (operation: string, data: unknown) =>
    ({ answer: answerOf(operation, 200, { data }), data }) as never
  context.host.status = async (dispatchId) =>
    reply('pi-durable.lead.status', { state: states.get(dispatchId) })
  context.host.progress = async () =>
    reply('pi-durable.lead.progress', {
      events: [
        {
          sequence: 1,
          occurredAt: '2026-12-25T00:00:00.000Z',
          type: 'status',
          data: { state: 'unknown', causeCode: 'provider_error' },
        },
      ],
    })
  const cancelled: string[] = []
  context.host.cancel = async (dispatchId) => {
    cancelled.push(dispatchId)
    states.set(dispatchId, 'cancelled')
    return reply('pi-durable.lead.cancel', { dispatchId })
  }
  const prepared = {
    executionId: 'exe',
    attemptId: 'att',
    selectionRef: 'sel',
    selectionRevision: 1,
    preparationRef: `prep_${'a'.repeat(32)}`,
    funding: { fundingSource: 'byo_api' },
    expiresAt: '2026-12-25T01:00:00.000Z',
  }
  context.host.prepare = async () => {
    if ([...states.values()].includes('unknown'))
      throw refusal('pi-durable.lead.prepare', 'PI_LEAD_SPEND_CAP_REACHED', 409)
    return reply('pi-durable.lead.prepare', prepared)
  }
  const answer = (await context.local.invoke('turns', 'prepare', [intents[3]!])) as any
  expect(answer.leadTurn.state).toBe('prepared')
  expect(cancelled).toEqual(['dsp-1', 'dsp-2'])

  // With nothing left to end, the cap is what stops the turn.
  states.set('dsp-9', 'unknown')
  const { intentId, status } = context.store.leadTurn(intents[3]!)!
  context.store.saveLeadTurnStatus(intentId, { ...status, state: 'blocked' })
  const refused = (await context.local.invoke('turns', 'prepare', [intentId])) as any
  expect(refused.leadTurn).toMatchObject({ state: 'blocked', reasonCode: 'SPEND_CAP_REACHED' })
})

describe('a transient refusal', () => {
  test('leaves the turn open and the follow-up held', async () => {
    const context = setup()
    const { first, second } = await heldBehindQuestion(context)
    // The host's generic outage answer, for a turn under the profile it serves.
    context.host.status = async () => {
      throw refusal('pi-durable.lead.status', 'PI_LEAD_UNAVAILABLE')
    }
    const held = (await pollFollowUp(context, second.intentId)) as any
    expect(held.machineQueue).toMatchObject({ state: 'queued', reason: 'conversation' })
    const earlier = context.store.leadTurn(first.intentId)!.status
    expect(earlier).toMatchObject({
      state: 'awaiting_input',
      availability: 'unavailable',
      reasonCode: 'RUNTIME_UNAVAILABLE',
    })
    // A question answer refused the same way is the host's refusal, and the turn stays open.
    context.host.answerQuestion = async () => {
      throw refusal('pi-durable.lead.question-answer', 'PI_LEAD_UNAVAILABLE')
    }
    const answered = await context.local
      .invoke('events', 'answerQuestion', [
        { dispatchId: 'dsp-1', messageId: 'msg-1', requestId: 'q-1', answers: [] },
      ])
      .catch((error: unknown) => error)
    expect(answered).toMatchObject({ code: 'PI_LEAD_UNAVAILABLE' })
    expect(context.store.leadTurn(first.intentId)!.status.state).toBe('awaiting_input')
    expect(context.delivered).toEqual([])
    expect(await context.local.invoke('turns', 'queued', [second.intentId])).toBe(true)
  })
})

test('a start the host never got can be started again, and releases the held follow-up', async () => {
  const context = setup()
  const { first, second } = await heldBehindQuestion(context)
  const { dispatchId: _dispatch, runtimeSessionId: _session, ...unsent } = first.status
  // The app or the host stopped after the start was sent and before it arrived.
  context.store.saveLeadTurnStatus(first.intentId, { ...unsent, state: 'dispatch_pending' })
  await pollFollowUp(context, second.intentId)
  expect(context.store.leadTurn(first.intentId)!.status).toMatchObject({
    state: 'prepared',
    availability: 'available',
  })
  expect(context.delivered).toEqual([second.intentId])
})

describe('recording the host answer for a turn prepared under another lead profile', () => {
  // A v10.6 host answers every read of a turn admitted under the old profile with
  // PI_LEAD_UNAVAILABLE and logs only PI_PRODUCTION_PRODUCT_CHANGED. The profile version the host
  // disclosed on prepare tells the two apart, on this machine's own host.
  const now = () => '2026-12-14T00:00:00.000Z'
  const prepared = (profileVersionId: string) =>
    ({
      schemaVersion: 'adea-lead-turn/v1',
      intentId: 'i',
      messageId: 'm',
      state: 'awaiting_input',
      availability: 'available',
      dispatchId: 'd',
      childAllowance: {
        schemaVersion: 'pi-lead-child-allowance/v1',
        state: 'not_stated',
        executionPlanDigest: 'x',
        profile: { profileId: DEVICE_LEAD_PROFILE_PIN.profileId, profileVersionId },
      },
    }) as never
  const unavailable = [
    answerOf('pi-durable.lead.status', 503, { error: { code: 'PI_LEAD_UNAVAILABLE' } }),
  ] as never
  const effects = {
    now,
    publish: () => 'never',
    servedProfileVersion: DEVICE_LEAD_PROFILE_PIN.profileVersion,
  }

  test('fails it: the host fenced it for good', () => {
    const next = recordLeadStep(
      'status',
      prepared('pfv_01K8Z0CTYEAD0000000000000C'),
      unavailable,
      effects
    ) as any
    expect(next).toMatchObject({
      state: 'failed',
      reasonCode: 'RUNTIME_CHANGED',
      observedAt: now(),
    })
    // Every later step keeps it failed, and a read of its children fails it as well.
    expect(recordLeadStep('status', next, unavailable, effects)).toBe(next)
    expect(
      recordLeadStep(
        'children',
        prepared('pfv_01K8Z0CTYEAD0000000000000C'),
        [
          answerOf('pi-durable.lead.children', 503, { error: { code: 'PI_LEAD_UNAVAILABLE' } }),
        ] as never,
        effects
      )
    ).toMatchObject({ state: 'failed', reasonCode: 'RUNTIME_CHANGED' })
  })

  test('keeps it open under the current profile, or when the profile is unknown', () => {
    const current = recordLeadStep(
      'status',
      prepared(DEVICE_LEAD_PROFILE_PIN.profileVersion),
      unavailable,
      effects
    ) as any
    expect(current).toMatchObject({ state: 'awaiting_input', reasonCode: 'RUNTIME_UNAVAILABLE' })
    // A paired machine's host: this machine does not know which profile it serves.
    const paired = recordLeadStep(
      'status',
      prepared('pfv_01K8Z0CTYEAD0000000000000C'),
      unavailable,
      { now, publish: () => 'never' }
    ) as any
    expect(paired.state).toBe('awaiting_input')
    // Any other refusal under an old profile says nothing about whether it can be served.
    const other = recordLeadStep(
      'status',
      prepared('pfv_01K8Z0CTYEAD0000000000000C'),
      [
        answerOf('pi-durable.lead.status', 409, { error: { code: 'PI_LEAD_AUTHORITY_CONFLICT' } }),
      ] as never,
      effects
    ) as any
    expect(other.state).toBe('awaiting_input')
  })
})

// Host 10.23.0 serves a later profile than the one agents name (`DEVICE_LEAD_PROFILE_PIN`). Judged
// against that pin, each of its turns read as an old one, and a passing outage ended it for good.
describe("on this machine's own host", () => {
  const profile = (letter: string) => `pfv_01K8Z0CTYEAD0000000000000${letter}`

  async function ownHost() {
    const dir = mkdtempSync(join(tmpdir(), 'local-agent-own-'))
    dirs.push(dir)
    const identity = derivePiDeviceIdentity(Buffer.alloc(32, 7))
    const pairing = deriveLocalPiDevicePairing(Buffer.alloc(32, 7), identity)
    const store = openLocalAgentStore(join(dir, 'own.sqlite'))
    const local = createLocalAgent({
      store,
      scope: () => ({ identity, pairing }),
      host: () => undefined,
    })
    const call = async (method: string, path: string, body?: unknown) => {
      const result = await local.request({ method, path: `${base}${path}`, body })
      if (!result.handled) throw new Error(`unhandled ${method} ${path}`)
      return result.body as any
    }
    const octy = (await call('GET', '/agents/lead')).lead
    const turn = async (messageId: string) => {
      const { channel } = await call('POST', '/channels', {
        kind: 'direct_agent',
        agentId: octy.id,
      })
      await call('POST', `/channels/${channel.id}/messages`, {
        messageId,
        bodySealed: await local.content.seal(messageId, 'prompt', 'hello'),
        leadTurn: true,
      })
      return store.leadTurnForMessage(messageId)!.intentId
    }
    const answered = async (intentId: string, step: string, status: number, body: unknown) =>
      (
        await call('POST', `/lead-turns/${intentId}/relay/${step}`, {
          answers: [answerOf(`pi-durable.lead.${step}`, status, body)],
        })
      ).leadTurn
    const prepare = (intentId: string, version: string) =>
      answered(intentId, 'prepare', 200, {
        data: {
          executionId: 'exe',
          attemptId: 'att',
          selectionRef: 'sel',
          selectionRevision: 1,
          preparationRef: `prep_${'a'.repeat(32)}`,
          childAllowance: {
            schemaVersion: 'pi-lead-child-allowance/v1',
            state: 'not_stated',
            executionPlanDigest: 'x',
            profile: { profileId: DEVICE_LEAD_PROFILE_PIN.profileId, profileVersionId: version },
          },
        },
      })
    const outage = (intentId: string) =>
      answered(intentId, 'status', 503, { error: { code: 'PI_LEAD_UNAVAILABLE' } })
    return { turn, prepare, outage }
  }

  test('a passing outage leaves a turn it prepared open', async () => {
    const { turn, prepare, outage } = await ownHost()
    const intentId = await turn('msg-1')
    expect((await prepare(intentId, profile('E'))).state).toBe('prepared')
    expect(await outage(intentId)).toMatchObject({
      state: 'prepared',
      availability: 'unavailable',
      reasonCode: 'RUNTIME_UNAVAILABLE',
    })
  })

  test('a turn an earlier host prepared fails once the host states another profile', async () => {
    const { turn, prepare, outage } = await ownHost()
    const [older, newer] = [await turn('msg-1'), await turn('msg-2')]
    await prepare(older, profile('E'))
    await prepare(newer, profile('F'))
    expect(await outage(older)).toMatchObject({ state: 'failed', reasonCode: 'RUNTIME_CHANGED' })
    expect((await outage(newer)).state).toBe('prepared')
  })

  test("the pin's profile tells an earlier host's turn before the host states its own", () => {
    const status = (letter: string, state = 'prepared') =>
      ({ state, childAllowance: { profile: { profileVersionId: profile(letter) } } }) as never
    expect(createServedProfile(undefined).current()).toBe(undefined)
    const served = createServedProfile(profile('F'))
    expect(served.current()).toBe(profile('F'))
    // An unanswered prepare returns the record as it was: that is no word of the host's.
    const before = status('E')
    served.prepared(before, before)
    expect(served.current()).toBe(profile('F'))
    served.prepared(before, status('G'))
    expect(served.current()).toBe(profile('G'))
  })
})

// adea#448: the bridge hands the window only the code, so the shell log is where the part that
// could not be read is named.
test('an events page that cannot be read is named in the log once, and still refused', async () => {
  const context = setup()
  const { first } = await heldBehindQuestion(context)
  const reason = 'event 0 (approval.requested): interaction.standingRule: unknown key'
  context.host.leadTurnEvents = async () => {
    throw new LeadTurnEventsError(reason)
  }
  const request = { dispatchId: 'dsp-1', messageId: 'msg-1', afterSeq: 0, waitMs: 0 }
  for (let read = 0; read < 2; read += 1)
    await expect(context.local.invoke('events', 'leadTurnEvents', [request])).rejects.toThrow(
      'LEAD_TURN_EVENTS_INVALID'
    )
  expect(context.logged.filter((line) => line.includes('could not be read'))).toEqual([
    `local agent: turn ${first.intentId} events could not be read (${reason})`,
  ])
})

test('a follow-up is not held behind a turn that timed out', async () => {
  const context = setup()
  const { first, second } = await heldBehindQuestion(context)
  context.store.saveLeadTurnStatus(first.intentId, {
    ...context.store.leadTurn(first.intentId)!.status,
    state: 'timed_out',
  })
  await pollFollowUp(context, second.intentId)
  expect(context.delivered).toEqual([second.intentId])
  expect(await context.local.invoke('turns', 'queued', [second.intentId])).toBe(false)
})

describe('messages whose own turns never ran', () => {
  const send = async (context: ReturnType<typeof setup>, channelId: string, id: string) =>
    context.call('POST', `/channels/${channelId}/messages`, {
      messageId: id,
      bodySealed: await context.local.content.seal(id, 'prompt', `say ${id}`),
      leadTurn: true,
    })
  /** What the host is given to read for a message's turn, once it is prepared. */
  const promptOf = async (context: ReturnType<typeof setup>, id: string) => {
    const { intentId } = context.store.leadTurnForMessage(id)!
    await context.local.invoke('turns', 'prepare', [intentId]).catch(() => undefined)
    return context.local.content.openField(id, 'prompt', context.prompts.get(intentId))
  }

  test('go with the next turn, once', async () => {
    const context = setup()
    const octy = (await context.call('GET', '/agents/lead')).body.lead
    const { id } = (
      await context.call('POST', '/channels', { kind: 'direct_agent', agentId: octy.id })
    ).body.channel
    // Sent quickly one after another: only the newest message's turn is there to start.
    for (const message of ['msg-1', 'msg-2', 'msg-3']) await send(context, id, message)
    expect(await promptOf(context, 'msg-3')).toBe('say msg-1\n\nsay msg-2\n\nsay msg-3')
    const third = context.store.leadTurnForMessage('msg-3')!
    context.store.saveLeadTurnStatus(third.intentId, {
      ...third.status,
      state: 'completed',
      dispatchId: 'dsp-3',
    })
    await send(context, id, 'msg-4')
    expect(await promptOf(context, 'msg-4')).toBe('say msg-4')
  })

  test('a follow-up replaced by a newer one while both waited is read with it', async () => {
    const context = setup()
    const { channel, first } = await heldBehindQuestion(context)
    await send(context, channel.id, 'msg-3')
    context.store.saveLeadTurnStatus(first.intentId, {
      ...context.store.leadTurn(first.intentId)!.status,
      state: 'completed',
    })
    expect(await promptOf(context, 'msg-3')).toBe('say msg-2\n\nsay msg-3')
  })
})

test('a turn too old to hand over reads as expired', async () => {
  const context = setup()
  const { first, second } = await heldBehindQuestion(context)
  context.store.saveLeadTurnStatus(first.intentId, { ...first.status, state: 'completed' })
  context.clock.now += 31 * 60_000
  const answer = (await context.local.invoke('turns', 'prepare', [second.intentId])) as any
  expect(answer.machineQueue).toEqual({ state: 'expired' })
  expect(answer.leadTurn.intentId).toBe(second.intentId)
  expect(context.delivered).toEqual([])
})

test('two windows releasing one held follow-up never put back a turn that already started', async () => {
  const context = setup()
  const { first, second } = await heldBehindQuestion(context)
  // One window's read of the earlier turn is still out while the other sees it finish and starts
  // the follow-up.
  let answerSlow!: () => void
  const slow = new Promise<void>((resolve) => (answerSlow = resolve))
  context.host.status = async () => {
    await slow
    throw refusal('pi-durable.lead.status', 'PI_LEAD_UNAVAILABLE')
  }
  const late = pollFollowUp(context, second.intentId)
  await new Promise((resolve) => setTimeout(resolve, 5))
  const started = { ...second.status, state: 'running', dispatchId: 'dsp-2' }
  context.store.saveLeadTurnStatus(second.intentId, started)
  answerSlow()
  await late
  expect(context.store.leadTurn(second.intentId)!.status).toMatchObject({
    state: 'running',
    dispatchId: 'dsp-2',
  })
  expect(first.intentId).not.toBe(second.intentId)
})

test('a stop that reaches the host after the turn finished leaves the turn as it finished', () => {
  const completed = { intentId: 'i', state: 'completed', availability: 'available' } as never
  for (const answer of [
    answerOf('pi-durable.lead.cancel', 503, { error: { code: 'PI_LEAD_UNAVAILABLE' } }),
    answerOf('pi-durable.lead.cancel', 200, { data: {} }),
  ])
    expect(
      recordLeadStep('cancel', completed, [answer] as never, {
        now: () => '2026-12-14T00:00:00.000Z',
        publish: () => 'never',
      })
    ).toEqual(completed)
})

test('a follow-up is not held behind a turn whose own host was replaced by a sign-in', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'local-agent-replaced-'))
  dirs.push(dir)
  const seed = Buffer.alloc(32, 7)
  const identity = derivePiDeviceIdentity(seed)
  const signedOut = deriveLocalPiDevicePairing(seed, identity)
  // The signed-in workspace's host: another workspace, node and store, on the same port.
  const signedIn = {
    ...deriveLocalPiDevicePairing(Buffer.alloc(32, 8), identity),
    assertionIssuer: 'https://adea.example/',
  }
  let pairing = signedOut
  const store = openLocalAgentStore(join(dir, 'replaced.sqlite'))
  const local = createLocalAgent({
    store,
    scope: () => ({ identity, pairing: signedOut }),
    host: () => ({ hostOrigin: 'http://127.0.0.1:3210', pairing, identity, ready: () => true }),
    fetchImpl: (async (input: string | URL | Request) =>
      new Response(null, {
        status: String(input).endsWith('/envelopes') ? 503 : 200,
      })) as unknown as typeof fetch,
  })
  const call = async (method: string, path: string, body?: unknown) =>
    (await local.request({ method, path: `${base}${path}`, body })) as { body: any }
  const octy = (await call('GET', '/agents/lead')).body.lead
  const channel = (await call('POST', '/channels', { kind: 'direct_agent', agentId: octy.id })).body
    .channel
  for (const id of ['msg-1', 'msg-2'])
    await call('POST', `/channels/${channel.id}/messages`, {
      messageId: id,
      bodySealed: await local.content.seal(id, 'prompt', `say ${id}`),
      leadTurn: true,
    })
  const first = store.leadTurnForMessage('msg-1')!
  const second = store.leadTurnForMessage('msg-2')!
  store.saveLeadTurnStatus(first.intentId, {
    ...first.status,
    state: 'running',
    dispatchId: 'dsp-1',
    runtimeNodeRefId: signedOut.runtimeNodeRefId,
  })
  // While its own host serves, the follow-up waits for the turn.
  await local.invoke('turns', 'prepare', [second.intentId]).catch(() => undefined)
  expect(await local.invoke('turns', 'queued', [second.intentId])).toBe(true)
  pairing = signedIn
  await local
    .invoke('turns', 'status', [second.intentId, store.leadTurn(second.intentId)!.status])
    .catch(() => undefined)
  expect(await local.invoke('turns', 'queued', [second.intentId])).toBe(false)
  // What became of the first turn is not known here, so nothing is said of it.
  expect(store.leadTurn(first.intentId)!.status).toMatchObject({ state: 'running' })
})

test('a follow-up is not held behind a turn no host can still be running', async () => {
  // The computer it ran on never came back, and the turn's time has passed.
  const late = setup()
  const { channel } = await heldBehindQuestion(late)
  late.clock.now += MAX_RELAY_INTENT_LIFETIME_MS + 1_000
  await late.call('POST', `/channels/${channel.id}/messages`, {
    messageId: 'msg-3',
    bodySealed: await late.local.content.seal('msg-3', 'prompt', 'say msg-3'),
    leadTurn: true,
  })
  const third = late.store.leadTurnForMessage('msg-3')!
  await late.local.invoke('turns', 'prepare', [third.intentId]).catch(() => undefined)
  expect(late.delivered).toEqual([third.intentId])

  // The clock ran a day ahead when the turn was sent, and was set right since.
  const ahead = setup()
  const { channel: aheadChannel } = await heldBehindQuestion(ahead)
  ahead.clock.now -= 24 * 60 * 60_000
  await ahead.call('POST', `/channels/${aheadChannel.id}/messages`, {
    messageId: 'msg-3',
    bodySealed: await ahead.local.content.seal('msg-3', 'prompt', 'say msg-3'),
    leadTurn: true,
  })
  const afterwards = ahead.store.leadTurnForMessage('msg-3')!
  await ahead.local.invoke('turns', 'prepare', [afterwards.intentId]).catch(() => undefined)
  expect(ahead.delivered).toContain(afterwards.intentId)

  // The computer it ran on was removed or revoked this one: nothing can read it any more.
  const removed = setup()
  const { second } = await heldBehindQuestion(removed)
  removed.paired[0]!.usable = false
  await pollFollowUp(removed, second.intentId)
  expect(removed.delivered).toEqual([second.intentId])
})

test("a turn is under way on this machine's own host until it ends or its time has passed", async () => {
  const dir = mkdtempSync(join(tmpdir(), 'local-agent-under-way-'))
  dirs.push(dir)
  const identity = derivePiDeviceIdentity(Buffer.alloc(32, 7))
  const pairing = deriveLocalPiDevicePairing(Buffer.alloc(32, 7), identity)
  const store = openLocalAgentStore(join(dir, 'under-way.sqlite'))
  let now = Date.now()
  const local = createLocalAgent({
    store,
    scope: () => ({ identity, pairing }),
    host: () => undefined,
    now: () => new Date(now),
  })
  const call = async (method: string, path: string, body?: unknown) =>
    ((await local.request({ method, path: `${base}${path}`, body })) as { body: any }).body
  const octy = (await call('GET', '/agents/lead')).lead
  const { channel } = await call('POST', '/channels', { kind: 'direct_agent', agentId: octy.id })
  await call('POST', `/channels/${channel.id}/messages`, {
    messageId: 'msg-1',
    bodySealed: await local.content.seal('msg-1', 'prompt', 'Hello'),
    leadTurn: true,
  })
  const { intentId, status } = store.leadTurnForMessage('msg-1')!
  const reads = (state: string) => {
    store.saveLeadTurnStatus(intentId, { ...status, state, runtimeNodeRefId: 'node-1' })
    return local.turnUnderWay('node-1')
  }
  for (const state of ['blocked', 'prepared', 'unknown', 'completed', 'cancelled'])
    expect(reads(state)).toBe(false)
  for (const state of ['starting', 'awaiting_input', 'running']) expect(reads(state)).toBe(true)
  expect(local.turnUnderWay('node-2')).toBe(false)
  now += 31 * 60_000
  expect(local.turnUnderWay('node-1')).toBe(false)
})

test('a second window preparing a turn that already started leaves it running', () => {
  const running = {
    intentId: 'i',
    state: 'running',
    availability: 'available',
    dispatchId: 'd',
  } as never
  const refused = answerOf('pi-durable.lead.prepare', 503, {
    error: { code: 'PI_LEAD_UNAVAILABLE' },
  })
  expect(
    recordLeadStep('prepare', running, [refused] as never, {
      now: () => '2026-12-14T00:00:00.000Z',
      publish: () => 'never',
    })
  ).toEqual(running)
})
