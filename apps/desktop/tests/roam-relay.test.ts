// A signed-in group's turn on this computer's Pi Roam, end to end: the window's own relay client
// seals each step, roam-relay.ts answers it as the machine over a stand-in Roam, and Adea's own
// checks take the signed answers. What is not a group's turn must reach the Pi host untouched.
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { composeGroupLeadContext } from '@adea-ai/api-client/group-lead-context'
import type { RelayLeadAnswer, RelayLeadIntent } from '@adea-ai/api-client/relay-lead'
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

import type { RoamAskState } from '../../../packages/types/src/roam/sessions'
import { leadTurnDependencies } from '../../web/src/server/lead-turn-composition'
import { attestedLeadAnswers, relayedLeadCall } from '../../web/src/server/lead-turn-relay'
import { openLocalHostSession, signLocalKeyring } from '../shell/src/local-agent/host-session'
import type { RoamSession } from '../shell/src/local-agent/roam-routes'
import { createRoamTurns } from '../shell/src/local-agent/roam-turns'
import { derivePiDeviceIdentity } from '../shell/src/pi-device/identity'
import { deriveLocalPiDevicePairing } from '../shell/src/pi-device/local-pairing'
import { startPiDeviceRelay, type RelaySocket } from '../shell/src/pi-device/relay-client'
import { createRoamRelay, readGroupContext } from '../shell/src/pi-device/roam-relay'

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
  const sessions: { id: string; name: string }[] = []
  type Message = { session: string; text: string; state: RoamAskState; tell: Set<() => void> }
  const messages = new Map<string, Message>()
  /** What applies in a session besides its model's provider, and whether one was made private. */
  const above = new Map<string, Set<string>>()
  const inherits = new Set<string>()
  const closed = new Set<string>()
  const stuck = { tools: false }
  const session: RoamSession = {
    async call(op, input) {
      const at = input as { place: string; thing: string }
      if (op === 'places.setInherits') {
        inherits.delete(at.place)
        if (!stuck.tools) above.get(at.place)!.clear()
      }
      if (op === 'people.limitAccess') closed.add(at.place)
      if (op === 'places.switchSetting') above.get(at.place)!.add(at.thing)
      if (op !== 'sessions.create') return { ok: null }
      inherits.add(`chat-${sessions.length + 1}`)
      above.set(`chat-${sessions.length + 1}`, new Set(['key', 'files']))
      sessions.push({ id: `chat-${sessions.length + 1}`, name: (input as { name: string }).name })
      return { ok: { session: sessions.at(-1)!.id, conversation: 'main' } }
    },
    watch(op, input, { event }) {
      if (op === 'sessions.list') queueMicrotask(() => event({ sessions }))
      if (op === 'setup.status')
        queueMicrotask(() =>
          event({ ready: true, model: { provider: 'key', model: 'm', offered: true } })
        )
      if (op === 'sessions.agent')
        queueMicrotask(() => event({ model: { provider: 'key', model: 'm' } }))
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
      if (op !== 'sessions.ask') return () => {}
      const asked = input as { session: { id: string }; text: string; requestId: string }
      const message: Message = messages.get(asked.requestId) ?? {
        session: asked.session.id,
        text: asked.text,
        state: { state: 'working' },
        tell: new Set(),
      }
      messages.set(asked.requestId, message)
      const tell = () => event(message.state)
      message.tell.add(tell)
      queueMicrotask(tell)
      return () => {
        message.tell.delete(tell)
        if (message.state.state === 'working') message.state = { state: 'stopped' }
      }
    },
  }
  return {
    session,
    messages,
    above,
    closed,
    stuck,
    tell(request: string, state: RoamAskState) {
      const message = messages.get(request)!
      message.state = state
      for (const each of message.tell) each()
    },
  }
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
  const state = { on: true, shared: false, keyring: keyring as AuthorizedSenderKeyring }
  const start = () =>
    createRoamRelay({
      dir: join(dir, 'relay'),
      turns: createRoamTurns({
        dir: join(dir, 'runs'),
        // A shared workspace's Roam is there for closed sessions only.
        session: (_workspace, given) =>
          state.shared && given?.memory !== false ? undefined : roam.session,
        current: () => 'home',
        retryMs: 5,
      }),
      on: () => state.on,
      closed: () => state.shared,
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
  }
  const { lead } = await openLocalHostSession(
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

describe('a signed-in group on Pi Roam', () => {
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

  test('leaves everything else to the Pi host, still sealed', async () => {
    const context = await setup()
    const direct = JSON.stringify({
      schemaVersion: 'lead-context/v1',
      instructions: 'You are Octy, an agent the person created in ADEA.',
    })
    const others: [string, Partial<RelayLeadIntent>?][] = [
      [direct],
      // The Pi host answered here before, so it has the conversation.
      [groupText({ answered: true })],
      [groupText(), { requestedModelSelections: { lead: 'x' } }],
      [groupText(), { conversationRef: undefined, sealedContext: undefined }],
    ]
    for (const [index, [beside, more]] of others.entries()) {
      const intent = await intentOf(context, id(index + 1), 'Hello', beside, more)
      expect(context.lead.deliverIntent(intent)).rejects.toMatchObject({ code: 'FROM_HOST' })
      await until(() => context.toHost.length === index + 1)
    }
    expect(context.lead.status(`dispatch_${'0'.repeat(32)}`)).rejects.toMatchObject({
      code: 'FROM_HOST',
    })
    await until(() => context.toHost.length === others.length + 1)
    expect(context.roam.messages.size).toBe(0)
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

  test('a conversation the Pi host was given stays there', async () => {
    const context = await setup()
    const one = await begin(context, await intentOf(context, id(1)))
    context.state.on = false
    const more = await intentOf(context, id(2), 'And you?', groupText({ answered: true }))
    await context.lead.deliverIntent(more).catch(() => undefined)
    context.state.on = true
    const back = await intentOf(context, id(3), 'Again', groupText({ answered: true }))
    await context.lead.deliverIntent(back).catch(() => undefined)
    expect(context.toHost).toHaveLength(2)
    // Handed over again while Roam would take it, a turn the host was given stays with the host.
    const third = await intentOf(context, id(4), 'Third', groupText(), {
      conversationRef: `conv_${'b'.repeat(64)}`,
    })
    context.state.on = false
    await context.lead.deliverIntent(third).catch(() => undefined)
    context.state.on = true
    await context.lead.deliverIntent(third).catch(() => undefined)
    expect(context.toHost).toHaveLength(4)
    // The turn that already runs here is still answered here.
    expect((await context.lead.status(one.dispatchId)).data.state).toBeString()
  })

  test('switched off, new turns are the Pi host’s and nothing is opened', async () => {
    const context = await setup()
    context.state.on = false
    context.state.keyring = undefined as never
    await context.lead.deliverIntent(await intentOf(context, id(1))).catch(() => undefined)
    expect(context.toHost).toHaveLength(1)
    expect(readdirSync(join(context.dir, 'relay', 'turns'))).toEqual([])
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
    ).toBeUndefined()
    // Someone who joined later can't stop the owner's turn, or read it.
    const { dispatchId } = await begin(context, await intentOf(context, id(2)))
    const stop = await sealedBy(context, sam.principalId, signing, {
      path: '/v3/pi-durable/lead-dispatches/cancel',
      body: { payload: { dispatchId } },
    })
    expect(await context.relay.answer(stop)).toMatchObject({ status: 200 })
    expect(context.roam.messages.get(id(2))!.state).toEqual({ state: 'working' })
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
  expect(readGroupContext(groupText())).toMatchObject({ alone: true, answeredBefore: false })
  expect(readGroupContext(groupText({ answered: true }))).toMatchObject({ answeredBefore: true })
  expect(readGroupContext(groupText({ people: ['Dana', 'Sam'] }))).toMatchObject({ alone: false })
  expect(readGroupContext(groupText({ people: [] }))).toMatchObject({ alone: false })
  for (const text of ['', '{}', '{"schemaVersion":"lead-context/v1","instructions":"Hi"}'])
    expect(readGroupContext(text)).toBeUndefined()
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
