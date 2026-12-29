import { expect, test } from 'bun:test'
import type { RelayDeviceAnswer } from '../../src/relay-device-fetch'
import {
  createRelayLeadClient,
  relayDeviceFeatures,
  relayDeviceInfo,
  type RelayLeadIntent,
} from '../../src/relay-lead'

const workspaceId = `wsp_${'0'.repeat(26)}`
const intentId = '0f8e7d6c-5b4a-4c3d-8e2f-1a0b9c8d7e6f'
const project = '7a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d'
const intent: RelayLeadIntent = {
  schemaVersion: 'pi-lead-intent/v1',
  intentId,
  workspaceId,
  projectId: null,
  messageRef: 'message:m1',
  authorityRevision: 1,
  principalRef: 'user:0f8e7d6c-5b4a-4c3d-8e2f-1a0b9c8d7e60',
  canonicalActorPrincipalId: 'user:0f8e7d6c-5b4a-4c3d-8e2f-1a0b9c8d7e60',
  scopeRef: `adea-product:sha256:${'a'.repeat(64)}`,
  expiresAt: '2027-01-15T08:05:00.000Z',
  sealedPrompt: { ckv: 1, nonce: 'n'.repeat(16), ciphertext: 'c' },
  profileId: 'profile',
  profileVersion: '1',
  profileRevision: 1,
  decisionMode: 'auto',
}
/** Five minutes before the intent expires: relay clients refuse an intent outside its lifetime. */
const now = () => Date.parse('2027-01-15T08:00:00.000Z')

/**
 * A machine that answers `GET /v1/device` with `features` (left out when undefined) and keeps each
 * intent the way the Pi host does: a repeat must match the first one, or it is a conflict.
 */
function machine(state: { features?: unknown; offline?: boolean; silent?: boolean }) {
  const deviceReads: number[] = []
  const delivered: Record<string, unknown>[] = []
  const stored = new Map<string, string>()
  const call = async (request: {
    method: string
    path: string
    body?: unknown
  }): Promise<RelayDeviceAnswer> => {
    if (state.offline) throw Object.assign(new Error('offline'), { code: 'RELAY_DEVICE_OFFLINE' })
    const attestation = { result: {}, plaintext: 'p' }
    if (request.method === 'GET' && request.path === '/v1/device') {
      deviceReads.push(deviceReads.length)
      if (state.silent) throw Object.assign(new Error('silent'), { code: 'RELAY_UNAVAILABLE' })
      return {
        status: 200,
        body: {
          deviceId: 'dev_1',
          workspaceId,
          keyringRevision: 3,
          ...(state.features === undefined ? {} : { features: state.features }),
        },
        attestation,
      }
    }
    const sent = (request.body as { intent: Record<string, unknown> }).intent
    delivered.push(sent)
    const kept = stored.get(sent.intentId as string)
    if (kept !== undefined && kept !== JSON.stringify(sent))
      return { status: 409, body: { code: 'RELAY_INTENT_CONFLICT' }, attestation }
    stored.set(sent.intentId as string, JSON.stringify(sent))
    return { status: kept ? 200 : 201, body: { intentId: sent.intentId }, attestation }
  }
  return { call, deviceReads, delivered, stored }
}

const supported = { leadIntentConversationProject: true }

test('features read leniently: only an exact true flag counts', () => {
  const none = { leadIntentConversationProject: false, leadIntentConversationSession: false }
  expect(relayDeviceFeatures({ deviceId: 'd' })).toEqual(none)
  for (const features of [
    { leadIntentConversationProject: false, leadIntentConversationSession: false },
    { leadIntentConversationProject: 'true', leadIntentConversationSession: 'true' },
    { leadIntentConversationProject: 1, leadIntentConversationSession: 1 },
    {},
    null,
    [true],
    'leadIntentConversationProject',
  ])
    expect(relayDeviceFeatures({ features })).toEqual(none)
  expect(relayDeviceFeatures(null)).toEqual(none)
  expect(relayDeviceFeatures({ features: { ...supported, laterFlag: true } })).toEqual({
    ...none,
    ...supported,
  })
  expect(relayDeviceFeatures({ features: { leadIntentConversationSession: true } })).toEqual({
    ...none,
    leadIntentConversationSession: true,
  })
  expect(
    relayDeviceInfo({ deviceId: 'dev_1', workspaceId, keyringRevision: 3, features: supported })
  ).toEqual({
    deviceId: 'dev_1',
    workspaceId,
    keyringRevision: 3,
    features: { ...supported, leadIntentConversationSession: false },
  })
  expect(() => relayDeviceInfo({ deviceId: 'dev_1', workspaceId })).toThrow(
    'RELAY_LEAD_RESPONSE_INVALID'
  )
})

