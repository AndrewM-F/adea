// A signed-in group's turn on this computer's Pi Roam, end to end: the window's own relay client
// seals each step, roam-relay.ts answers it as the machine over a stand-in Roam, and Adea's own
// checks take the signed answers. What is not about a turn or a model must reach the Pi host
// untouched.
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { composeGroupLeadContext } from '@adea-ai/api-client/group-lead-context'
import type { RelayLeadAnswer, RelayLeadIntent } from '@adea-ai/api-client/relay-lead'
import { createRelayLeadClient } from '@adea-ai/api-client/relay-lead'
import { createRelayModelConnections } from '@adea-ai/api-client/relay-model-connections'
import {
  importContentKey,
  openContent,
  sealContent,
} from '@adea-ai/runtime-gateway-protocol/content-key'
import {
  relayEncryptionKeyPairFromPrivateKey,
  relaySigningKeyPairFromSeed,
  sealAuthenticatedRelayCommand,
  signAuthorizedSenderKeyring,
  type AuthorizedSenderKeyring,
} from '@adea-ai/runtime-gateway-protocol/device-relay'

import type { RoamTurnState } from '../../../packages/types/src/roam/turns'
import { leadTurnDependencies } from '../../web/src/server/lead-turn-composition'
import { attestedLeadAnswers, relayedLeadCall } from '../../web/src/server/lead-turn-relay'
import { signLocalKeyring } from '../shell/src/local-agent/host-session'
import type { RoamSession } from '../shell/src/local-agent/roam-routes'
import { createRoamTurns } from '../shell/src/local-agent/roam-turns'
import { derivePiDeviceIdentity } from '../shell/src/pi-device/identity'
import { deriveLocalPiDevicePairing } from '../shell/src/pi-device/local-pairing'
import { startPiDeviceRelay, type RelaySocket } from '../shell/src/pi-device/relay-client'
import type { RoamToolQuestions } from '../shell/src/pi-device/roam-tool-questions'
import { createRoamRelay, readGroupContext } from '../shell/src/pi-device/roam-relay'
import { openLocalHostSession } from './support/host-session'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})
const until = async (what: () => unknown, times = 400) => {
  for (let tries = 0; tries < times; tries += 1) {
    if (await what()) return
    await Bun.sleep(5)
  }
  throw new Error('it did not happen')
}
const REF = `conv_${'a'.repeat(64)}`
const id = (digit: number) => `0000000${digit}-0000-4000-8000-000000000000`

/** Roam as the bridge serves it: a message is known by its request id, and is taken once. */
function fakeRoam() {
  const sessions: string[] = []
  type Message = {
    session: string
    text: string
    /** What it was sent to: provider/model. */
    model: string
    state: RoamTurnState
    tell: Set<() => void>
    show?: (event: unknown) => void
  }
  const messages = new Map<string, Message>()
  /** What applies in a session besides its model's provider, and whether one was made private. */
  const above = new Map<string, Set<string>>()
  const inherits = new Set<string>()
  const closed = new Set<string>()
  const stuck = { tools: false }
  const models = new Map<string, object>()
  /** What the workspace pays for. */
  const offered = ['standard']
  /** What was said to a run besides its message, and the request that is open. */
  const said: unknown[] = []
  const open: { request?: object; outcome?: object } = {}
  /** The subagents of every session, and the one answer each gave. */
  const agents: { conversation: string; run: string; [more: string]: unknown }[] = []
  const session: RoamSession = {
    async call(op, input) {
      const at = input as { place: string; thing: string; requestId: string }
      if (op === 'places.setInherits') {
        inherits.delete(at.place)
        if (!stuck.tools) above.get(at.place)!.clear()
      }
      if (op === 'people.limitAccess') closed.add(at.place)
      if (op === 'places.switchSetting') above.get(at.place)!.add(at.thing)
      if (op === 'turns.create') {
        if (!sessions.includes(at.requestId)) {
          sessions.push(at.requestId)
          inherits.add(`chat-${sessions.length}`)
          above.set(`chat-${sessions.length}`, new Set(['key', 'files']))
        }
        return {
          ok: { session: `chat-${sessions.indexOf(at.requestId) + 1}`, conversation: 'main' },
        }
      }
      if (op === 'conversation.send' || op === 'turns.stopSubagent') said.push(input)
      if (op === 'conversation.entries') {
        const parts = [{ type: 'text', text: 'Take tea' }]
        return { ok: { entries: [{ id: 1, type: 'answer', parts, stop: 'stop', model: 'm' }] } }
      }
      if (op.startsWith('inbox.')) {
        said.push({ op, ...(input as object) })
        return { ok: { accepted: true, request: { ...open.request, outcome: open.outcome } } }
      }
      if (op === 'sessions.models')
        return {
          ok: {
            complete: true,
            providers: [
              { id: 'key', name: 'Key', available: true, models: [{ id: 'm' }] },
              {
                id: 'work',
                name: 'Work',
                available: true,
                paidBy: 'workspace',
                models: offered.map((each) => ({ id: each })),
              },
            ],
          },
        }
      if (op === 'sessions.setModel') {
        const {
          session: of,
          conversation,
          model,
        } = input as Record<string, string> & {
          model: object
        }
        models.set(conversation ? `${of}/main` : of!, model)
      }
      if (op !== 'turns.stop') return { ok: null }
      const message = messages.get(at.requestId)
      if (!message) return { error: { code: 'not_found', reason: 'not_sent' } }
      if (message.state.state === 'working') roam.tell(at.requestId, { state: 'stopped', entry: 1 })
      return { ok: message.state }
    },
    watch(op, input, { event }) {
      if (op === 'setup.status')
        queueMicrotask(() =>
          event({ ready: true, model: { provider: 'key', model: 'm', offered: true } })
        )
      if (op === 'places.settings') {
        const { place } = input as { place: string }
        const applies = [...above.get(place)!]
        queueMicrotask(() =>
          event({
            kind: 'settings',
            place: { inherits: inherits.has(place), private: closed.has(place) },
            settings: applies.map((thing) => ({ thing, kind: 'k', state: 'applies' })),
          })
        )
      }
      if (op === 'sessions.agent')
        queueMicrotask(() => event({ model: null, subagents: agents, archivedSubagents: [] }))
      if (op !== 'turns.run') return () => {}
      const asked = input as { session: string; text: string; requestId: string }
      // The model it is answered with stays the conversation's own.
      const model = models.get(`${asked.session}/main`) ??
        models.get(asked.session) ?? { provider: 'key', model: 'm' }
      models.set(`${asked.session}/main`, model)
      const message: Message = messages.get(asked.requestId) ?? {
        session: asked.session,
        text: asked.text,
        model: Object.values(model).slice(0, 2).join('/'),
        state: { state: 'working', entry: 1 },
        tell: new Set(),
      }
      messages.set(asked.requestId, message)
      const tell = () => event({ type: 'state', ...message.state })
      message.tell.add(tell)
      message.show = event
      queueMicrotask(tell)
      return () => message.tell.delete(tell)
    },
  }
  const roam = {
    session,
    messages,
    above,
    closed,
    stuck,
    offered,
    said,
    agents,
    /** Puts a request to the person, and says how it reads once it is answered. */
    ask(turn: string, detail: object, outcome: object) {
      open.request = { request: 'req-1', type: 'ask', description: 'Go on?', why: '', detail }
      open.outcome = outcome
      messages.get(turn)!.show!({ type: 'requests', requests: [open.request] })
      roam.tell(turn, { state: 'waiting', entry: 1 })
    },
    tell(request: string, state: RoamTurnState) {
      const message = messages.get(request)!
      message.state = state
      for (const each of message.tell) each()
    },
  }
  return roam
}

