import { expect, test } from 'bun:test'
import {
  DEVICE_LEAD_PROFILE_PIN,
  LEAD_PROFILE_NOT_ON_DEVICE,
  LEAD_TURN_MACHINE_AUTHORITY_INVALID,
  LEAD_TURN_MESSAGE_CONFLICT,
} from '@adea-ai/types'
import type { ApiLeadTurnStatus } from '../../src/lead-turns'
import { RelayLeadError } from '../../src/relay-lead'
import { createRelayLeadTurn, RELAY_START_OFFLINE_WAITS_MS } from '../../src/relay-lead-turn'

const workspaceId = '6f1c2b8e-1d2a-4c3b-9a8d-7e6f5a4b3c2d'
const intentId = '0f8e7d6c-5b4a-4c3d-8e2f-1a0b9c8d7e6f'
const admittedAt = '2026-10-30T12:00:00.000Z'
const answer = (operation: string) => ({ operation, result: { signed: operation }, plaintext: 'p' })
const base: ApiLeadTurnStatus = {
  schemaVersion: 'adea-lead-turn/v1',
  intentId,
  messageId: 'm',
  state: 'prepared',
  availability: 'available',
}

function adea(
  pin: Readonly<{ profileId: string; profileVersion: string }> = DEVICE_LEAD_PROFILE_PIN,
  conversationProjectId?: string
) {
  const recorded: { path: string; answers: unknown }[] = []
  const request = async <T>(path: string, init: RequestInit): Promise<T> => {
    if (path.endsWith('/relay-intent'))
      return {
        intent: { intentId, workspaceId: 'wsp', projectId: null, ...pin },
        admittedAt,
        ...(conversationProjectId ? { conversationProjectId } : {}),
      } as T
    if (init.method === 'GET') return { leadTurn: base } as T
    recorded.push({ path, answers: JSON.parse(String(init.body)).answers })
    return { leadTurn: base } as T
  }
  return { recorded, request }
}

test('each step relays the machine signed answers to Adea in order', async () => {
  const server = adea()
  const calls: string[] = []
  const lead = {
    collectPrepare: async () => null,
    deliverIntent: async (intent: { intentId: string }) => {
      calls.push(`intent:${intent.intentId}`)
    },
    prepare: async (id: string, issuedAt?: string) => {
      calls.push(`prepare:${id}:${issuedAt}`)
      return { data: {}, answer: answer('pi-durable.lead.prepare') }
    },
    funding: async () => ({ data: {}, answer: answer('model-selection.funding.get') }),
    dispatch: async (_id: string, _ref: string, issuedAt?: string) => {
      calls.push(`dispatch:${issuedAt}`)
      return { data: {}, answer: answer('pi-durable.lead.dispatch') }
    },
    status: async () => ({
      data: { state: 'completed' },
      answer: answer('pi-durable.lead.status'),
    }),
    leadPublication: async () => ({
      data: {},
      answer: answer('pi-durable.lead.publication.current'),
    }),
    cancel: async () => {
      throw new RelayLeadError('MODEL_BUDGET_EXHAUSTED', 409, answer('pi-durable.lead.cancel'))
    },
  }
  const turn = createRelayLeadTurn({
    request: server.request,
    workspaceId,
    lead: lead as never,
  })
  await turn.prepare(intentId)
  // The machine receives the intent before it is asked to prepare it, at the admission instant.
  expect(calls).toEqual([`intent:${intentId}`, `prepare:${intentId}:${admittedAt}`])
  const prepared = {
    ...base,
    executionId: 'exe',
    attemptId: 'att',
    selectionRef: 'msel',
    selectionRevision: 1,
    preparationRef: 'prep',
  }
  await turn.start(intentId, prepared)
  expect(calls.at(-1)).toBe(`dispatch:${admittedAt}`)
  await turn.status(intentId, { ...prepared, dispatchId: 'dsp', state: 'running' })
  // A refusal is relayed too, so Adea records the machine's own reason.
  await turn.cancel(intentId, { ...prepared, dispatchId: 'dsp', state: 'running' })
  expect(server.recorded.map(({ path, answers }) => [path.split('/').pop(), answers])).toEqual([
    ['prepare', [answer('pi-durable.lead.prepare')]],
    ['dispatch', [answer('model-selection.funding.get'), answer('pi-durable.lead.dispatch')]],
    ['status', [answer('pi-durable.lead.status'), answer('pi-durable.lead.publication.current')]],
    ['cancel', [answer('pi-durable.lead.cancel')]],
  ])
  // A turn that was never prepared cannot start.
  await expect(turn.start(intentId, base)).rejects.toThrow('RELAY_LEAD_NOT_PREPARED')
})

test('a prepared turn is read on its machine, so Adea records it as live; offline, Adea’s record stands', async () => {
  const server = adea()
  let online = true
  const lead = {
    collectPrepare: async () => null,
    lookup: async () => {
      if (!online) throw Object.assign(new Error('offline'), { code: 'RELAY_DEVICE_OFFLINE' })
      return { data: { receipt: null }, answer: answer('pi-durable.lead.lookup') }
    },
  }
  const turn = createRelayLeadTurn({ request: server.request, workspaceId, lead: lead as never })
  const prepared: ApiLeadTurnStatus = {
    ...base,
    availability: 'unavailable',
    reasonCode: 'ADMISSION_SERVICE_UNAVAILABLE',
  }
  expect((await turn.status(intentId, prepared)).leadTurn).toEqual(base)
  expect(server.recorded.map(({ path, answers }) => [path.split('/').pop(), answers])).toEqual([
    ['status', [answer('pi-durable.lead.lookup')]],
  ])
  online = false
  expect((await turn.status(intentId, prepared)).leadTurn).toEqual(prepared)
  expect(server.recorded).toHaveLength(1)
  // An unprepared turn is still Adea's record alone.
  const blocked: ApiLeadTurnStatus = { ...base, state: 'blocked' }
  expect((await turn.status(intentId, blocked)).leadTurn).toEqual(blocked)
  expect(server.recorded).toHaveLength(1)
})

test('a start its machine never got can be started again; a lost answer still waits', async () => {
  const sent: ApiLeadTurnStatus = { ...base, state: 'dispatch_pending' }
  let receipt: unknown = null
  const lead = {
    collectPrepare: async () => null,
    lookup: async () => ({ data: { receipt }, answer: answer('pi-durable.lead.lookup') }),
  }
  const turn = createRelayLeadTurn({
    request: async <T>() => ({ leadTurn: sent }) as T,
    workspaceId,
    lead: lead as never,
  })
  expect((await turn.status(intentId, sent)).leadTurn).toEqual({ ...sent, state: 'prepared' })
  // The next read asks again, and Adea's own record still says the start is not settled.
  expect((await turn.status(intentId, { ...sent, state: 'prepared' })).leadTurn.state).toBe(
    'prepared'
  )
  // A receipt Adea could not bind yet, or an answer without one, proves nothing.
  for (const unproven of [{ state: 'dispatching' }, undefined]) {
    receipt = unproven
    expect((await turn.status(intentId, sent)).leadTurn).toEqual(sent)
  }
})