test('the project goes into the intent only for a machine that advertises it', async () => {
  // Supported, with a project: the intent carries it, and `projectId` stays null.
  const newer = machine({ features: supported })
  await createRelayLeadClient({ call: newer.call, workspaceId, now }).deliverIntent(intent, {
    conversationProjectId: project,
  })
  expect(newer.delivered).toEqual([{ ...intent, conversationProjectId: project }])

  // Supported, without a project: nothing is read, and the field is left out.
  const noProject = machine({ features: supported })
  await createRelayLeadClient({ call: noProject.call, workspaceId, now }).deliverIntent(intent)
  expect(noProject.deviceReads).toEqual([])
  expect(noProject.delivered).toEqual([intent])

  // A host before the flag, or one that says false: the field is left out.
  for (const features of [undefined, { leadIntentConversationProject: false }, 'yes']) {
    const older = machine({ features })
    await createRelayLeadClient({ call: older.call, workspaceId, now }).deliverIntent(intent, {
      conversationProjectId: project,
    })
    expect(older.deviceReads).toHaveLength(1)
    expect(older.delivered).toEqual([intent])
    expect(older.delivered[0]).not.toHaveProperty('conversationProjectId')
  }

  // A project the host would refuse by its shape is never sent.
  const odd = machine({ features: supported })
  await createRelayLeadClient({ call: odd.call, workspaceId, now }).deliverIntent(intent, {
    conversationProjectId: 'has space',
  })
  expect(odd.delivered).toEqual([intent])
})

test('a retry sends the shape the first delivery chose, and the read is kept per keyring', async () => {
  const state: { features?: unknown } = { features: supported }
  const device = machine(state)
  let revision = 1
  const lead = createRelayLeadClient({
    call: device.call,
    workspaceId,
    now,
    keyringRevision: () => revision,
  })
  await lead.deliverIntent(intent, { conversationProjectId: project })
  // The host now says otherwise, and the keyring moved, so it is read again; the same intent still
  // goes in the shape it was first sent with, and the machine accepts the repeat.
  state.features = undefined
  revision = 2
  await lead.deliverIntent(intent, { conversationProjectId: project })
  expect(device.deviceReads).toHaveLength(1)
  const other = { ...intent, intentId: '1f8e7d6c-5b4a-4c3d-8e2f-1a0b9c8d7e6f' }
  await lead.deliverIntent(other, { conversationProjectId: project })
  expect(device.deviceReads).toHaveLength(2)
  // Same keyring: no new read.
  await lead.deliverIntent(
    { ...intent, intentId: '2f8e7d6c-5b4a-4c3d-8e2f-1a0b9c8d7e6f' },
    { conversationProjectId: project }
  )
  expect(device.deviceReads).toHaveLength(2)
  expect(device.delivered.map((sent) => sent.conversationProjectId)).toEqual([
    project,
    project,
    undefined,
    undefined,
  ])
})

test('an intent first queued for an offline machine keeps its shape when the machine is back', async () => {
  const state = { features: supported, offline: true }
  const device = machine(state)
  const queuedBodies: unknown[] = []
  const lead = createRelayLeadClient({
    call: device.call,
    workspaceId,
    now,
    queued: {
      call: async (request: { body?: unknown }) => {
        queuedBodies.push(request.body)
        return {
          state: 'queued',
          commandId: 'cmd_1',
          expiresAt: '2027-01-15T08:04:00.000Z',
          collect: async () => null,
          withdraw: async () => true,
        }
      },
      resume: async () => null,
    } as never,
  })
  await expect(
    lead.deliverIntent(intent, { conversationProjectId: project })
  ).rejects.toMatchObject({
    code: 'RELAY_DEVICE_OFFLINE',
  })
  await lead.queuePrepare(intent, '2027-01-15T08:00:00.000Z', { conversationProjectId: project })
  expect((queuedBodies[0] as { intent: unknown }).intent).toEqual(intent)
  // The machine ran the queued intent; a live delivery now repeats it without the project.
  device.stored.set(intentId, JSON.stringify(intent))
  state.offline = false
  await lead.deliverIntent(intent, { conversationProjectId: project })
  expect(device.delivered).toEqual([intent])

  // After a reload the decision is gone: the first try adds the project, meets the conflict, and
  // repeats the shape the machine holds.
  const reloaded = createRelayLeadClient({ call: device.call, workspaceId, now })
  await reloaded.deliverIntent(intent, { conversationProjectId: project })
  expect(device.delivered.slice(1)).toEqual([{ ...intent, conversationProjectId: project }, intent])
  await reloaded.deliverIntent(intent, { conversationProjectId: project })
  expect(device.delivered.at(-1)).toEqual(intent)
})