async function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'roam-relay-'))
  dirs.push(dir)
  const seed = Buffer.alloc(32, 9)
  const identity = derivePiDeviceIdentity(seed)
  const pairing = deriveLocalPiDevicePairing(seed, identity)
  const { keyring, primary } = await signLocalKeyring({ pairing, identity })
  const workspaceId = pairing.controlPlaneWorkspaceId
  // Version 3: a turn is answered under the version its prompt was sealed with, not the newest.
  const keys = [
    await importContentKey(4, new Uint8Array(32).fill(4)),
    await importContentKey(3, new Uint8Array(32).fill(3)),
  ]
  const content = {
    sealField: (messageId: string, field: string, text: string) =>
      sealContent(keys[1]!, { workspaceId, messageId, field }, text),
    openField: (messageId: string, field: string, seal: { ckv: number }) =>
      openContent(
        keys.find(({ ckv }) => ckv === seal.ckv)!,
        { workspaceId, messageId, field },
        seal as never
      ),
  }
  const roam = fakeRoam()
  const state = {
    shared: false as boolean | undefined,
    paid: false,
    keyring: keyring as AuthorizedSenderKeyring,
  }
  const start = () =>
    createRoamRelay({
      dir: join(dir, 'relay'),
      turns: createRoamTurns({
        dir: join(dir, 'runs'),
        // A shared workspace's Roam is there for closed sessions only.
        session: (_workspace, given) =>
          state.shared && !state.paid && given?.memory !== false
            ? undefined
            : { ...roam.session, paid: state.shared && state.paid },
        current: () => 'home',
        members: true,
        retryMs: 5,
        toolQuestions: async ({ session }, turn, over) => {
          context.asking.push({ session, turn, over })
        },
      }),
      begin: () => (context.begun += 1),
      shared: () => state.shared,
      paid: () => state.paid,
      workspaceId,
      deviceId: pairing.runtimeNodeRefId,
      principalId: pairing.relay.principalId,
      relaySecrets: identity.relaySecrets,
      keyring: async () => state.keyring,
      contentKeys: async () => keys,
    })
  const context = {
    dir,
    relay: start(),
    restart() {
      for (const message of roam.messages.values()) message.tell.clear()
      context.relay = start()
    },
    /** How often Roam was asked to start. */
    begun: 0,
    /** Who may put questions about tools to the person, and in which session. */
    asking: [] as {
      session: string
      turn: Parameters<RoamToolQuestions>[1]
      over: AbortSignal
    }[],
    /** The envelopes the Pi host was handed. */
    toHost: [] as string[],
    roam,
    state,
    identity,
    pairing,
    keyring,
    primary,
    content,
    workspaceId,
    lead: undefined as unknown as Awaited<ReturnType<typeof openLocalHostSession>>['lead'],
    /** The same of a window that hands the answers about jobs to Adea. */
    sealing: undefined as unknown as ReturnType<typeof createRelayLeadClient>,
    models: undefined as unknown as ReturnType<typeof createRelayModelConnections>,
    /** The person's own session, which alone decides. */
    approvals: undefined as unknown as Awaited<
      ReturnType<typeof openLocalHostSession>
    >['approvals'],
  }
  const { lead, approvals, call } = await openLocalHostSession(
    { pairing, identity, hostOrigin: 'http://127.0.0.1:3210', ready: () => true } as never,
    {
      content,
      fetchImpl: (async (_url: unknown, init: { method: string; body: string }) => {
        if (init.method === 'PUT') return new Response('{}')
        const answer = await context.relay.answer(init.body)
        if (answer) return new Response(JSON.stringify(answer.body), { status: answer.status })
        context.toHost.push(init.body)
        return new Response('{"code":"FROM_HOST"}', { status: 404 })
      }) as unknown as typeof fetch,
    }
  )
  context.lead = lead
  // This computer's Pi host says what its answers can carry.
  const deviceId = pairing.runtimeNodeRefId
  const features = { leadJobTitles: true }
  context.sealing = createRelayLeadClient({
    call: async (request) =>
      request.path === '/v1/device'
        ? ({ status: 200, body: { deviceId, workspaceId, keyringRevision: 1, features } } as never)
        : call(request),
    workspaceId,
    content,
  })
  context.approvals = approvals
  context.models = createRelayModelConnections({
    call,
    workspaceId,
    adeaWorkspaceId: workspaceId,
    canManage: true,
  })
  return context
}
type Context = Awaited<ReturnType<typeof setup>>

/** What the window seals beside a group's prompt, by its own composer. */
function groupText(options: { people?: string[]; answered?: boolean; before?: string } = {}) {
  const people = options.people ?? ['Dana']
  const agent = { kind: 'agent', agentId: 'octy' } as const
  const dana = { kind: 'user', userId: 'Dana' } as const
  const said = (sequence: number, sender: typeof agent | typeof dana, text: string, more = {}) => ({
    id: `m${sequence}`,
    channelId: 'group',
    sequence,
    sender,
    text,
    ...more,
  })
  return JSON.stringify(
    composeGroupLeadContext({
      channelId: 'group',
      title: 'Trip',
      triggerMessageId: 'm9',
      agentId: 'octy',
      addresserUserId: 'Dana',
      participants: [
        ...people.map((name) => ({ kind: 'user' as const, userId: name, displayName: name })),
        { ...agent, displayName: 'Octy' },
        { kind: 'agent', agentId: 'ada', displayName: 'Ada' },
      ],
      messages: [
        ...(options.answered
          ? [said(1, dana, 'Hi'), said(2, agent, 'Hello', { replyToMessageId: 'm1' })]
          : []),
        said(5, dana, options.before ?? 'We leave on Friday'),
        said(9, dana, 'Pack a list'),
      ],
    })
  )
}
async function intentOf(
  context: Context,
  intentId: string,
  text = 'Pack a list',
  beside: string | undefined = groupText(),
  more: Partial<RelayLeadIntent> = {}
): Promise<RelayLeadIntent> {
  const messageId = `message-${intentId}`
  const { sealField } = context.content
  return {
    schemaVersion: 'pi-lead-intent/v1',
    intentId,
    workspaceId: context.workspaceId,
    projectId: null,
    messageRef: `message:${messageId}`,
    authorityRevision: 2,
    principalRef: 'agent:octy',
    canonicalActorPrincipalId: context.pairing.relay.principalId,
    scopeRef: 'channel:group',
    expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
    sealedPrompt: await sealField(messageId, 'prompt', text),
    conversationRef: REF,
    ...(beside ? { sealedContext: await sealField(messageId, 'lead-context', beside) } : {}),
    profileId: 'prf',
    profileVersion: 'v1',
    profileRevision: 1,
    decisionMode: 'auto',
    ...more,
  } as RelayLeadIntent
}
/** The window's steps from the message to a started turn. */
async function begin(context: Context, intent: RelayLeadIntent) {
  await context.lead.deliverIntent(intent)
  const prepared = await context.lead.prepare(intent.intentId)
  const started = await context.lead.dispatch(intent.intentId, String(prepared.data.preparationRef))
  await until(() => context.roam.messages.get(intent.intentId))
  return { prepared, started, dispatchId: String(started.data.dispatchId) }
}
/** The answers as Adea's server takes them: attested by the machine's key, then by the SDK. */
async function server(context: Context, ...answers: RelayLeadAnswer[]) {
  const attested = await attestedLeadAnswers({
    answers,
    keyring: context.keyring,
    primary: {
      primaryDeviceId: context.pairing.relay.primaryDeviceId,
      primarySigningPublicKey: context.pairing.relay.primarySigningPublicKey,
    } as never,
    deviceIds: new Set([context.pairing.runtimeNodeRefId]),
    workspaceId: context.workspaceId,
    now: new Date(),
  })
  expect(attested).toBeDefined()
  return leadTurnDependencies(context.workspaceId, relayedLeadCall(attested!.answers))
}
const authorityOf = (context: Context, intentId: string) =>
  ({
    intentId,
    controlPlaneWorkspaceId: context.workspaceId,
    originalActorRef: context.pairing.relay.principalId,
    messageId: `message-${intentId}`,
  }) as never