test('child jobs are read and cancelled on the machine, then recorded with what was asked', async () => {
  const bodies: { path: string; body: Record<string, unknown> }[] = []
  const asked: unknown[] = []
  const lead = {
    children: async (dispatchId: string, page: unknown) => {
      asked.push(['children', dispatchId, page])
      return { data: {}, answer: answer('pi-durable.lead.children') }
    },
    childCancel: async (dispatchId: string, delegationId: string, issuedAt: string) => {
      asked.push(['child-cancel', dispatchId, delegationId, issuedAt])
      return { data: {}, answer: answer('pi-durable.lead.child-cancel') }
    },
  }
  const turn = createRelayLeadTurn({
    request: async <T>(path: string, init: RequestInit) => {
      bodies.push({ path, body: JSON.parse(String(init.body)) })
      return {} as T
    },
    workspaceId,
    lead: lead as never,
    now: () => new Date(admittedAt),
  })
  const running = { ...base, dispatchId: 'dsp', state: 'running' as const }
  const delegationId = 'dlg_01JABCDEFGHJKMNPQRSTVWXYZ0'
  await turn.children(intentId, running, { limit: 50 })
  await turn.childCancel(intentId, running, delegationId)
  expect(asked).toEqual([
    ['children', 'dsp', { limit: 50 }],
    ['child-cancel', 'dsp', delegationId, admittedAt],
  ])
  expect(bodies.map(({ path, body }) => [path.split('/').pop(), body])).toEqual([
    ['children', { page: { limit: 50 }, answers: [answer('pi-durable.lead.children')] }],
    ['child-cancel', { delegationId, answers: [answer('pi-durable.lead.child-cancel')] }],
  ])
  // A turn that never reached its machine has no children there.
  await expect(turn.children(intentId, base)).rejects.toThrow('RELAY_LEAD_NOT_DISPATCHED')
})

test('finished children are delivered with the page and one publication per published child', async () => {
  const bodies: { path: string; body: Record<string, unknown> }[] = []
  const published = 'dlg_01JABCDEFGHJKMNPQRSTVWXYZ0'
  const running = 'dlg_01JABCDEFGHJKMNPQRSTVWXYZ1'
  const lead = {
    children: async (_dispatchId: string, page: unknown) => {
      expect(page).toEqual({ limit: 256 })
      return {
        data: {
          children: [
            { delegationId: published, outcome: { publication: { status: 'published' } } },
            { delegationId: running },
          ],
        },
        answer: answer('pi-durable.lead.children'),
      }
    },
    childPublication: async (_d: string, ref: string, delegationId: string) => ({
      data: {},
      answer: { ...answer('pi-durable.child.publication.current'), delegationId, ref },
    }),
  }
  const turn = createRelayLeadTurn({
    request: async <T>(path: string, init: RequestInit) => {
      bodies.push({ path, body: JSON.parse(String(init.body)) })
      return { published: 1 } as T
    },
    workspaceId,
    lead: lead as never,
  })
  const current = {
    ...base,
    dispatchId: 'dsp',
    preparationRef: 'prep',
    state: 'completed' as const,
  }
  expect(await turn.publishChildren(intentId, current)).toEqual({ published: 1 })
  expect(bodies).toEqual([
    {
      path: `/v1/workspaces/${workspaceId}/lead-turns/${intentId}/relay/child-publication`,
      body: {
        answers: [
          answer('pi-durable.lead.children'),
          {
            ...answer('pi-durable.child.publication.current'),
            delegationId: published,
            ref: 'prep',
          },
        ],
      },
    },
  ])
})

const prepared = {
  ...base,
  executionId: 'exe',
  attemptId: 'att',
  selectionRef: 'msel',
  selectionRevision: 1,
  preparationRef: 'prep',
}

test('a lead pinned to a profile the machine cannot run is refused before any machine call', async () => {
  for (const pin of [
    { profileId: 'prf_hosted', profileVersion: DEVICE_LEAD_PROFILE_PIN.profileVersion },
    { profileId: DEVICE_LEAD_PROFILE_PIN.profileId, profileVersion: 'pfv_other' },
  ]) {
    const server = adea(pin)
    const asked: string[] = []
    const ask = (name: string) => async () => {
      asked.push(name)
      return { data: {}, answer: answer(name) }
    }
    const turn = createRelayLeadTurn({
      request: server.request,
      workspaceId,
      lead: {
        deliverIntent: ask('intent'),
        prepare: ask('prepare'),
        funding: ask('funding'),
        dispatch: ask('dispatch'),
      } as never,
    })
    for (const step of [() => turn.prepare(intentId), () => turn.start(intentId, prepared)]) {
      const error = await step().catch((caught: unknown) => caught)
      expect(error).toBeInstanceOf(RelayLeadError)
      expect((error as RelayLeadError).code).toBe(LEAD_PROFILE_NOT_ON_DEVICE)
    }
    expect(asked).toEqual([])
    expect(server.recorded).toEqual([])
  }
})

test('an Agent re-pinned during an active attempt is never re-handed to the machine: start is refused and a dispatched run keeps its pin', async () => {
  // Adea pins the profile into the admitted intent. Once the Agent is re-pinned, Adea no longer
  // hands out that intent (its current evidence is a version conflict), so the session cannot
  // carry either the old or the new profile into a later step.
  const server = adea()
  let repinned = false
  let served: unknown
  const request = async <T>(path: string, init: RequestInit): Promise<T> => {
    if (repinned && path.endsWith('/relay-intent'))
      throw Object.assign(new Error('Lead turn version conflict'), { status: 409 })
    const response = await server.request<T>(path, init)
    if (path.endsWith('/relay-intent')) served = (response as { intent: unknown }).intent
    return response
  }
  const asked: string[] = []
  const ask =
    (name: string, data: Record<string, unknown> = {}) =>
    async () => {
      asked.push(name)
      return { data, answer: answer(name) }
    }
  const delivered: unknown[] = []
  const turn = createRelayLeadTurn({
    request,
    workspaceId,
    lead: {
      collectPrepare: async () => null,
      deliverIntent: async (intent: unknown) => {
        delivered.push(intent)
      },
      prepare: ask('prepare'),
      funding: ask('funding'),
      dispatch: ask('dispatch'),
      status: ask('status', { state: 'running' }),
    } as never,
  })
  await turn.prepare(intentId)
  // The machine gets exactly the admitted intent Adea served, with its pinned profile.
  expect(served).toMatchObject({ intentId, workspaceId: 'wsp', ...DEVICE_LEAD_PROFILE_PIN })
  expect(delivered).toEqual([served])
  repinned = true
  await expect(turn.start(intentId, prepared)).rejects.toThrow('version conflict')
  await expect(turn.prepare(intentId)).rejects.toThrow('version conflict')
  expect(asked).toEqual(['prepare'])
  expect(server.recorded.map(({ path }) => path.split('/').pop())).toEqual(['prepare'])
  // A run the machine already dispatched is only read by its dispatch id: no intent, and so no
  // profile, is fetched or delivered again while it runs.
  await turn.status(intentId, { ...prepared, dispatchId: 'dsp', state: 'running' })
  expect(asked).toEqual(['prepare', 'status'])
  expect(delivered).toHaveLength(1)
})