test('a turn queued for a machine that was offline from the start names its conversation', async () => {
  const conversationRef = `conv_${'b'.repeat(64)}`
  const beside = { conversationProjectId: project, conversationRef }
  const state = { features: { leadIntentConversationSession: true }, offline: true }
  const device = machine(state)
  const queuedBodies: unknown[] = []
  const lead = createRelayLeadClient({
    call: device.call,
    workspaceId,
    now,
    queued: {
      call: async (request: { body?: unknown }) => {
        queuedBodies.push(request.body)
        return {
          state: 'queued',
          commandId: 'cmd_1',
          expiresAt: '2027-01-15T08:04:00.000Z',
          collect: async () => null,
          withdraw: async () => true,
        }
      },
      resume: async () => null,
    } as never,
  })
  await expect(lead.deliverIntent(intent, beside)).rejects.toMatchObject({
    code: 'RELAY_DEVICE_OFFLINE',
  })
  await lead.queuePrepare(intent, '2027-01-15T08:00:00.000Z', beside)
  const queued = { ...intent, conversationRef }
  expect((queuedBodies[0] as { intent: unknown }).intent).toEqual(queued)

  // After a reload the live delivery repeats what was queued.
  device.stored.set(intentId, JSON.stringify(queued))
  state.offline = false
  const reloaded = createRelayLeadClient({ call: device.call, workspaceId, now })
  await reloaded.deliverIntent(intent, beside)
  expect(device.delivered).toEqual([queued])
})

test('a conflict never sends the project to a machine that does not advertise it', async () => {
  const device = machine({})
  device.stored.set(intentId, JSON.stringify({ ...intent, conversationProjectId: project }))
  const lead = createRelayLeadClient({ call: device.call, workspaceId, now })
  await expect(
    lead.deliverIntent(intent, { conversationProjectId: project })
  ).rejects.toMatchObject({
    code: 'RELAY_INTENT_CONFLICT',
  })
  expect(device.delivered).toEqual([intent])
})

test('a conversation’s session reference goes only to a machine that keeps sessions', async () => {
  const conversationRef = `conv_${'b'.repeat(64)}`
  const sessions = machine({
    features: { leadIntentConversationProject: true, leadIntentConversationSession: true },
  })
  await createRelayLeadClient({ call: sessions.call, workspaceId, now }).deliverIntent(intent, {
    conversationProjectId: project,
    conversationRef,
  })
  expect(sessions.delivered).toEqual([
    { ...intent, conversationProjectId: project, conversationRef },
  ])

  // A machine that takes the project only: the reference is left out, the project kept.
  const projectOnly = machine({ features: supported })
  await createRelayLeadClient({ call: projectOnly.call, workspaceId, now }).deliverIntent(intent, {
    conversationProjectId: project,
    conversationRef,
  })
  expect(projectOnly.delivered).toEqual([{ ...intent, conversationProjectId: project }])

  // A reference the host would refuse by its shape is never sent.
  const odd = machine({ features: { leadIntentConversationSession: true } })
  await createRelayLeadClient({ call: odd.call, workspaceId, now }).deliverIntent(intent, {
    conversationRef: 'conv_short',
  })
  expect(odd.delivered).toEqual([intent])

  // An intent that carries its own reference (decided by the machine's own Adea) keeps it.
  const own = machine({})
  await createRelayLeadClient({ call: own.call, workspaceId, now }).deliverIntent({
    ...intent,
    conversationRef,
  })
  expect(own.delivered).toEqual([{ ...intent, conversationRef }])
})