const INTENTS = '/v1/relay/lead-intents'
/** A command of another key, sealed as its window would. */
async function sealedBy(
  context: Context,
  principalId: string,
  signing: Awaited<ReturnType<typeof relaySigningKeyPairFromSeed>>,
  request: Readonly<{ path: string; body: unknown }>,
  command = Math.floor(Math.random() * 9)
) {
  const encryption = await relayEncryptionKeyPairFromPrivateKey(
    context.identity.relaySecrets.encryptionPrivateKey
  )
  const at = new Date()
  return JSON.stringify(
    await sealAuthenticatedRelayCommand({
      payloadType: 'device_request',
      payloadSchemaVersion: 1,
      workspaceId: context.workspaceId,
      targetDeviceId: context.pairing.runtimeNodeRefId,
      commandId: `cmd_${'0'.repeat(25)}${command}`,
      issuedAt: at.toISOString(),
      expiresAt: new Date(at.getTime() + 60_000).toISOString(),
      plaintext: new TextEncoder().encode(JSON.stringify({ method: 'POST', ...request })),
      sender: { keyId: signing.keyId, principalId, privateKey: signing.privateKey },
      recipient: { keyId: encryption.keyId, publicKey: encryption.publicKey },
      returnKey: { keyId: encryption.keyId, publicKey: encryption.publicKey },
    })
  )
}

/** Another member with a key of their own, and the keyring that lists it. */
async function samIn(context: Context) {
  const signing = await relaySigningKeyPairFromSeed(
    'session',
    Buffer.alloc(32, 21).toString('base64url')
  )
  const encryption = await relayEncryptionKeyPairFromPrivateKey(
    context.identity.relaySecrets.encryptionPrivateKey
  )
  const sam = {
    senderKeyId: signing.keyId,
    principalId: `user:${id(8)}`,
    kind: 'session' as const,
  }
  const { signature: _signature, ...body } = context.keyring as Record<string, any>
  const listed = (more: object, revision: number) =>
    signAuthorizedSenderKeyring(
      {
        ...body,
        revision,
        entries: [
          ...body.entries,
          {
            ...sam,
            signingPublicKey: signing.publicKey,
            encryptionKeyId: encryption.keyId,
            encryptionPublicKey: encryption.publicKey,
            approvedAt: body.issuedAt,
            ...more,
          },
        ],
      } as never,
      context.primary
    )
  return { sam, signing, listed }
}