test("the Pi host's profile refusals are recorded, then read as the lead-profile state", async () => {
  for (const code of ['PI_HOST_PROFILE_NOT_PUBLISHED', 'PI_PRODUCTION_PROFILE_UNAVAILABLE']) {
    const server = adea()
    const refuse = (operation: string) => async () => {
      throw new RelayLeadError(code, 409, answer(operation))
    }
    const turn = createRelayLeadTurn({
      request: server.request,
      workspaceId,
      lead: {
        collectPrepare: async () => null,
        deliverIntent: async () => {},
        prepare: refuse('pi-durable.lead.prepare'),
        funding: async () => ({ data: {}, answer: answer('model-selection.funding.get') }),
        dispatch: refuse('pi-durable.lead.dispatch'),
      } as never,
    })
    await expect(turn.prepare(intentId)).rejects.toThrow(LEAD_PROFILE_NOT_ON_DEVICE)
    await expect(turn.start(intentId, prepared)).rejects.toThrow(LEAD_PROFILE_NOT_ON_DEVICE)
    // Adea still records the machine's own signed refusal.
    expect(server.recorded.map(({ path, answers }) => [path.split('/').pop(), answers])).toEqual([
      ['prepare', [answer('pi-durable.lead.prepare')]],
      ['dispatch', [answer('model-selection.funding.get'), answer('pi-durable.lead.dispatch')]],
    ])
  }
})

test("the Pi host's refused machine authority is recorded, then read as its own final state", async () => {
  // The 2026-11-27 Mac cert, run 6: a profile restored from a file-level copy does not inherit the
  // device's canonical authority (by design), so its prepare is refused with
  // PI_CANONICAL_AUTHORITY_REJECTED. It used to read as a generic failure and sit at Preparing.
  const server = adea()
  const refuse = (operation: string) => async () => {
    throw new RelayLeadError('PI_CANONICAL_AUTHORITY_REJECTED', 403, answer(operation))
  }
  const turn = createRelayLeadTurn({
    request: server.request,
    workspaceId,
    lead: {
      collectPrepare: async () => null,
      deliverIntent: async () => {},
      prepare: refuse('pi-durable.lead.prepare'),
      funding: async () => ({ data: {}, answer: answer('model-selection.funding.get') }),
      dispatch: refuse('pi-durable.lead.dispatch'),
    } as never,
  })
  await expect(turn.prepare(intentId)).rejects.toThrow(LEAD_TURN_MACHINE_AUTHORITY_INVALID)
  await expect(turn.start(intentId, prepared)).rejects.toThrow(LEAD_TURN_MACHINE_AUTHORITY_INVALID)
  expect(server.recorded.map(({ path, answers }) => [path.split('/').pop(), answers])).toEqual([
    ['prepare', [answer('pi-durable.lead.prepare')]],
    ['dispatch', [answer('model-selection.funding.get'), answer('pi-durable.lead.dispatch')]],
  ])
  // Refused when the intent is handed over, the same state.
  const handover = createRelayLeadTurn({
    request: adea().request,
    workspaceId,
    lead: {
      collectPrepare: async () => null,
      deliverIntent: async () => {
        throw new RelayLeadError(
          'PI_CANONICAL_AUTHORITY_REJECTED',
          403,
          answer('relay.lead-intent')
        )
      },
    } as never,
  })
  await expect(handover.prepare(intentId)).rejects.toThrow(LEAD_TURN_MACHINE_AUTHORITY_INVALID)
})

test('any other machine refusal keeps its own code', async () => {
  const server = adea()
  const turn = createRelayLeadTurn({
    request: server.request,
    workspaceId,
    lead: {
      collectPrepare: async () => null,
      deliverIntent: async () => {},
      prepare: async () => {
        throw new RelayLeadError('MODEL_BUDGET_EXHAUSTED', 409, answer('pi-durable.lead.prepare'))
      },
    } as never,
  })
  expect(await turn.prepare(intentId)).toEqual({
    leadTurn: base,
    machineRefusal: 'MODEL_BUDGET_EXHAUSTED',
  })
})

const refusingLead = (code: string) =>
  ({
    collectPrepare: async () => null,
    deliverIntent: async () => {},
    prepare: async () => {
      throw new RelayLeadError(code, 409, answer('pi-durable.lead.prepare'))
    },
  }) as never

test('a refusal Adea records as unavailable keeps the machine code for the turn to show (adea#454)', async () => {
  const blocked: ApiLeadTurnStatus = {
    ...base,
    state: 'blocked',
    availability: 'unavailable',
    reasonCode: 'RUNTIME_UNAVAILABLE',
  }
  const server =
    (recorded: ApiLeadTurnStatus) =>
    async <T>(path: string, init: RequestInit) => {
      if (path.endsWith('/relay-intent'))
        return {
          intent: { intentId, workspaceId: 'wsp', projectId: null, ...DEVICE_LEAD_PROFILE_PIN },
          admittedAt,
        } as T
      void init
      return { leadTurn: recorded } as T
    }
  const refused = createRelayLeadTurn({
    request: server(blocked),
    workspaceId,
    lead: refusingLead('PI_LEAD_WORKSPACE_SCOPE_UNSUPPORTED'),
  })
  expect(await refused.prepare(intentId)).toEqual({
    leadTurn: blocked,
    machineRefusal: 'PI_LEAD_WORKSPACE_SCOPE_UNSUPPORTED',
  })
  // A readiness refusal reads as its own reason already, so nothing is added.
  const notReady = { ...blocked, reasonCode: 'MODEL_NOT_READY' as const }
  const readiness = createRelayLeadTurn({
    request: server(notReady),
    workspaceId,
    lead: refusingLead('PI_LEAD_MODEL_NOT_READY'),
  })
  expect(await readiness.prepare(intentId)).toEqual({ leadTurn: notReady })
})