test('a session’s lead context is sealed once per intent and rides only with the session reference', async () => {
  const conversationRef = `conv_${'b'.repeat(64)}`
  const seals: { messageId: string; field: string; plaintext: string }[] = []
  const content = {
    openField: async () => '',
    sealField: async (messageId: string, field: string, plaintext: string) => {
      seals.push({ messageId, field, plaintext })
      return { ckv: 2, nonce: `nonce-${seals.length}`, ciphertext: `sealed-${seals.length}` }
    },
  }
  let composed = 0
  const leadContext = async () => {
    composed += 1
    return JSON.stringify({ schemaVersion: 'lead-context/v1', instructions: 'i', context: 'c' })
  }
  const sessions = machine({ features: { leadIntentConversationSession: true } })
  const lead = createRelayLeadClient({ call: sessions.call, workspaceId, now, content })
  await lead.deliverIntent(intent, { conversationRef, leadContext })
  // A retry sends the very same sealed bytes: the machine refuses a changed intent.
  await lead.deliverIntent(intent, { conversationRef, leadContext })
  const sealedContext = { ckv: 2, nonce: 'nonce-1', ciphertext: 'sealed-1' }
  expect(sessions.delivered).toEqual([
    { ...intent, conversationRef, sealedContext },
    { ...intent, conversationRef, sealedContext },
  ])
  expect(composed).toBe(1)
  expect(seals).toEqual([
    {
      messageId: 'm1',
      field: 'lead-context',
      plaintext: JSON.stringify({
        schemaVersion: 'lead-context/v1',
        instructions: 'i',
        context: 'c',
      }),
    },
  ])

  // A machine without durable sessions gets neither, and nothing is composed for it.
  const older = machine({ features: {} })
  await createRelayLeadClient({ call: older.call, workspaceId, now, content }).deliverIntent(
    intent,
    { conversationRef, leadContext }
  )
  expect(older.delivered).toEqual([intent])
  expect(composed).toBe(1)

  // A context that fails to compose, or is empty, leaves the turn without one.
  for (const failing of [
    async () => {
      throw new Error('history unreadable')
    },
    async () => undefined,
  ]) {
    const device = machine({ features: { leadIntentConversationSession: true } })
    await createRelayLeadClient({ call: device.call, workspaceId, now, content }).deliverIntent(
      intent,
      { conversationRef, leadContext: failing }
    )
    expect(device.delivered).toEqual([{ ...intent, conversationRef }])
  }

  // Without a content key here nothing can be sealed, so nothing is sent.
  const keyless = machine({ features: { leadIntentConversationSession: true } })
  await createRelayLeadClient({ call: keyless.call, workspaceId, now }).deliverIntent(intent, {
    conversationRef,
    leadContext,
  })
  expect(keyless.delivered).toEqual([{ ...intent, conversationRef }])
})

test('a machine whose features did not come back is asked again, never sent a turn of its own', async () => {
  const state = { features: { leadIntentConversationSession: true }, silent: true }
  const device = machine(state)
  const lead = createRelayLeadClient({ call: device.call, workspaceId, now })
  const beside = { conversationRef: `conv_${'a'.repeat(64)}` }
  await expect(lead.deliverIntent(intent, beside)).rejects.toMatchObject({
    code: 'RELAY_UNAVAILABLE',
  })
  expect(device.delivered).toEqual([])
  state.silent = false
  await lead.deliverIntent(intent, beside)
  expect(device.delivered).toEqual([{ ...intent, ...beside }])
})

test('job titles are asked for sealed only of a machine that seals them, and never by guess', async () => {
  const bodies: Record<string, unknown>[] = []
  const client = (features: unknown, silent = false) =>
    createRelayLeadClient({
      call: async ({ path, body }) => {
        const attestation = { result: {}, plaintext: 'p' }
        if (path === '/v1/device') {
          if (silent) throw Object.assign(new Error('offline'), { code: 'RELAY_DEVICE_OFFLINE' })
          const info = { deviceId: 'dev_1', workspaceId, keyringRevision: 3, features }
          return { status: 200, body: info, attestation }
        }
        const sent = body as { requestId: string; correlation: unknown }
        bodies.push(body as Record<string, unknown>)
        const { requestId, correlation } = sent
        return { status: 200, body: { requestId, correlation, data: {} }, attestation }
      },
      workspaceId,
      now,
    } as never)
  await client({ leadJobTitles: true }).children('dsp', {}, true)
  await client({ leadJobTitles: true }).childCancel('dsp', 'dlg', '2027-01-15T08:00:00.000Z', true)
  await client({ leadJobTitles: true }).children('dsp')
  await client({}).children('dsp', {}, true)
  expect(bodies.map((body) => body.sealTitles)).toEqual([true, true, undefined, undefined])
  await expect(client({}, true).children('dsp', {}, true)).rejects.toThrow('offline')
  expect(bodies).toHaveLength(4)
})