describe('a signed-in chat or group on Pi Roam', () => {
  test("runs once in Roam, and Adea's own checks take every answer", async () => {
    const context = await setup()
    const { lead, roam } = context
    const intent = await intentOf(context, id(1))
    const authority = authorityOf(context, id(1))
    const { prepared, started, dispatchId } = await begin(context, intent)
    // A delivery and a start that are repeated are the same turn.
    await lead.deliverIntent(intent)
    expect((await lead.dispatch(id(1), String(prepared.data.preparationRef))).data).toMatchObject({
      dispatchId,
      replayed: true,
    })
    expect(roam.messages.size).toBe(1)
    expect(context.begun).toBe(1)
    const { text } = roam.messages.get(id(1))!
    expect(text).toContain('You are Octy, in a group conversation')
    expect(text).toContain('Dana: We leave on Friday')
    expect(text).toEndWith('Pack a list')

    const funding = await lead.funding(prepared.data.funding as never)
    const early = await server(context, prepared.answer, funding.answer, started.answer)
    const selection = await early.adapter!.prepare!(authority)
    expect(selection).toMatchObject({ intentId: id(1), fundingSource: 'byo_api' })
    await early.authorizeConfirmedStart!(authority, selection as never)
    expect(
      await early.adapter!.dispatch!(authority, `lead-turn:${id(1)}`, selection as never)
    ).toMatchObject({ dispatchId })
    const looked = await server(context, (await lead.lookup(id(1))).answer)
    expect(await looked.adapter!.lookup!(authority)).toMatchObject({ receipt: { dispatchId } })

    roam.tell(id(1), { state: 'answered', text: 'Socks.', entry: 3 })
    await until(async () => (await lead.status(dispatchId)).data.state === 'completed')
    const status = await lead.status(dispatchId)
    const publication = await lead.leadPublication(dispatchId, String(prepared.data.preparationRef))
    const late = await server(context, status.answer, publication.answer)
    const told = (await late.adapter!.status(authority, dispatchId)) as any
    const { sealed } = told.status.result.output
    expect(sealed.ckv).toBe(3)
    expect(await context.content.openField(`message-${id(1)}`, 'answer', sealed)).toBe('Socks.')
    const digest = new Bun.CryptoHasher('sha256')
      .update(
        JSON.stringify({ ciphertext: sealed.ciphertext, ckv: sealed.ckv, nonce: sealed.nonce })
      )
      .digest('hex')
    await late.adapter!.assertPublicationCurrent!({
      ...(authority as object),
      ...(selection as object),
      dispatchId,
      runtimeSessionId: told.runtimeSessionId,
      workspaceId: context.workspaceId,
      resultContentDigest: `sha256:${digest}`,
    } as never)
    const progress = await server(context, (await lead.progress(dispatchId, 0)).answer)
    await progress.adapter!.progress!(authority, dispatchId, 0)
    const children = await server(context, (await lead.children(dispatchId)).answer)
    await children.adapter!.children!(authority, dispatchId, {} as never)

    const read = { dispatchId, afterSeq: 0, waitMs: 0 }
    const page = await lead.leadTurnEvents({ ...read, messageId: `message-${id(1)}` })
    expect(page.complete).toBe(true)
    expect(JSON.stringify(page.events)).toContain('Socks.')
    // Another conversation's message does not open this turn.
    expect(lead.leadTurnEvents({ ...read, messageId: 'message-other' })).rejects.toMatchObject({
      code: 'RELAY_READ_FORBIDDEN',
    })
    expect(context.toHost).toEqual([])
    // Nothing of the conversation is kept in the open.
    for (const name of readdirSync(context.dir, { recursive: true }) as string[]) {
      if (!name.endsWith('.json')) continue
      const kept = readFileSync(join(context.dir, name), 'utf8')
      for (const word of ['Friday', 'Socks', 'Pack a list']) expect(kept).not.toContain(word)
    }
  })

  test('a stopped turn ends as cancelled, and a restart joins the turn it left', async () => {
    const context = await setup()
    const one = await begin(context, await intentOf(context, id(1)))
    await until(async () => (await context.lead.status(one.dispatchId)).data.state === 'running')
    const cancelled = await context.lead.cancel(one.dispatchId)
    await (
      await server(context, cancelled.answer)
    ).adapter!.cancel!(authorityOf(context, id(1)), one.dispatchId, `lead-cancel:${one.dispatchId}`)
    await until(async () => (await context.lead.status(one.dispatchId)).data.state === 'cancelled')
    const two = await begin(context, await intentOf(context, id(2)))
    context.restart()
    context.roam.tell(id(2), { state: 'answered', text: 'Shoes.', entry: 4 })
    await until(async () => (await context.lead.status(two.dispatchId)).data.state === 'completed')
    expect(context.roam.messages.size).toBe(2)
    expect(context.roam.messages.get(id(2))!.session).toBe(
      context.roam.messages.get(id(1))!.session
    )
  })

  test('two deliveries at once are one turn, and a changed one is refused', async () => {
    const context = await setup()
    const intent = await intentOf(context, id(1))
    await Promise.all([context.lead.deliverIntent(intent), context.lead.deliverIntent(intent)])
    // A window that was loaded again seals what it adds anew. It is still the same turn.
    const { sealedContext } = await intentOf(context, id(1))
    await context.lead.deliverIntent({ ...intent, sealedContext })
    const changed = await intentOf(context, id(1), 'Something else')
    expect(context.lead.deliverIntent(changed)).rejects.toMatchObject({
      code: 'RELAY_INTENT_CONFLICT',
    })
  })

  test('leaves what is not about a turn to the Pi host, still sealed', async () => {
    const context = await setup()
    const { pairing, primary, relay } = context
    const send = async (path: string) =>
      relay.answer(
        await sealedBy(context, pairing.relay.principalId, primary, { path, body: { payload: {} } })
      )
    for (const path of ['/v1/user-workflows/list', '/v1/provider-credentials/list'])
      expect(await send(path)).toBeUndefined()
    // A turn that this computer does not know is refused here, in a sealed answer.
    for (const path of [
      '/v3/pi-durable/lead-dispatches/status',
      '/v1/pi-durable/child-publication/current',
    ])
      expect(await send(path)).toMatchObject({ status: 200 })
    await expect(context.lead.status(`dispatch_${'0'.repeat(32)}`)).rejects.toMatchObject({
      code: 'PI_LEAD_DISPATCH_NOT_FOUND',
    })
    expect(context.toHost).toEqual([])
  })

  test('a turn that can’t be read exactly is refused, and nothing is sent', async () => {
    const context = await setup()
    const { lead, roam, content } = context
    const lookalike = JSON.parse(groupText()) as { instructions: string }
    lookalike.instructions = lookalike.instructions.replace('People in the group', 'People')
    const elsewhere = await content.sealField('message-other', 'lead-context', groupText())
    const cases: [string, Partial<RelayLeadIntent>, string?][] = [
      ['RELAY_INTENT_INVALID', {}, JSON.stringify(lookalike)],
      ['RELAY_INTENT_INVALID', { conversationRef: undefined, sealedContext: undefined }],
      ['RELAY_INTENT_INVALID', { workspaceId: 'another' }],
      ['RELAY_CONTENT_UNAVAILABLE', { sealedContext: elsewhere }],
    ]
    for (const [code, more, beside = groupText()] of cases) {
      const intent = await intentOf(context, id(1), 'Hello', beside, more)
      await expect(lead.deliverIntent(intent)).rejects.toMatchObject({ code })
    }
    expect([roam.messages.size, context.begun, context.toHost.length]).toEqual([0, 0, 0])
  })

  test('a model picked in a signed-in window is one of Roam’s, and of the workspace where it pays', async () => {
    const context = await setup()
    const { models, roam, state, workspaceId } = context
    const refOf = async (providerModel: string) => {
      const { connections } = await models.listModelConnections(workspaceId)
      expect(connections.flatMap((each) => each.models).map((each) => each.providerModel)).toEqual(
        providerModel === 'm' ? ['m'] : ['standard', 'large']
      )
      const { connectionRef } = connections[0]!
      const { selection } = await models.resolveWorkspaceModelSelection(workspaceId, {
        role: 'lead',
        override: { connectionRef, providerModel },
      })
      const { selectionRef, selectionRevision } = selection
      return { requestedModelSelections: { lead: { selectionRef, selectionRevision } } }
    }
    const own = await refOf('m')
    await begin(context, await intentOf(context, id(1), 'Hello', groupText(), own))
    expect(roam.messages.get(id(1))!.model).toBe('key/m')
    // The server refuses a preparation, or a payer, that names another model than the picked one.
    const { data } = await context.lead.prepare(id(1))
    expect(data).toMatchObject(own.requestedModelSelections.lead)
    expect(data.funding).toMatchObject(own.requestedModelSelections.lead)

    Object.assign(state, { shared: true, paid: true })
    roam.offered.push('large')
    const large = await refOf('large')
    const other = { conversationRef: `conv_${'b'.repeat(64)}` }
    await begin(
      context,
      await intentOf(context, id(2), 'Hello', groupText(), { ...large, ...other })
    )
    expect(roam.messages.get(id(2))!.model).toBe('work/large')
    // The owner's own model is no pick there, and the workspace's model is not theirs to set.
    const theirs = await intentOf(context, id(3), 'Hello', groupText(), { ...own, ...other })
    await context.lead.deliverIntent(theirs)
    const refusalOf = (asked: Promise<unknown>) =>
      asked.then(
        () => undefined,
        (error) => error.code
      )
    expect(await refusalOf(context.lead.prepare(id(3)))).toBe('PI_LEAD_MODEL_NOT_READY')
    const change = { expectedRevision: 0, idempotencyKey: 'a' }
    expect(await refusalOf(models.setWorkspaceModelDefaults(workspaceId, change))).toBe(
      'PROVIDER_POLICY_DENIED'
    )

    // In a shared workspace that does not pay, the owner's own models answer.
    state.paid = false
    await refOf('m')
    expect(context.toHost).toEqual([])
  })

  test('a chat of one’s own runs in Roam from its first message on', async () => {
    const context = await setup()
    const { roam } = context
    const start = JSON.stringify({ schemaVersion: 'lead-context/v1', context: '' })
    const told = JSON.stringify({
      schemaVersion: 'lead-context/v1',
      instructions: 'Dana likes tea.',
    })
    await begin(context, await intentOf(context, id(1), 'Hello', start))
    roam.tell(id(1), { state: 'answered', text: 'Hi.', entry: 2 })
    // Later messages say no more that the chat is one's own, also after a restart.
    context.restart()
    await begin(context, await intentOf(context, id(2), 'And?', ''))
    await begin(context, await intentOf(context, id(3), 'So?', told))
    const [first, second, third] = [1, 2, 3].map((each) => roam.messages.get(id(each))!)
    expect([first!.text, second!.text]).toEqual(['Hello', 'And?'])
    expect(third!.text).toContain('Dana likes tea.')
    expect(new Set([first!.session, second!.session, third!.session]).size).toBe(1)
    // It has its tools: nobody else is there.
    expect([...roam.above.get(first!.session)!]).toContain('files')
    expect(roam.closed.size).toBe(0)
    // So does one that the old engine had: it goes on in a new session.
    const other = { conversationRef: `conv_${'b'.repeat(64)}` }
    await begin(context, await intentOf(context, id(4), 'Still there?', '', other))
    expect(roam.messages.get(id(4))!.session).not.toBe(first!.session)
    expect(context.toHost).toEqual([])
  })

  test('a chat of one’s own only answers in a shared workspace, and for another member', async () => {
    const context = await setup()
    const { roam } = context
    const { sam, signing, listed } = await samIn(context)
    context.state.keyring = await listed({}, 5)
    const start = JSON.stringify({ schemaVersion: 'lead-context/v1', context: '' })
    const intent = await intentOf(context, id(1), 'Hello', start, {
      canonicalActorPrincipalId: sam.principalId,
    })
    const LEAD = '/v3/pi-durable/lead-dispatches'
    let sent = 0
    const send = async (path: string, body: unknown) =>
      context.relay.answer(
        await sealedBy(context, sam.principalId, signing, { path, body }, (sent += 1))
      )
    await send(INTENTS, { intent })
    await send(`${LEAD}/prepare`, { payload: { intentId: id(1) } })
    const [name] = readdirSync(join(context.dir, 'relay', 'turns'))
    const kept = JSON.parse(readFileSync(join(context.dir, 'relay', 'turns', name!), 'utf8'))
    const { preparationRef } = kept.selection
    await send(`${LEAD}/dispatch`, { payload: { intentId: id(1), preparationRef } })
    await until(() => roam.messages.get(id(1)))
    context.state.shared = true
    await begin(context, await intentOf(context, id(2), 'Hello', start))
    const sessions = [id(1), id(2)].map((each) => roam.messages.get(each)!.session)
    expect(new Set(sessions).size).toBe(2)
    expect([...roam.closed].toSorted()).toEqual(sessions.toSorted())
    expect(sessions.map((each) => [...roam.above.get(each)!])).toEqual([['key'], ['key']])
    // Alone again, the owner has their open session.
    context.state.shared = false
    await begin(context, await intentOf(context, id(3), 'And now?', ''))
    expect([...roam.above.get(roam.messages.get(id(3))!.session)!]).toContain('files')
    expect(context.toHost).toEqual([])
  })

  test('takes a follow-up, an answer and a decision while it works', async () => {
    const context = await setup()
    const { roam, lead } = context
    const start = JSON.stringify({ schemaVersion: 'lead-context/v1', context: '' })
    const { dispatchId } = await begin(context, await intentOf(context, id(1), 'Hello', start))
    const messageId = `message-${id(1)}`
    await until(async () => (await lead.status(dispatchId)).data.state === 'running')
    const requestId = `pi-lead-message:${'1'.repeat(32)}`
    const more = { dispatchId, messageId, requestId, text: 'Quickly' }
    expect(await lead.messageLead(more)).toEqual({ outcome: 'delivered', requestId })
    expect(roam.said).toMatchObject([{ parts: ['Quickly'], whenBusy: 'steer' }])

    const asked = async (kind: string) => {
      await until(async () => (await lead.status(dispatchId)).data.state === 'awaiting_input')
      const { events } = await lead.leadTurnEvents({
        dispatchId,
        messageId,
        afterSeq: 0,
        waitMs: 0,
      })
      return events.findLast((event) => event.kind === kind)!.payload as any
    }
    const outcome = { kind: 'resolved', at: 3, said: 'Tea' }
    roam.ask(id(1), { kind: 'question', question: 'Tea?', choices: ['Tea', 'Coffee'] }, outcome)
    const question = await asked('question.requested')
    const answers = [{ questionId: 'answer', optionIds: ['choice-1'] }]
    const reply = { dispatchId, messageId, requestId: question.requestId, question, answers }
    expect(await lead.answerQuestion(reply)).toMatchObject({ outcome: 'answered' })
    expect(roam.said.at(-1)).toMatchObject({ reply: { kind: 'question', text: 'Tea' } })

    roam.tell(id(1), { state: 'working', entry: 1 })
    await until(async () => (await lead.status(dispatchId)).data.state === 'running')
    roam.ask(id(1), { kind: 'access', renews: false }, { kind: 'resolved', at: 4 })
    const { requestId: approvalId, effectDigest } = await asked('approval.requested')
    const decision = { dispatchId, approvalId, effectDigest, decision: 'approve' as const }
    // Another turn's message does not open it, and a changed request is not approved.
    await expect(
      lead.messageLead({
        ...more,
        messageId: 'message-other',
        requestId: `pi-lead-message:${'2'.repeat(32)}`,
      })
    ).rejects.toMatchObject({ code: 'RELAY_READ_FORBIDDEN' })
    await expect(lead.answerApproval(decision)).rejects.toMatchObject({
      code: 'RELAY_APPROVAL_FORBIDDEN',
    })
    await expect(
      context.approvals.answerApproval({ ...decision, effectDigest: `sha256:${'0'.repeat(64)}` })
    ).rejects.toMatchObject({ code: 'PI_APPROVAL_EFFECT_MISMATCH' })
    expect(await context.approvals.answerApproval(decision)).toMatchObject({ outcome: 'decided' })
    expect(roam.said.at(-1)).toMatchObject({ op: 'inbox.answer', reply: { kind: 'access' } })
  })

  test("its subagents are jobs that Adea's own checks take, with their names sealed", async () => {
    const context = await setup()
    const { lead, roam } = context
    const authority = authorityOf(context, id(1))
    // A chat of one's own: only its agent has tools.
    const own = JSON.stringify({ schemaVersion: 'lead-context/v1', context: '' })
    const { prepared, dispatchId } = await begin(
      context,
      await intentOf(context, id(1), 'Pack a list', own)
    )
    const preparationRef = String(prepared.data.preparationRef)
    const row = { conversation: '7', name: 'Tea scout', model: null, location: null }
    const tell = (run: string, lastActivityAt: number) => {
      roam.agents.splice(0, 1, { ...row, run, lastActivityAt, forked: false })
      roam.messages.get(id(1))!.show!({ type: 'subagents', subagents: roam.agents })
    }
    tell('busy', 1)
    type Child = { delegationId: string; state: string; runtimeSessionId: string }
    const read = async () => (await lead.children(dispatchId)).data.children as Child[]
    await until(async () => (await read()).length === 1)
    const [{ delegationId, runtimeSessionId }] = (await read()) as [Child]
    const messageId = `message-${id(1)}`

    const requestId = `pi-child-message:${'a'.repeat(32)}`
    const reply = { dispatchId, delegationId, messageId, requestId, text: 'And milk' }
    expect((await lead.messageChild(reply)).outcome).toBe('delivered')
    const cancel = await lead.childCancel(dispatchId, delegationId, new Date().toISOString())
    expect(roam.said).toMatchObject([{ parts: ['And milk'] }, { conversation: '7' }])
    const cancelled = await server(context, cancel.answer)
    expect(
      await cancelled.adapter!.childCancel!(authority, dispatchId, delegationId, 'k')
    ).toMatchObject({ attributed: true })

    tell('idle', 2)
    await until(async () => (await read())[0]!.state === 'completed')
    const children = await server(context, (await lead.children(dispatchId)).answer)
    expect(await children.adapter!.children!(authority, dispatchId, {} as never)).toMatchObject({
      children: [{ delegationId, state: 'completed' }],
    })
    const sealed = (await context.sealing.children(dispatchId, {}, true)).data
    expect(JSON.stringify(sealed)).not.toContain('Tea scout')
    expect(
      JSON.parse(
        await context.content.openField(messageId, 'job-titles', sealed.jobTitles as never)
      )
    ).toEqual({ [delegationId]: 'Tea scout' })
    const target = await server(context, (await lead.childTarget(dispatchId, delegationId)).answer)
    expect(target).toBeDefined()

    const { data, answer } = await lead.childPublication(dispatchId, preparationRef, delegationId)
    const published = await server(context, answer)
    const { sealedConclusion } = data.publication as { sealedConclusion: { ckv: number } }
    expect(
      await context.content.openField(messageId, `conclusion:${delegationId}`, sealedConclusion)
    ).toBe('Take tea')
    const status = (await lead.status(dispatchId)).data
    expect(
      await published.adapter!.childPublicationCurrent!(
        authority,
        status as never,
        preparationRef,
        delegationId
      )
    ).toMatchObject({ delegationId, state: 'completed' })

    const page = await lead.sessionEvents({ runtimeSessionId, messageId, afterSeq: 0, waitMs: 0 })
    expect(page).toMatchObject({ complete: true, nextSeq: 2 })
    expect(
      lead.sessionEvents({ runtimeSessionId, messageId: 'other', afterSeq: 0, waitMs: 0 })
    ).rejects.toBeInstanceOf(Error)
    expect(context.toHost.length).toBeLessThanOrEqual(1)
    for (const name of readdirSync(context.dir, { recursive: true }) as string[])
      if (/\.(?:json|jobs|events)$/.test(name))
        expect(readFileSync(join(context.dir, name), 'utf8')).not.toMatch(/Tea scout|Take tea/)
  })

  test('hands over what an agent wants to remember once, with the end of its turn', async () => {
    const context = await setup()
    const { roam, lead } = context
    const start = JSON.stringify({ schemaVersion: 'lead-context/v1', context: '' })
    const { dispatchId } = await begin(context, await intentOf(context, id(1), 'Hello', start))
    const tea = { key: 'k1', text: 'Tea: no milk' }
    expect(await context.relay.propose(REF, tea)).toBe(true)
    expect(await context.relay.propose(REF, tea)).toBe(true)
    expect(await context.relay.propose(REF, { key: 'k2', text: 'x'.repeat(2_001) })).toBe(false)
    expect(await context.relay.propose(`conv_${'b'.repeat(64)}`, tea)).toBe(false)
    expect((await lead.status(dispatchId)).data.memoryProposals).toBeUndefined()
    context.restart()
    roam.tell(id(1), { state: 'answered', text: 'Noted.', entry: 2 })
    await until(async () => (await lead.status(dispatchId)).data.state === 'completed')
    const { memoryProposals } = (await lead.status(dispatchId)).data as any
    const opened = await context.content.openField(
      `message-${id(1)}`,
      'memory-proposals',
      memoryProposals
    )
    expect(JSON.parse(opened)).toEqual([tea])
    expect(await context.relay.propose(REF, { key: 'k3', text: 'Late' })).toBe(false)
  })

  test('with other people the agent only answers, in a session of its own', async () => {
    const context = await setup()
    const { roam } = context
    await begin(context, await intentOf(context, id(1)))
    const both = groupText({ people: ['Dana', 'Sam'], answered: true })
    await begin(context, await intentOf(context, id(2), 'And you?', both))
    const [open, closed] = [id(1), id(2)].map((each) => roam.messages.get(each)!.session)
    expect(closed).not.toBe(open)
    expect([...roam.above.get(closed!)!]).toEqual(['key'])
    expect([...roam.closed]).toEqual([closed!])
    expect([...roam.above.get(open!)!]).toContain('files')
    // Sam left. What Sam wrote is still there, so it stays closed, also after a restart.
    context.restart()
    await begin(context, await intentOf(context, id(3), 'Alone?', groupText({ answered: true })))
    expect(roam.messages.get(id(3))!.session).toBe(closed!)
    expect(context.toHost).toEqual([])
  })

  test('in a shared workspace every group only answers, or nothing is sent', async () => {
    const context = await setup()
    const { roam, lead } = context
    context.state.shared = true
    await begin(context, await intentOf(context, id(1)))
    expect([...roam.closed]).toEqual([roam.messages.get(id(1))!.session])
    roam.stuck.tools = true
    const other = { conversationRef: `conv_${'c'.repeat(64)}` }
    const intent = await intentOf(context, id(2), 'Read my files', groupText(), other)
    await lead.deliverIntent(intent)
    const prepared = await lead.prepare(id(2))
    const { data } = await lead.dispatch(id(2), String(prepared.data.preparationRef))
    // A setting that Roam changed has five seconds to show.
    const failed = async () => (await lead.status(String(data.dispatchId))).data.state === 'failed'
    await until(failed, 2_000)
    expect([...roam.messages.keys()]).toEqual([id(1)])
  }, 20_000)

  test('where nobody says so, a workspace is shared once another person is on its keyring', async () => {
    const context = await setup()
    const { roam } = context
    context.state.shared = undefined
    const start = JSON.stringify({ schemaVersion: 'lead-context/v1', context: '' })
    await begin(context, await intentOf(context, id(1), 'Hello', start))
    expect(roam.closed.size).toBe(0)
    const { listed } = await samIn(context)
    context.state.keyring = await listed({}, 5)
    await begin(context, await intentOf(context, id(2), 'Hello', start))
    expect([...roam.closed]).toEqual([roam.messages.get(id(2))!.session])
  })

  test('a workspace that pays is shown as the payer, and pays for every group there', async () => {
    const context = await setup()
    const { roam, lead } = context
    Object.assign(context.state, { shared: true, paid: true })
    const { sam, signing, listed } = await samIn(context)
    context.state.keyring = await listed({}, 5)
    const both = groupText({ people: ['Dana', 'Sam'] })
    const { prepared, started } = await begin(context, await intentOf(context, id(1), 'Mine', both))
    const funding = await lead.funding(prepared.data.funding as never)
    const seen = await server(context, prepared.answer, funding.answer, started.answer)
    expect(await seen.adapter!.prepare!(authorityOf(context, id(1)))).toMatchObject({
      fundingSource: 'hq_managed',
    })
    const owner = { kind: 'workspace_account', displayName: 'This workspace' }
    expect(prepared.data.funding).toMatchObject({ fundingOwner: owner })
    // The same for another member, whose turn this computer runs too.
    const intent = await intentOf(context, id(2), 'Sam asks', both, {
      canonicalActorPrincipalId: sam.principalId,
    })
    const LEAD = '/v3/pi-durable/lead-dispatches'
    let sent = 0
    const send = async (path: string, body: unknown) =>
      context.relay.answer(
        await sealedBy(context, sam.principalId, signing, { path, body }, (sent += 1))
      )
    await send(INTENTS, { intent })
    await send(`${LEAD}/prepare`, { payload: { intentId: id(2) } })
    const kept = readdirSync(join(context.dir, 'relay', 'turns'))
      .map((name) => JSON.parse(readFileSync(join(context.dir, 'relay', 'turns', name), 'utf8')))
      .find((turn) => turn.intent.intentId === id(2))
    expect(kept.funding.fundingOwner).toMatchObject(owner)
    const { preparationRef } = kept.selection
    await send(`${LEAD}/dispatch`, { payload: { intentId: id(2), preparationRef } })
    await until(() => roam.messages.get(id(2)))
    const messages = [...roam.messages.values()]
    expect(messages.map(({ model }) => model)).toEqual(['work/standard', 'work/standard'])
    // Nothing but the workspace's provider is left in either session.
    expect(messages.map(({ session }) => [...roam.above.get(session)!])).toEqual([
      ['work'],
      ['work'],
    ])
    expect(context.toHost).toEqual([])
  })

  test('nobody but the payer that was shown ever pays for a turn', async () => {
    for (const paid of [true, false]) {
      const context = await setup()
      const { roam, lead } = context
      Object.assign(context.state, { shared: true, paid })
      await lead.deliverIntent(await intentOf(context, id(1)))
      const prepared = await lead.prepare(id(1))
      context.state.paid = !paid
      const { data } = await lead.dispatch(id(1), String(prepared.data.preparationRef))
      const status = async () => (await lead.status(String(data.dispatchId))).data
      await until(async () => (await status()).state === 'failed')
      expect(roam.messages.size).toBe(0)
      // Asked again, whoever pays now is shown first.
      const { prepared: next } = await begin(context, await intentOf(context, id(2)))
      expect(next.data.funding).toMatchObject({ fundingSource: paid ? 'byo_api' : 'hq_managed' })
      expect(roam.messages.get(id(2))!.model).toBe(paid ? 'key/m' : 'work/standard')
    }
    // At its limit the turn says that. A person's own provider can answer the same for other reasons.
    for (const paid of [true, false]) {
      const context = await setup()
      Object.assign(context.state, { shared: true, paid })
      const { dispatchId } = await begin(context, await intentOf(context, id(1)))
      const answer = { id: 2, type: 'answer', parts: [], stop: 'error', model: 'm' }
      context.roam.messages.get(id(1))!.show!({
        type: 'progress',
        entries: [{ ...answer, error: '402 This chat has reached its spending limit.' }],
      })
      context.roam.tell(id(1), { state: 'failed', entry: 1, reason: 'error' })
      const status = async () => (await context.lead.status(dispatchId)).data as any
      await until(async () => (await status()).state === 'failed')
      expect((await status()).status.error.code).toBe(
        paid ? 'PI_LEAD_SPEND_CAP_REACHED' : 'PI_PROVIDER_REQUEST_FAILED'
      )
    }
    // Without a model that the workspace pays for, the person's own is not used in its place.
    const context = await setup()
    Object.assign(context.state, { shared: true, paid: true })
    context.roam.offered.length = 0
    await context.lead.deliverIntent(await intentOf(context, id(1)))
    await expect(context.lead.prepare(id(1))).rejects.toMatchObject({
      code: 'PI_LEAD_MODEL_NOT_READY',
    })
  })

  test('a chat of one’s own runs in a shared workspace that pays, and waits when it can’t', async () => {
    const context = await setup()
    const { roam, lead } = context
    Object.assign(context.state, { shared: true, paid: true })
    const start = JSON.stringify({ schemaVersion: 'lead-context/v1', context: '' })
    await begin(context, await intentOf(context, id(1), 'Hello', start))
    roam.tell(id(1), { state: 'answered', text: 'Hi.', entry: 2 })
    // The workspace pays for another model now, and nobody sees this session to pick it.
    roam.offered[0] = 'better'
    await begin(context, await intentOf(context, id(2), 'And?', ''))
    const [first, second] = [id(1), id(2)].map((each) => roam.messages.get(each)!)
    expect([first!.model, second!.model]).toEqual(['work/standard', 'work/better'])
    expect(second!.session).toBe(first!.session)
    expect([...roam.above.get(first!.session)!]).toContain('files')
    // It waits while the workspace can't pay, also after a restart, and nothing is sent.
    context.state.paid = false
    context.restart()
    await lead.deliverIntent(await intentOf(context, id(3), 'Still?', ''))
    await expect(lead.prepare(id(3))).rejects.toMatchObject({ code: 'PI_LEAD_UNAVAILABLE' })
    expect(roam.messages.size).toBe(2)
    expect(context.toHost).toEqual([])
    context.state.paid = true
    await begin(context, await intentOf(context, id(4), 'Now?', ''))
    expect(roam.messages.get(id(4))!.session).toBe(first!.session)
  })

  test('a paid chat asks before a tool runs while its turn goes on; an answer-only one never does', async () => {
    const context = await setup()
    const { roam, lead, asking } = context
    const chat = JSON.stringify({ schemaVersion: 'lead-context/v1', context: '' })
    // Of a person's own chat nobody else decides, and a group's agents have no tools.
    await begin(context, await intentOf(context, id(1), 'Hello', chat))
    Object.assign(context.state, { shared: true, paid: true })
    const group = { conversationRef: `conv_${'c'.repeat(64)}` }
    await begin(context, await intentOf(context, id(2), 'Hello', groupText(), group))
    expect(asking).toEqual([])

    const own = { conversationRef: `conv_${'d'.repeat(64)}` }
    const { dispatchId } = await begin(context, await intentOf(context, id(3), 'List', chat, own))
    expect(asking).toMatchObject([{ session: roam.messages.get(id(3))!.session }])
    const { turn, over } = asking[0]!
    const asked = turn.approve({ prompt: 'Use a tool', effect: {} }, over)
    const state = async () => (await lead.status(dispatchId)).data.state
    await until(async () => (await state()) === 'awaiting_input')
    roam.tell(id(3), { state: 'answered', text: 'Done.', entry: 2 })
    expect(await asked).toBe('gone')
    expect(over.aborted).toBe(true)
    await until(async () => (await state()) === 'completed')
  })

  test('another admin asks on this computer’s keys, apart from the owner', async () => {
    const context = await setup()
    const { roam } = context
    const { sam, signing, listed } = await samIn(context)
    context.state.keyring = await listed({}, 5)
    const both = groupText({ people: ['Dana', 'Sam'] })
    await begin(context, await intentOf(context, id(1), 'Mine', both))
    const LEAD = '/v3/pi-durable/lead-dispatches'
    let sent = 0
    const send = async (path: string, body: unknown) =>
      context.relay.answer(
        await sealedBy(context, sam.principalId, signing, { path, body }, (sent += 1))
      )
    // Sam names the same conversation, which is Sam's own all the same.
    const intent = await intentOf(context, id(2), 'Sam asks', both, {
      canonicalActorPrincipalId: sam.principalId,
    })
    expect(await send(INTENTS, { intent })).toMatchObject({ status: 200 })
    const { data } = await (async () => {
      await send(`${LEAD}/prepare`, { payload: { intentId: id(2) } })
      const turns = readdirSync(join(context.dir, 'relay', 'turns')).map((name) =>
        JSON.parse(readFileSync(join(context.dir, 'relay', 'turns', name), 'utf8'))
      )
      return { data: turns.find((turn) => turn.intent.intentId === id(2)) }
    })()
    expect(data.funding.fundingOwner.displayName).toBe('The computer’s owner')
    const { preparationRef } = data.selection
    await send(`${LEAD}/dispatch`, { payload: { intentId: id(2), preparationRef } })
    await until(() => roam.messages.get(id(2)))
    const [dana, sams] = [id(1), id(2)].map((each) => roam.messages.get(each)!.session)
    expect(sams).not.toBe(dana)
    expect([...roam.closed].toSorted()).toEqual([dana!, sams!].toSorted())
    expect(context.toHost).toEqual([])
  })

  test('another member, an unknown key and a removed key get nothing from Roam', async () => {
    const context = await setup()
    const { sam, signing, listed } = await samIn(context)
    const intent = await intentOf(context, id(1), 'Hi', groupText(), {
      canonicalActorPrincipalId: sam.principalId,
    })
    const envelope = () =>
      sealedBy(context, sam.principalId, signing, { path: INTENTS, body: { intent } })
    // Unknown to the keyring: the Pi host refuses it in its own words.
    expect(await context.relay.answer(await envelope())).toBeUndefined()
    context.state.keyring = await listed({}, 5)
    const asAnother = await intentOf(context, id(1), 'Hi')
    const posing = { path: INTENTS, body: { intent: asAnother } }
    expect(
      await context.relay.answer(await sealedBy(context, sam.principalId, signing, posing))
    ).toMatchObject({ status: 200 })
    expect(readdirSync(join(context.dir, 'relay', 'turns'))).toEqual([])
    // Someone who joined later can't stop the owner's turn, or read it.
    const { dispatchId } = await begin(context, await intentOf(context, id(2)))
    const stop = await sealedBy(context, sam.principalId, signing, {
      path: '/v3/pi-durable/lead-dispatches/cancel',
      body: { payload: { dispatchId } },
    })
    expect(await context.relay.answer(stop)).toMatchObject({ status: 200 })
    expect(context.roam.messages.get(id(2))!.state).toEqual({ state: 'working', entry: 1 })
    // Removed in the keyring the host was just handed, which the desktop has not read yet.
    context.relay.keyring(JSON.stringify(await listed({ revokedAt: new Date().toISOString() }, 6)))
    expect(await context.relay.answer(await envelope())).toMatchObject({
      status: 401,
      body: { code: 'RELAY_SENDER_REVOKED' },
    })
    expect([...context.roam.messages.keys()]).toEqual([id(2)])
  })

  test('an envelope that is recorded and sent again runs nothing', async () => {
    const context = await setup()
    const { primary, pairing } = context
    const intent = await intentOf(context, id(1))
    const envelope = await sealedBy(context, pairing.relay.principalId, primary, {
      path: INTENTS,
      body: { intent },
    })
    const first = await context.relay.answer(envelope)
    expect(first).toMatchObject({ status: 200 })
    expect(await context.relay.answer(envelope)).toEqual(first!)
    context.restart()
    expect(await context.relay.answer(envelope)).toMatchObject({
      status: 409,
      body: { code: 'RELAY_ENVELOPE_REPLAYED' },
    })
  })
})