test('a turn for an offline machine is queued there, and its answer is relayed only while fresh', async () => {
  const server = adea()
  const calls: string[] = []
  let clock = Date.parse('2026-10-30T12:01:00.000Z')
  let online = false
  let kept:
    | { state: 'queued'; expiresAt: string }
    | { state: 'answered'; answeredAt: string }
    | null = null
  const offline = Object.assign(new Error('RELAY_DEVICE_OFFLINE'), {
    code: 'RELAY_DEVICE_OFFLINE',
    status: 409,
  })
  const lead = {
    deliverIntent: async () => {
      calls.push('intent')
      if (!online) throw offline
    },
    prepare: async (id: string, issuedAt?: string) => {
      calls.push(`prepare:${id}:${issuedAt}`)
      return { data: {}, answer: answer('pi-durable.lead.prepare') }
    },
    queuePrepare: async (intent: { intentId: string }, issuedAt: string) => {
      calls.push(`queue:${intent.intentId}:${issuedAt}`)
      kept = { state: 'queued', expiresAt: '2026-10-30T12:15:00.000Z' }
      return kept
    },
    preparing: async () => kept !== null,
    collectPrepare: async () => {
      const current = kept
      if (current?.state !== 'answered') return current
      kept = null
      return {
        ...current,
        result: async () => ({ data: {}, answer: answer('pi-durable.lead.prepare (queued)') }),
      }
    },
  }
  const turn = createRelayLeadTurn({
    request: server.request,
    workspaceId,
    lead: lead as never,
    now: () => new Date(clock),
  })
  const blocked = { ...base, state: 'blocked' as const }

  // Offline: the turn waits for that machine, queued; nothing is recorded or sent elsewhere.
  expect((await turn.prepare(intentId)).machineQueue).toEqual({
    state: 'queued',
    expiresAt: '2026-10-30T12:15:00.000Z',
  })
  expect(calls).toEqual(['intent', `queue:${intentId}:${admittedAt}`])
  expect(await turn.queued(intentId)).toBe(true)
  // Asking again, or reading its status, collects the same queued prepare: no second one.
  expect((await turn.prepare(intentId)).machineQueue?.state).toBe('queued')
  expect((await turn.status(intentId, blocked)).machineQueue?.state).toBe('queued')
  expect(calls).toHaveLength(2)
  expect(server.recorded).toEqual([])

  // The machine came back and answered 80 s ago: that answer is fresh, so it is relayed as it is.
  clock = Date.parse('2026-10-30T12:10:20.000Z')
  kept = { state: 'answered', answeredAt: '2026-10-30T12:09:00.000Z' }
  expect((await turn.status(intentId, blocked)).machineQueue).toBeUndefined()
  expect(server.recorded).toEqual([
    {
      path: `/v1/workspaces/${workspaceId}/lead-turns/${intentId}/relay/prepare`,
      answers: [answer('pi-durable.lead.prepare (queued)')],
    },
  ])
  expect(await turn.queued(intentId)).toBe(false)

  // An answer collected long after the machine gave it is asked for again, live: freshness counts
  // from when the machine answered, not from when the command was queued.
  server.recorded.length = 0
  calls.length = 0
  online = true
  kept = { state: 'answered', answeredAt: '2026-10-30T12:09:00.000Z' }
  clock = Date.parse('2026-10-30T12:12:00.000Z')
  await turn.status(intentId, blocked)
  expect(calls).toEqual(['intent', `prepare:${intentId}:${admittedAt}`])
  expect(server.recorded.map(({ answers }) => answers)).toEqual([
    [answer('pi-durable.lead.prepare')],
  ])
})

test('a queued turn whose machine restarted before its answer left prepares live', async () => {
  const server = adea()
  const calls: string[] = []
  const lead = {
    preparing: async () => true,
    collectPrepare: async () => {
      throw new RelayLeadError('RELAY_ENVELOPE_REPLAYED', 0)
    },
    deliverIntent: async () => void calls.push('intent'),
    prepare: async (id: string, issuedAt?: string) => {
      calls.push(`prepare:${id}:${issuedAt}`)
      return { data: {}, answer: answer('pi-durable.lead.prepare') }
    },
  }
  const turn = createRelayLeadTurn({
    request: server.request,
    workspaceId,
    lead: lead as never,
    now: () => new Date(admittedAt),
  })
  await turn.status(intentId, { ...base, state: 'blocked' as const })
  expect(calls).toEqual(['intent', `prepare:${intentId}:${admittedAt}`])
  expect(server.recorded).toHaveLength(1)
})

test('a queued turn whose machine never came back reads as expired, with nothing run', async () => {
  const server = adea()
  const lead = {
    preparing: async () => true,
    collectPrepare: async () => {
      throw new RelayLeadError('RELAY_COMMAND_EXPIRED', 0)
    },
  }
  const turn = createRelayLeadTurn({ request: server.request, workspaceId, lead: lead as never })
  expect((await turn.status(intentId, { ...base, state: 'blocked' })).machineQueue).toEqual({
    state: 'expired',
  })
  expect(server.recorded).toEqual([])
})

test('a conversation’s project goes to the lead client beside the intent, which decides', async () => {
  const conversationProjectId = '7a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d'
  const server = adea(DEVICE_LEAD_PROFILE_PIN, conversationProjectId)
  const delivered: unknown[] = []
  const turn = createRelayLeadTurn({
    request: server.request,
    workspaceId,
    lead: {
      collectPrepare: async () => null,
      deliverIntent: async (...input: unknown[]) => {
        delivered.push(input)
      },
      prepare: async () => ({ data: {}, answer: answer('pi-durable.lead.prepare') }),
    } as never,
  })
  await turn.prepare(intentId)
  // Adea's intent itself never names the project; the lead client adds it for a machine that
  // advertises it.
  expect(delivered).toEqual([
    [
      { intentId, workspaceId: 'wsp', projectId: null, ...DEVICE_LEAD_PROFILE_PIN },
      { conversationProjectId },
    ],
  ])
})

test('an intent refused as expired, here or by the machine, reads as expired with nothing recorded', async () => {
  for (const refusal of [
    new RelayLeadError('RELAY_INTENT_EXPIRED', 0),
    new RelayLeadError('RELAY_INTENT_EXPIRED', 410, answer('relay.lead-intent')),
  ]) {
    const server = adea()
    const preparedIds: string[] = []
    const lead = {
      collectPrepare: async () => null,
      deliverIntent: async () => {
        throw refusal
      },
      prepare: async (id: string) => {
        preparedIds.push(id)
        return { data: {}, answer: answer('pi-durable.lead.prepare') }
      },
    }
    const turn = createRelayLeadTurn({ request: server.request, workspaceId, lead: lead as never })
    expect((await turn.prepare(intentId)).machineQueue).toEqual({ state: 'expired' })
    expect(preparedIds).toEqual([])
    expect(server.recorded).toEqual([])
  }
  // Offline, and too old to queue: expired too, never a generic failure.
  const server = adea()
  const lead = {
    collectPrepare: async () => null,
    deliverIntent: async () => {
      throw Object.assign(new Error('RELAY_DEVICE_OFFLINE'), { code: 'RELAY_DEVICE_OFFLINE' })
    },
    queuePrepare: async () => {
      throw new RelayLeadError('RELAY_INTENT_EXPIRED', 0)
    },
  }
  const turn = createRelayLeadTurn({ request: server.request, workspaceId, lead: lead as never })
  expect((await turn.prepare(intentId)).machineQueue).toEqual({ state: 'expired' })
  expect(server.recorded).toEqual([])
})

test('a machine that already holds a turn for the message reads as that state, with nothing prepared', async () => {
  const conflict = new RelayLeadError(
    'RELAY_MESSAGE_INTENT_CONFLICT',
    409,
    answer('relay.lead-intent')
  )
  for (const lead of [
    {
      collectPrepare: async () => null,
      deliverIntent: async () => {
        throw conflict
      },
    },
    {
      collectPrepare: async () => null,
      deliverIntent: async () => {
        throw Object.assign(new Error('RELAY_DEVICE_OFFLINE'), { code: 'RELAY_DEVICE_OFFLINE' })
      },
      queuePrepare: async () => {
        throw conflict
      },
    },
    {
      collectPrepare: async () => {
        throw conflict
      },
    },
  ]) {
    const server = adea()
    const preparedIds: string[] = []
    const turn = createRelayLeadTurn({
      request: server.request,
      workspaceId,
      lead: {
        ...lead,
        prepare: async (id: string) => {
          preparedIds.push(id)
          return { data: {}, answer: answer('pi-durable.lead.prepare') }
        },
      } as never,
    })
    const refusal = await turn.prepare(intentId).catch((error: unknown) => error)
    expect(refusal).toBeInstanceOf(RelayLeadError)
    expect(refusal).toMatchObject({ code: LEAD_TURN_MESSAGE_CONFLICT, status: 409 })
    expect(preparedIds).toEqual([])
    expect(server.recorded).toEqual([])
  }
})

test('reloaded final lead refusal does not request publication again', async () => {
  const server = adea()
  let reads = 0
  const lead = {
    status: async () => ({
      data: { state: 'completed' },
      answer: answer('pi-durable.lead.status'),
    }),
    leadPublication: async () => {
      reads++
      throw new Error('must not poll retained refusal')
    },
  }
  const relay = createRelayLeadTurn({ workspaceId, request: server.request, lead } as Parameters<
    typeof createRelayLeadTurn
  >[0])
  const current = {
    ...base,
    state: 'completed' as const,
    dispatchId: 'dispatch',
    preparationRef: 'prep',
    publicationRefusal: {
      code: 'PI_LEAD_PUBLICATION_REFUSED' as const,
      reasonCode: 'RESULT_NOT_PUBLISHABLE',
      refusalId: `sha256:${'a'.repeat(64)}`,
    },
  }
  await relay.status(intentId, current)
  await relay.status(intentId, structuredClone(current))
  expect(reads).toBe(0)
  expect(server.recorded).toHaveLength(2)
})

test('child refusal retained after reload skips only that child publication', async () => {
  const server = adea()
  const reads: string[] = []
  const lead = {
    children: async () => ({
      data: {
        children: ['first', 'second'].map((delegationId) => ({
          delegationId,
          outcome: { publication: { status: 'published' } },
        })),
      },
      answer: answer('pi-durable.lead.children'),
    }),
    childPublication: async (_dispatch: string, _prep: string, id: string) => {
      reads.push(id)
      return { data: {}, answer: answer('pi-durable.child.publication.current') }
    },
  }
  const relay = createRelayLeadTurn({ workspaceId, request: server.request, lead } as Parameters<
    typeof createRelayLeadTurn
  >[0])
  const current = {
    ...base,
    dispatchId: 'dispatch',
    preparationRef: 'prep',
    childPublicationRefusals: [
      {
        delegationId: 'first',
        code: 'PI_CHILD_PUBLICATION_REFUSED' as const,
        reasonCode: 'RESULT_NOT_PUBLISHABLE',
        refusalId: `sha256:${'a'.repeat(64)}`,
      },
    ],
  }
  await relay.publishChildren(intentId, structuredClone(current))
  expect(reads).toEqual(['second'])
})

test('a group turn’s context is composed by this session and handed beside the intent', async () => {
  const conversationRef = `conv_${'b'.repeat(64)}`
  const request = async <T>(path: string, _init: RequestInit): Promise<T> => {
    if (path.endsWith('/relay-intent'))
      return {
        intent: {
          intentId,
          workspaceId: 'wsp',
          projectId: null,
          messageRef: 'message:trigger-1',
          ...DEVICE_LEAD_PROFILE_PIN,
        },
        admittedAt,
        conversationRef,
      } as T
    return { leadTurn: base } as T
  }
  const asked: unknown[] = []
  const besides: { conversationRef?: string; context?: string }[] = []
  const lead = {
    collectPrepare: async () => null,
    deliverIntent: async (
      _intent: unknown,
      beside: { conversationRef?: string; leadContext?: () => Promise<string | undefined> }
    ) => {
      besides.push({
        ...(beside.conversationRef ? { conversationRef: beside.conversationRef } : {}),
        ...(beside.leadContext ? { context: await beside.leadContext() } : {}),
      })
    },
    prepare: async () => ({ data: {}, answer: answer('pi-durable.lead.prepare') }),
  }
  const turn = createRelayLeadTurn({
    request,
    workspaceId,
    lead: lead as never,
    leadContext: async (target) => {
      asked.push(target)
      return '{"schemaVersion":"lead-context/v1"}'
    },
  })
  await turn.prepare(intentId)
  expect(asked).toEqual([{ intentId, messageId: 'trigger-1' }])
  expect(besides).toEqual([{ conversationRef, context: '{"schemaVersion":"lead-context/v1"}' }])

  // A group's other Agent runs under an id of its own; the context is read from what asked it.
  const askedAgent = createRelayLeadTurn({
    request: async <T>(path: string, init: RequestInit): Promise<T> => {
      const read = await request<Record<string, unknown>>(path, init)
      return (
        path.endsWith('/relay-intent') ? { ...read, triggerMessageId: 'asked-by' } : read
      ) as T
    },
    workspaceId,
    lead: lead as never,
    leadContext: async (target) => {
      expect(target).toEqual({ intentId, messageId: 'asked-by' })
      return 'for-ada'
    },
  })
  await askedAgent.prepare(intentId)
  expect(besides.pop()).toEqual({ conversationRef, context: 'for-ada' })

  // Without a conversation reference there is no session to carry a context, so none is asked for.
  const plain = createRelayLeadTurn({
    request: adea().request,
    workspaceId,
    lead: lead as never,
    leadContext: async (target) => {
      asked.push(target)
      return 'unused'
    },
  })
  await plain.prepare(intentId)
  expect(asked).toHaveLength(1)
  expect(besides.at(-1)).toEqual({})
})