test('reads only the text the window writes for a group', () => {
  expect(readGroupContext(groupText())).toMatchObject({ alone: true })
  expect(readGroupContext(groupText({ people: ['Dana', 'Sam'] }))).toMatchObject({ alone: false })
  expect(readGroupContext(groupText({ people: [] }))).toMatchObject({ alone: false })
  for (const more of ['', ',"instructions":"Hi"'])
    expect(readGroupContext(`{"schemaVersion":"lead-context/v1"${more}}`)).toBeUndefined()
  for (const text of ['', '{}', groupText().replace('Agents in the group', 'Agents')])
    expect(readGroupContext(text)).toBe('unreadable')
})

test('the relay asks Roam first, and tells it a keyring only once the host took it', async () => {
  const listeners = new Map<string, (event?: unknown) => void>()
  const sent: string[] = []
  const socket = {
    send: (text: string) => sent.push(text),
    close() {},
    addEventListener: (type: string, listener: never) => listeners.set(type, listener),
  } as unknown as RelaySocket
  const identity = derivePiDeviceIdentity(Buffer.alloc(32, 9))
  const host: string[] = []
  const keyrings: string[] = []
  let status = 409
  const relay = startPiDeviceRelay({
    cloudOrigin: 'https://octy.ink',
    pairing: deriveLocalPiDevicePairing(Buffer.alloc(32, 9), identity),
    identity,
    hostOrigin: 'http://127.0.0.1:3210',
    hostReady: () => true,
    open: () => socket,
    setTimer: () => 0,
    clearTimer: () => undefined,
    fetchImpl: (async (_url: unknown, init: { body: string }) => {
      host.push(init.body)
      return new Response('{"from":"host"}', { status })
    }) as unknown as typeof fetch,
    roam: {
      answer: async (envelope) => {
        if (envelope === 'broken') throw new Error('disk full')
        return envelope === 'group' ? { status: 200, body: { from: 'roam' } } : undefined
      },
      keyring: (text) => keyrings.push(text),
    },
  })
  listeners.get('open')!()
  const send = async (frame: Record<string, string>) => {
    listeners.get('message')!({ data: JSON.stringify(frame) })
    await until(() => sent.some((text) => text.includes(frame.id!)))
    return JSON.parse(sent.find((text) => text.includes(frame.id!))!)
  }
  await send({ type: 'keyring', id: 'frame_000000000001', keyring: 'old' })
  expect(keyrings).toEqual([])
  status = 200
  await send({ type: 'keyring', id: 'frame_000000000002', keyring: 'new' })
  expect(keyrings).toEqual(['new'])
  const group = await send({ type: 'envelope', id: 'frame_000000000003', envelope: 'group' })
  expect(group.body).toBe('{"from":"roam"}')
  const other = await send({ type: 'envelope', id: 'frame_000000000004', envelope: 'other' })
  expect(other.body).toBe('{"from":"host"}')
  // It may have started, so the host never gets it as well.
  expect(
    await send({ type: 'envelope', id: 'frame_000000000005', envelope: 'broken' })
  ).toMatchObject({ status: 503 })
  expect(host).toEqual(['old', 'new', 'other'])
  relay.stop()
})