const never = () => new Promise<never>(() => {})

test('each prepare step that never answers is refused with its own code (adea#454)', async () => {
  const handover = {
    intent: { intentId, workspaceId: 'wsp', projectId: null, ...DEVICE_LEAD_PROFILE_PIN },
    admittedAt,
  }
  const request = async <T>(path: string) =>
    (path.endsWith('/relay-intent') ? handover : { leadTurn: base }) as T
  const stepTimeoutMs = { adea: 15, store: 15, machine: 15 }
  const refusal = (lead: unknown, read = request) =>
    createRelayLeadTurn({ request: read, workspaceId, lead: lead as never, stepTimeoutMs })
      .prepare(intentId)
      .then(
        () => 'answered',
        (error: unknown) => (error as { code?: string }).code
      )
  // Adea's handover read.
  expect(await refusal({}, never)).toBe('RELAY_INTENT_READ_TIMEOUT')
  // This browser's queue of commands for an offline machine: a stuck store keeps nothing to
  // collect, so the prepare goes on live and reaches the machine.
  expect(
    await refusal({ collectPrepare: never, deliverIntent: async () => {}, prepare: never })
  ).toBe('RELAY_PREPARE_TIMEOUT')
  // Handing the machine the intent.
  expect(await refusal({ collectPrepare: async () => null, deliverIntent: never })).toBe(
    'RELAY_INTENT_DELIVERY_TIMEOUT'
  )
  // The machine's prepare.
  expect(
    await refusal({
      collectPrepare: async () => null,
      deliverIntent: async () => {},
      prepare: never,
    })
  ).toBe('RELAY_PREPARE_TIMEOUT')
  // A status read never waits on the queue store: nothing kept is the answer.
  const turn = createRelayLeadTurn({
    request,
    workspaceId,
    lead: { preparing: never } as never,
    stepTimeoutMs,
  })
  expect(await turn.queued(intentId)).toBe(false)
})

const bareAnswer = async () => ({ data: {}, answer: { operation: 'answered' } })

test('a start whose funding read or dispatch never answers is refused with its own code (adea#454)', async () => {
  const handover = {
    intent: { intentId, workspaceId: 'wsp', projectId: null, ...DEVICE_LEAD_PROFILE_PIN },
    admittedAt,
  }
  const request = async <T>(path: string) =>
    (path.endsWith('/relay-intent') ? handover : { leadTurn: base }) as T
  const start = (lead: unknown) =>
    createRelayLeadTurn({
      request,
      workspaceId,
      lead: lead as never,
      stepTimeoutMs: { adea: 15, store: 15, machine: 15 },
    })
      .start(intentId, prepared)
      .then(
        () => 'started',
        (error: unknown) => (error as { code?: string }).code
      )
  // The funding read: the dispatch is never sent.
  let dispatched = false
  expect(
    await start({
      funding: never,
      dispatch: async () => {
        dispatched = true
        return bareAnswer()
      },
    })
  ).toBe('RELAY_FUNDING_TIMEOUT')
  expect(dispatched).toBe(false)
  // The dispatch itself.
  expect(await start({ funding: bareAnswer, dispatch: never })).toBe('RELAY_DISPATCH_TIMEOUT')
})

test('a start waits for a machine whose connection was cut, and gives up on one that stays away', async () => {
  const handover = {
    intent: { intentId, workspaceId: 'wsp', projectId: null, ...DEVICE_LEAD_PROFILE_PIN },
    admittedAt,
  }
  const offline = new RelayLeadError('RELAY_DEVICE_OFFLINE', 409)
  const waits: number[] = []
  const start = (lead: unknown) =>
    createRelayLeadTurn({
      request: async <T>(path: string) =>
        (path.endsWith('/relay-intent') ? handover : { leadTurn: base }) as T,
      workspaceId,
      lead: lead as never,
      sleep: async (ms) => {
        waits.push(ms)
      },
    }).start(intentId, prepared)
  let dispatches = 0
  await start({
    funding: bareAnswer,
    dispatch: async () => {
      dispatches += 1
      if (dispatches < 3) throw offline
      return bareAnswer()
    },
  })
  expect(dispatches).toBe(3)
  expect(waits).toEqual(RELAY_START_OFFLINE_WAITS_MS.slice(0, 2))
  // Away for good: the person is told, and nothing was sent.
  dispatches = 0
  await expect(
    start({
      funding: async () => {
        throw offline
      },
      dispatch: async () => {
        dispatches += 1
        return bareAnswer()
      },
    })
  ).rejects.toMatchObject({ code: 'RELAY_DEVICE_OFFLINE' })
  expect(dispatches).toBe(0)
  // A dispatch whose answer was lost may have run: it is not asked again here.
  await expect(
    start({
      funding: bareAnswer,
      dispatch: async () => {
        dispatches += 1
        throw new RelayLeadError('RELAY_UNAVAILABLE', 502)
      },
    })
  ).rejects.toMatchObject({ code: 'RELAY_UNAVAILABLE' })
  expect(dispatches).toBe(1)
})

const preparation = (funding: Record<string, unknown>) => ({
  schemaVersion: 'pi-lead-preparation/v1',
  preparationRef: `prep_${'a'.repeat(32)}`,
  intentId,
  executionId: 'exe_1',
  attemptId: 'att_1',
  selectionRef: 'msel_1',
  selectionRevision: 1,
  funding: {
    schemaVersion: 'model-funding-display/v1',
    workspaceId: 'wsp',
    executionId: 'exe_1',
    attemptId: 'att_1',
    selectionRef: 'msel_1',
    selectionRevision: 1,
    expiresAt: '2099-01-01T00:10:00.000Z',
    ...funding,
  },
  expiresAt: '2099-01-01T00:05:00.000Z',
  replayed: false,
})

test('an answer Adea calls invalid names which part of it was (adea#454)', async () => {
  const invalid: ApiLeadTurnStatus = {
    ...base,
    state: 'blocked',
    availability: 'unavailable',
    reasonCode: 'RUNTIME_RESPONSE_INVALID',
  }
  const turns = createRelayLeadTurn({
    request: async <T>(path: string) =>
      (path.endsWith('/relay-intent')
        ? {
            intent: { intentId, workspaceId: 'wsp', projectId: null, ...DEVICE_LEAD_PROFILE_PIN },
            admittedAt,
          }
        : { leadTurn: invalid }) as T,
    workspaceId,
    lead: {
      collectPrepare: async () => null,
      deliverIntent: async () => {},
      prepare: async () => ({
        data: preparation({ state: 'blocked' }),
        answer: answer('pi-durable.lead.prepare'),
      }),
    } as never,
  })
  expect(await turns.prepare(intentId)).toEqual({
    leadTurn: invalid,
    machineRefusal: 'PREPARE_ANSWER_FUNDING_BLOCKED',
  })
})

test('the window checks a prepare answer on Adea’s terms', async () => {
  const { relayPreparationIssue } = await import('../../src/relay-lead-preparation')
  const intent = { intentId, workspaceId: 'wsp' }
  const at = Date.parse('2026-12-19T00:00:00Z')
  expect(relayPreparationIssue(preparation({ state: 'ready' }), intent, at)).toBeNull()
  expect(
    relayPreparationIssue(preparation({ state: 'ready', workspaceId: 'other' }), intent, at)
  ).toBe('FUNDING_WORKSPACE_MISMATCH')
  expect(relayPreparationIssue({ ...preparation({ state: 'ready' }), extra: 1 }, intent, at)).toBe(
    'UNKNOWN_FIELD'
  )
  expect(
    relayPreparationIssue({ ...preparation({ state: 'ready' }), intentId: 'x' }, intent, at)
  ).toBe('INTENT_MISMATCH')
  expect(relayPreparationIssue(null, intent, at)).toBe('NOT_OBJECT')
})

test('a prepare the machine answered with a refusal names the machine’s reason, not the check', async () => {
  // Dec 20 omarchy run: the spend cap's refusal read as PREPARE_ANSWER_UNKNOWN_FIELD.
  const invalid: ApiLeadTurnStatus = {
    ...base,
    state: 'blocked',
    availability: 'unavailable',
    reasonCode: 'RUNTIME_RESPONSE_INVALID',
  }
  const turnsAnswering = (data: unknown) =>
    createRelayLeadTurn({
      request: async <T>(path: string) =>
        (path.endsWith('/relay-intent')
          ? {
              intent: { intentId, workspaceId: 'wsp', projectId: null, ...DEVICE_LEAD_PROFILE_PIN },
              admittedAt,
            }
          : { leadTurn: invalid }) as T,
      workspaceId,
      lead: {
        collectPrepare: async () => null,
        deliverIntent: async () => {},
        prepare: async () => ({ data, answer: answer('pi-durable.lead.prepare') }),
      } as never,
    })
  for (const data of [
    { error: { code: 'PI_LEAD_SPEND_CAP_REACHED', message: 'x' } },
    { code: 'PI_LEAD_SPEND_CAP_REACHED', message: 'Lead dispatch request could not be completed' },
    {
      state: 'blocked',
      reasonCode: 'RUNTIME_UNAVAILABLE',
      machineRefusal: 'PI_LEAD_SPEND_CAP_REACHED',
    },
  ])
    expect(await turnsAnswering(data).prepare(intentId)).toEqual({
      leadTurn: invalid,
      machineRefusal: 'PI_LEAD_SPEND_CAP_REACHED',
    })
  // An answer that is neither a refusal nor a preparation still names the part that failed.
  expect(
    await turnsAnswering({ ...preparation({ state: 'ready' }), extra: 1 }).prepare(intentId)
  ).toEqual({
    leadTurn: invalid,
    machineRefusal: 'PREPARE_ANSWER_UNKNOWN_FIELD',
  })
})

test('the machine’s refusal Adea relayed comes before the window’s own check', async () => {
  const unavailable: ApiLeadTurnStatus = {
    ...base,
    state: 'blocked',
    availability: 'unavailable',
    reasonCode: 'RUNTIME_UNAVAILABLE',
  }
  const turns = createRelayLeadTurn({
    request: async <T>(path: string) =>
      (path.endsWith('/relay-intent')
        ? {
            intent: { intentId, workspaceId: 'wsp', projectId: null, ...DEVICE_LEAD_PROFILE_PIN },
            admittedAt,
          }
        : { leadTurn: unavailable }) as T,
    workspaceId,
    lead: {
      collectPrepare: async () => null,
      deliverIntent: async () => {},
      prepare: async () => {
        throw new RelayLeadError(
          'PI_LEAD_SPEND_CAP_REACHED',
          409,
          answer('pi-durable.lead.prepare')
        )
      },
    } as never,
  })
  expect(await turns.prepare(intentId)).toEqual({
    leadTurn: unavailable,
    machineRefusal: 'PI_LEAD_SPEND_CAP_REACHED',
  })
})

test('only an answer without a preparation reads as a refusal; a preparation stays strict', async () => {
  const { relayPreparationRefusal, relayPreparationIssue, relayPreparationShape } =
    await import('../../src/relay-lead-preparation')
  const intent = { intentId, workspaceId: 'wsp' }
  const at = Date.parse('2026-12-19T00:00:00Z')
  const ready = preparation({ state: 'ready' })
  expect(relayPreparationRefusal(ready)).toBeUndefined()
  // A preparation that also carries a code is not a refusal: it is checked, and refused, strictly.
  const smuggled = { ...ready, code: 'PI_LEAD_SPEND_CAP_REACHED' }
  expect(relayPreparationRefusal(smuggled)).toBeUndefined()
  expect(relayPreparationIssue(smuggled, intent, at)).toBe('UNKNOWN_FIELD')
  expect(relayPreparationShape(smuggled)).toMatchObject({ unknownFields: ['code'] })
  expect(relayPreparationRefusal({ error: { details: { reasonCode: 'PI_LEAD_MISSING' } } })).toBe(
    'PI_LEAD_MISSING'
  )
  // Only bounded codes cross: free text never becomes a refusal.
  expect(
    relayPreparationRefusal({ code: 'spend cap reached for jane@example.com' })
  ).toBeUndefined()
  expect(relayPreparationRefusal({ state: 'ready', reasonCode: 'PI_LEAD_MISSING' })).toBeUndefined()
  expect(relayPreparationRefusal(null)).toBeUndefined()
})

test('a v10.18.2 Pi host prepare answer with its conversation passes the check', async () => {
  // Dec 20 omarchy run: every Octy turn read PREPARE_ANSWER_UNKNOWN_FIELD on `conversationRef`.
  const { relayPreparationIssue, relayPreparationShape } =
    await import('../../src/relay-lead-preparation')
  const intent = { intentId, workspaceId: 'wsp' }
  const at = Date.parse('2026-12-19T00:00:00Z')
  const answered = {
    ...preparation({ state: 'ready' }),
    childAllowance: { schemaVersion: 'pi-lead-child-allowance/v1', state: 'not_stated' },
    conversationRef: `conv_${'c'.repeat(64)}`,
  }
  // The field list the pinned host (control-plane v10.18.2) answered with on the device.
  expect(Object.keys(answered)).toEqual([
    'schemaVersion',
    'preparationRef',
    'intentId',
    'executionId',
    'attemptId',
    'selectionRef',
    'selectionRevision',
    'funding',
    'expiresAt',
    'replayed',
    'childAllowance',
    'conversationRef',
  ])
  expect(relayPreparationIssue(answered, intent, at)).toBeNull()
  expect(relayPreparationShape(answered)).toMatchObject({ unknownFields: [] })
  const inProject = { ...answered, conversationProjectId: 'proj_1' }
  expect(relayPreparationIssue(inProject, intent, at)).toBeNull()
  // Optional: an answer without them is still a preparation.
  expect(relayPreparationIssue(preparation({ state: 'ready' }), intent, at)).toBeNull()
  // Shaped as the host records them, or the answer is refused.
  expect(relayPreparationIssue({ ...answered, conversationRef: 'conv_x' }, intent, at)).toBe(
    'RELAY_FIELD_INVALID'
  )
  expect(relayPreparationIssue({ ...answered, conversationProjectId: 7 }, intent, at)).toBe(
    'RELAY_FIELD_INVALID'
  )
  // Anything else is still unknown.
  expect(relayPreparationIssue({ ...answered, extra: 1 }, intent, at)).toBe('UNKNOWN_FIELD')
})

test('a completed turn hands its sealed memory proposals to the session once recorded (adea#440)', async () => {
  const server = adea()
  const seal = { ckv: 2, nonce: 'AAAAAAAAAAAAAAAA', ciphertext: 'c2VhbGVk' }
  let state = 'running'
  const lead = {
    status: async () => ({
      data: { state, memoryProposals: seal },
      answer: answer('pi-durable.lead.status'),
    }),
    leadPublication: async () => ({
      data: {},
      answer: answer('pi-durable.lead.publication.current'),
    }),
  }
  const handed: unknown[] = []
  const turn = createRelayLeadTurn({
    request: server.request,
    workspaceId,
    lead: lead as never,
    onMemoryProposals: (input) => {
      handed.push(input)
      throw new Error('a failed filing never fails the read')
    },
  })
  const current = { ...prepared, dispatchId: 'dsp', state: 'running' as const }
  await turn.status(intentId, current)
  await Promise.resolve()
  // A turn still running files nothing yet.
  expect(handed).toEqual([])
  state = 'completed'
  await turn.status(intentId, current)
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(handed).toEqual([{ intentId, messageId: 'm', seal }])
})

/** A machine that refuses to prepare a turn again, and what it says when asked for its receipt. */
function refusedPrepare(
  code: string,
  receipt: Record<string, unknown> | null | 'unanswered',
  recorded: ApiLeadTurnStatus
) {
  const steps: string[] = []
  const turn = createRelayLeadTurn({
    request: async <T>(path: string) => {
      if (path.endsWith('/relay-intent'))
        return {
          intent: { intentId, workspaceId: 'wsp', projectId: null, ...DEVICE_LEAD_PROFILE_PIN },
          admittedAt,
        } as T
      const step = path.split('/').pop()!
      steps.push(step)
      return {
        leadTurn:
          step === 'status' ? { ...recorded, state: 'running', dispatchId: 'dsp' } : recorded,
      } as T
    },
    workspaceId,
    lead: {
      collectPrepare: async () => null,
      deliverIntent: async () => {},
      prepare: async () => {
        throw new RelayLeadError(code, 409, answer('pi-durable.lead.prepare'))
      },
      lookup: async () => {
        steps.push('lookup')
        if (receipt === 'unanswered')
          throw Object.assign(new Error('offline'), { code: 'RELAY_DEVICE_OFFLINE' })
        return { data: { receipt }, answer: answer('pi-durable.lead.lookup') }
      },
      dispatch: async () => {
        throw new Error('a turn is never sent from its prepare')
      },
    } as never,
  })
  return { steps, turn }
}
const lapsed: ApiLeadTurnStatus = {
  ...base,
  preparationRef: 'prep',
  preparationExpiresAt: admittedAt,
}

test('a prepare refused because the turn was already sent reads as the turn that runs', async () => {
  for (const code of [
    'PI_LEAD_DISPATCH_CONFLICT',
    'PI_LEAD_DEADLINE_EXPIRED',
    'PI_LEAD_UNAVAILABLE',
  ]) {
    const { steps, turn } = refusedPrepare(code, { dispatchId: 'dsp' }, lapsed)
    expect(await turn.prepare(intentId)).toEqual({
      leadTurn: { ...lapsed, state: 'running', dispatchId: 'dsp' },
    })
    expect(steps).toEqual(['prepare', 'lookup', 'status'])
  }
})

test('a refused prepare with no receipt keeps the refusal; one nobody can check may have been sent', async () => {
  const none = refusedPrepare('PI_LEAD_UNAVAILABLE', null, lapsed)
  expect(await none.turn.prepare(intentId)).toEqual({
    leadTurn: lapsed,
    machineRefusal: 'PI_LEAD_UNAVAILABLE',
  })
  const unknown = refusedPrepare('PI_LEAD_UNAVAILABLE', 'unanswered', lapsed)
  expect(await unknown.turn.prepare(intentId)).toEqual({
    leadTurn: lapsed,
    machineRefusal: 'LEAD_TURN_MAYBE_SENT',
  })
  // A turn that was never prepared cannot have been sent.
  const blocked: ApiLeadTurnStatus = { ...base, state: 'blocked' }
  const unprepared = refusedPrepare('PI_LEAD_UNAVAILABLE', 'unanswered', blocked)
  expect((await unprepared.turn.prepare(intentId)).machineRefusal).toBe('PI_LEAD_UNAVAILABLE')
  // Any other refusal is not asked about.
  const other = refusedPrepare('PI_LEAD_SPEND_CAP_REACHED', { dispatchId: 'dsp' }, lapsed)
  expect((await other.turn.prepare(intentId)).machineRefusal).toBe('PI_LEAD_SPEND_CAP_REACHED')
  expect(other.steps).toEqual(['prepare'])
})

test('a turn Adea records as failed says why, as its machine told this session', async () => {
  const failed: ApiLeadTurnStatus = { ...base, state: 'failed', dispatchId: 'dsp' }
  const read = (code: string, recorded: ApiLeadTurnStatus) =>
    createRelayLeadTurn({
      request: async <T>() => ({ leadTurn: recorded }) as T,
      workspaceId,
      lead: {
        status: async () => ({
          data: { state: 'failed', status: { state: 'failed', error: { code } } },
          answer: answer('pi-durable.lead.status'),
        }),
      } as never,
    }).status(intentId, { ...failed, state: 'running' })
  expect((await read('PI_RUN_INTERRUPTED', failed)).leadTurn).toEqual({
    ...failed,
    reasonCode: 'RUN_INTERRUPTED',
  })
  expect((await read('PI_RUN_FAILED', failed)).leadTurn).toEqual(failed)
  // A reason Adea recorded itself stands.
  const changed = { ...failed, reasonCode: 'RUNTIME_CHANGED' as const }
  expect((await read('PI_RUN_INTERRUPTED', changed)).leadTurn).toEqual(changed)
})
