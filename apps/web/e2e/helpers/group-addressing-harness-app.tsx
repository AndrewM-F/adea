import './harness.css'
import { AgentHqApiClient, ApiClientError, type ApiAddressedTurn } from '@adea-ai/api-client'
import type { AgentHqModelConnectionsClient } from '@adea-ai/api-client/model-connections'
import { AgentHqQueryProvider } from '@adea-ai/data'
import type { AgentSummary, ChannelSummary, OpenedMessage } from '@adea-ai/types'
import { createComponent, createSignal } from 'solid-js'
import { render } from '@solidjs/web'
import { Toaster } from '@adea-ai/ui/components/ui/toast'
import { ConversationSurface } from '../../../../packages/workspace-ui/src/conversation-surface'

/**
 * A group conversation over an in-page stand-in for the addressed-turn routes. The stand-in keeps the
 * server's rules that the UI depends on (one turn per message, Agent and revision; only the lead is
 * dispatched; a newer human message supersedes live turns; cancel is idempotent) and exposes switches
 * the browser test pulls: a lost response, an answer, a newer message, and an unreadable replay.
 */
const workspaceId = '11111111-0000-4000-8000-0000000000a1'
const guestWorkspaceId = '22222222-0000-4000-8000-0000000000b2'
const channelId = '33333333-0000-4000-8000-0000000000c3'
const ariaId = '44444444-0000-4000-8000-0000000000d4'
const guestId = '55555555-0000-4000-8000-0000000000e5'
/** An Agent of the workspace besides its lead; `?own-agent` puts it in the group. */
const benId = '88888888-0000-4000-8000-0000000000f6'
const withBen = new URLSearchParams(window.location.search).has('own-agent')
const userId = 'user-1'
const now = new Date().toISOString()

const channel: ChannelSummary = {
  createdAt: now,
  id: channelId,
  isPrimaryProjectChannel: false,
  kind: 'group',
  lifecycleState: 'active',
  participants: [
    { kind: 'user', userId },
    { kind: 'user', userId: 'user-2' },
    { agentId: ariaId, kind: 'agent' },
    { agentId: guestId, kind: 'agent' },
    ...(withBen ? [{ agentId: benId, kind: 'agent' as const }] : []),
  ],
  sortOrder: 1,
  title: 'Launch review',
  updatedAt: now,
  version: 1,
  visibility: 'participants',
  workspaceId,
}
const aria: AgentSummary = {
  createdAt: now,
  id: ariaId,
  isWorkspaceLead: true,
  lifecycleState: 'active',
  name: 'Aria',
  presentationMetadata: {},
  profile: { id: 'aria', state: 'available', version: '1' },
  updatedAt: now,
  workspaceId,
}
const { isWorkspaceLead: _lead, ...own } = aria
const ben: AgentSummary = { ...own, id: benId, name: 'Ben', runsLeadTurns: true }

type Harness = {
  answer: (turnId: string) => void
  calls: {
    address: number
    cancel: number
    list: number
    /** Reads of one message's address request. */
    requests: number
    mentions: string[][]
    messages: number
    /** Each address request's payer pick, null when none was sent. */
    payers: (string | null)[]
  }
  /** The payer the server retained with each address request, in order; null when none. */
  retainedPayers: () => (string | null)[]
  dropNextAddressResponse: () => void
  failNextAddressBeforeAdmission: () => void
  /** The next message commits but its response is lost, so the composer retries it. */
  dropNextMessageResponse: () => void
  omitNextAddressReceipt: () => void
  failReplay: (value: boolean) => void
  /** The server stops listing every turn, as for a reader whose audience was withdrawn. */
  hideTurns: (value: boolean) => void
  /** Reads answer with the uniform 404, as for a reader whose access was revoked. */
  revokeReader: (value: boolean) => void
  /** The next address response is delayed until `releaseAddress` runs. */
  holdAddress: () => void
  releaseAddress: () => void
  humanMessage: (text: string) => void
  turns: () => ApiAddressedTurn[]
  /** The admitted lead turn's machine is offline, so its prepare waits queued for that machine. */
  machineOffline: (value: boolean) => void
  /** Another member addressed this turn: the server then sends this reader no lead intent. */
  addressedByOtherMember: (turnId: string) => void
  /** Lead-turn status reads, by intent id. */
  leadStatusReads: () => readonly string[]
}
declare global {
  interface Window {
    addressingHarness: Harness
  }
}

async function unscripted(): Promise<never> {
  throw new Error('Not scripted')
}

const json = (body: unknown, status = 200) =>
  Response.json(body, { headers: { 'cache-control': 'private, no-store' }, status })

function build() {
  const messages: OpenedMessage[] = []
  const turns: ApiAddressedTurn[] = []
  const addressRequests = new Map<
    string,
    {
      schemaVersion: 'group-address/v1'
      outcomes: { agentId: string; status: 'pending' | 'not_lead' | 'admitted'; turnId: string }[]
      requestedPayer?: { fundingSource: 'byo_api' | 'external_subscription' | 'hq_managed' }
    }
  >()
  const calls = {
    address: 0,
    cancel: 0,
    list: 0,
    requests: 0,
    mentions: [] as string[][],
    messages: 0,
    payers: [] as (string | null)[],
  }
  let sequence = 0
  let tick = 0
  let dropAddress = false
  let failBeforeAddress = false
  let dropMessage = false
  let omitReceipt = false
  let replayFails = false
  let turnsHidden = false
  let readerRevoked = false
  let offline = false
  const leadStatusReads: string[] = []
  let addressGate: { promise: Promise<void>; release: () => void } | undefined
  const stamp = () => new Date(Date.now() + tick++).toISOString()
  const message = (sender: OpenedMessage['sender'], bodyText: string): OpenedMessage => {
    sequence += 1
    const createdAt = stamp()
    const created: OpenedMessage = {
      artifactIds: [],
      bodyText,
      channelId,
      createdAt,
      deleted: false,
      id: `66666666-0000-4000-8000-${String(sequence).padStart(12, '0')}`,
      mentions: [],
      sender,
      sequence,
      updatedAt: createdAt,
      version: 0,
      workspaceId,
    }
    messages.push(created)
    return created
  }
  if (new URLSearchParams(window.location.search).has('transcript-days')) {
    for (const [body, createdAt] of [
      ['Earlier year message', '2025-01-02T12:00:00.000Z'],
      ['New year message', '2026-01-02T12:00:00.000Z'],
      ['Same day message', '2026-01-02T13:00:00.000Z'],
      ['Next day message', '2026-01-03T12:00:00.000Z'],
    ] as const) {
      Object.assign(message({ kind: 'user', userId }, body), { createdAt, updatedAt: createdAt })
    }
  }
  const supersedeLive = () => {
    for (const turn of turns)
      if (turn.state === 'claimed' || turn.state === 'dispatching')
        Object.assign(turn, { state: 'superseded', updatedAt: stamp() })
  }
  const claim = (messageId: string, agentId: string): ApiAddressedTurn => {
    const turn: ApiAddressedTurn = {
      addressedLabel: `${agentId === guestId ? guestWorkspaceId : workspaceId}:${agentId}`,
      addresserUserId: userId,
      agentId,
      budget: { maxDepth: 2, maxTurns: 8 },
      causalId: `turn:${messageId}:${agentId}:1`,
      channelId,
      createdAt: stamp(),
      depth: 0,
      dispatchRevision: 1,
      dispatched: false,
      id: `77777777-0000-4000-8000-${String(turns.length + 1).padStart(12, '0')}`,
      leadTurnIntentId: null,
      parentTurnId: null,
      responseMessageId: null,
      state: 'claimed',
      triggerMessageId: messageId,
      updatedAt: stamp(),
    }
    turns.push(turn)
    return turn
  }

  const fetchImpl: typeof fetch = async (input, init) => {
    const request = new Request(`http://harness${input}`, init)
    const url = new URL(request.url)
    const path = url.pathname.replace(/^\/api/, '')
    if (path === '/workspaces')
      return json([
        { id: workspaceId, name: 'Acme' },
        { id: guestWorkspaceId, name: 'Globex' },
      ])
    if (path.endsWith(`/workspaces/${workspaceId}/members`))
      return json({
        members: [
          // A test seeds a plain member to see what a member without runtime.invoke is offered.
          {
            displayName: 'Morgan',
            role: sessionStorage.getItem('seed-member-role') ?? 'owner',
            userId,
          },
          { displayName: 'Dana', role: 'member', userId: 'user-2' },
        ],
      })
    const leadTurn = path.match(/\/lead-turns\/([^/]+)$/)
    if (leadTurn && request.method === 'GET') {
      const intentId = decodeURIComponent(leadTurn[1]!)
      leadStatusReads.push(intentId)
      const turn = turns.find((entry) => entry.leadTurnIntentId === intentId)
      if (!turn) return json({ code: 'not_found', message: 'Lead turn unavailable' }, 404)
      return json({
        leadTurn: {
          availability: 'available',
          intentId,
          messageId: turn.triggerMessageId,
          schemaVersion: 'adea-lead-turn/v1',
          state: 'blocked',
        },
        ...(offline
          ? {
              machineQueue: {
                expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
                state: 'queued',
              },
            }
          : {}),
      })
    }
    const cancel = path.match(/\/turns\/([^/]+)\/cancel$/)
    if (cancel) {
      calls.cancel += 1
      const turn = turns.find(({ id }) => id === cancel[1])
      if (!turn) return json({ code: 'unavailable' }, 404)
      const held = turn.state === 'dispatching'
      if (turn.state === 'claimed' || turn.state === 'dispatching')
        Object.assign(turn, { state: 'cancelled', updatedAt: stamp() })
      return json({ runtimeCancelRequested: held, turn })
    }
    if (path.endsWith('/turns') && request.method === 'GET') {
      if (url.searchParams.has('requestMessageId')) {
        calls.requests += 1
        if (readerRevoked) return json({ code: 'unavailable', message: 'Unavailable' }, 404)
        return json({
          groupAddressRequest:
            addressRequests.get(url.searchParams.get('requestMessageId')!) ?? null,
        })
      }
      calls.list += 1
      if (readerRevoked) return json({ code: 'unavailable', message: 'Unavailable' }, 404)
      if (replayFails) return json({ code: 'turns_read_failed', message: 'retry' }, 503)
      return json({ nextAfter: null, turns: turnsHidden ? [] : turns })
    }
    if (path.endsWith('/turns') && request.method === 'POST') {
      calls.address += 1
      if (failBeforeAddress) {
        failBeforeAddress = false
        throw new TypeError('Failed to fetch')
      }
      const body = (await request.json()) as {
        agentId: string
        dispatchRevision: number
        promptSealed?: { messageId: string }
        requestedPayer?: { fundingSource: string }
        triggerMessageId: string
      }
      calls.payers.push(body.requestedPayer?.fundingSource ?? null)
      // The lead runs on the message itself; another Agent only with a prompt sealed again for it.
      const runs =
        body.agentId === ariaId
          ? body.promptSealed === undefined
          : body.agentId === benId && Boolean(body.promptSealed)
      const causalId = `turn:${body.triggerMessageId}:${body.agentId}:${body.dispatchRevision}`
      const respond = async (created: boolean, turn: ApiAddressedTurn, dispatch: string) => {
        if (addressGate) await addressGate.promise
        if (dropAddress) {
          dropAddress = false
          throw new TypeError('Failed to fetch')
        }
        return json({ created, dispatch, turn }, created ? 201 : 200)
      }
      const held = turns.find((turn) => turn.causalId === causalId)
      if (held) {
        const lead = runs
        if (held.state === 'claimed' && lead)
          Object.assign(held, {
            state: 'dispatching',
            dispatched: true,
            leadTurnIntentId: `intent-${body.agentId === ariaId ? 1 : 2}`,
            updatedAt: stamp(),
          })
        const outcome = addressRequests
          .get(body.triggerMessageId)
          ?.outcomes.find((item) => item.agentId === body.agentId)
        if (outcome) outcome.status = lead ? 'admitted' : 'not_lead'
        return respond(false, held, lead ? 'admitted' : 'not_lead')
      }
      const lead = runs
      const home = body.agentId === guestId ? guestWorkspaceId : workspaceId
      const turn: ApiAddressedTurn = {
        addressedLabel: `${home}:${body.agentId}`,
        addresserUserId: userId,
        agentId: body.agentId,
        budget: { maxDepth: 2, maxTurns: 8 },
        causalId,
        channelId,
        createdAt: stamp(),
        depth: 0,
        dispatchRevision: body.dispatchRevision,
        dispatched: lead,
        id: `77777777-0000-4000-8000-${String(turns.length + 1).padStart(12, '0')}`,
        leadTurnIntentId: lead ? `intent-${body.agentId === ariaId ? 1 : 2}` : null,
        parentTurnId: null,
        responseMessageId: null,
        state: lead ? 'dispatching' : 'claimed',
        triggerMessageId: body.triggerMessageId,
        updatedAt: stamp(),
      }
      turns.push(turn)
      const outcome = addressRequests
        .get(body.triggerMessageId)
        ?.outcomes.find((item) => item.agentId === body.agentId)
      if (outcome) {
        outcome.status = lead ? 'admitted' : 'not_lead'
        outcome.turnId = turn.id
      }
      return respond(true, turn, lead ? 'admitted' : 'not_lead')
    }
    return json({ code: 'not_found' }, 404)
  }

  const client = new AgentHqApiClient({ baseUrl: '/api', fetchImpl })
  // The addresser's machine lists one ready model paid with an API key, so "Who pays" offers it.
  client.useMachineModelConnections(workspaceId, {
    listModelConnections: async () => ({
      availability: 'available',
      target: {
        location: 'local_device',
        harness: 'pi_durable',
        harnessVersion: '1.1.0',
        providerBinding: 'pi_durable_models',
      },
      canManage: true,
      connections: [
        {
          connectionRef: `mconn_${'a'.repeat(32)}`,
          revision: 1,
          provider: 'scripted',
          accountRef: 'account-a',
          authKind: 'api_key',
          fundingSource: 'byo_api',
          status: 'active',
          models: [
            {
              providerModel: 'model-a',
              readiness: { ready: true, reasonCode: 'READY', remedy: null },
            },
          ],
        },
      ],
    }),
    resolveWorkspaceModelSelection: unscripted,
    createModelConnection: unscripted,
    revokeModelConnection: unscripted,
    getWorkspaceModelDefaults: unscripted,
    setWorkspaceModelDefaults: unscripted,
    getModelSelectionFunding: unscripted,
  } as unknown as AgentHqModelConnectionsClient)
  // `yes` seeds a retained request with no payer; a funding source seeds one the sender held to it,
  // as the server keeps it across a reload.
  const seed = sessionStorage.getItem('seed-pending-address')
  if (seed) {
    sessionStorage.removeItem('seed-pending-address')
    const created = message({ kind: 'user', userId }, 'Recover this request')
    Object.assign(created, { hasGroupAddressRequest: true })
    const retained = claim(created.id, ariaId)
    addressRequests.set(created.id, {
      schemaVersion: 'group-address/v1',
      outcomes: [{ agentId: ariaId, status: 'pending', turnId: retained.id }],
      ...(seed === 'byo_api' || seed === 'external_subscription' || seed === 'hq_managed'
        ? { requestedPayer: { fundingSource: seed } }
        : {}),
    })
  }
  // The stand-in answers as the client does: each body already opened on this device.
  client.listMessages = async () => ({ messages: [...messages] })
  // The message route's own rule: a repeated Idempotency-Key with the same payload answers the stored
  // message, and with a different payload is refused.
  const stored = new Map<string, { fingerprint: string; message: OpenedMessage }>()
  client.sealAgentPrompt = async () => ({
    workspaceId: 'cp',
    messageId: crypto.randomUUID(),
    field: 'prompt',
    ckv: 1,
    nonce: 'n'.repeat(16),
    ciphertext: 'c2VhbGVk',
  })
  client.createMessage = async (_workspace, _channel, input) => {
    const sent = input.groupAddressRequest?.agentIds ?? []
    calls.mentions.push(sent)
    const fingerprint = JSON.stringify([input.bodyText, sent])
    const prior = stored.get(input.idempotencyKey)
    if (prior) {
      if (prior.fingerprint !== fingerprint)
        throw new ApiClientError(
          'Idempotency key reused with a different request',
          409,
          'idempotency_conflict'
        )
      return {
        message: prior.message,
        ...(addressRequests.has(prior.message.id)
          ? { groupAddressRequest: addressRequests.get(prior.message.id)! }
          : {}),
      }
    }
    const created = message({ kind: 'user', userId }, input.bodyText ?? '')
    stored.set(input.idempotencyKey, { fingerprint, message: created })
    calls.messages += 1
    supersedeLive()
    if (sent.length && !omitReceipt) {
      Object.assign(created, { hasGroupAddressRequest: true })
      addressRequests.set(created.id, {
        schemaVersion: 'group-address/v1',
        outcomes: sent.map((agentId) => ({
          agentId,
          status: 'pending',
          turnId: claim(created.id, agentId).id,
        })),
        ...(input.groupAddressRequest?.requestedPayer
          ? { requestedPayer: input.groupAddressRequest.requestedPayer }
          : {}),
      })
    }
    omitReceipt = false
    if (dropMessage) {
      dropMessage = false
      throw new TypeError('Failed to fetch')
    }
    return {
      message: created,
      ...(addressRequests.has(created.id)
        ? { groupAddressRequest: addressRequests.get(created.id)! }
        : {}),
    }
  }

  const harness: Harness = {
    answer: (turnId) => {
      const turn = turns.find(({ id }) => id === turnId)
      if (!turn) return
      const reply = message({ agentId: turn.agentId, kind: 'agent' }, 'Here is my answer.')
      Object.assign(turn, { responseMessageId: reply.id, state: 'responded', updatedAt: stamp() })
    },
    calls,
    retainedPayers: () =>
      [...addressRequests.values()].map((entry) => entry.requestedPayer?.fundingSource ?? null),
    dropNextAddressResponse: () => {
      dropAddress = true
    },
    failNextAddressBeforeAdmission: () => {
      failBeforeAddress = true
    },
    dropNextMessageResponse: () => {
      dropMessage = true
    },
    omitNextAddressReceipt: () => {
      omitReceipt = true
    },
    failReplay: (value) => {
      replayFails = value
    },
    holdAddress: () => {
      const { promise, resolve } = Promise.withResolvers<void>()
      addressGate = { promise, release: resolve }
    },
    releaseAddress: () => {
      addressGate?.release()
      addressGate = undefined
    },
    revokeReader: (value) => {
      readerRevoked = value
    },
    hideTurns: (value) => {
      turnsHidden = value
    },
    humanMessage: (text) => {
      message({ kind: 'user', userId }, text)
      supersedeLive()
    },
    turns: () => turns,
    machineOffline: (value) => {
      offline = value
    },
    addressedByOtherMember: (turnId) => {
      const turn = turns.find(({ id }) => id === turnId)
      if (turn)
        Object.assign(turn, {
          addresserUserId: 'user-2',
          leadTurnIntentId: null,
          updatedAt: stamp(),
        })
    },
    leadStatusReads: () => leadStatusReads,
  }
  window.addressingHarness = harness
  return client
}

function Harness() {
  const client = build()
  const [draft, setDraft] = createSignal('')
  return (
    <AgentHqQueryProvider>
      {createComponent(ConversationSurface, {
        agents: withBen ? [aria, ben] : [aria],
        artifacts: [],
        channel,
        client,
        currentUserId: userId,
        get draft() {
          return draft()
        },
        onDraftChange: setDraft,
        onMarkRead: async () => {},
        onMarkThreadRead: async () => {},
        onMarkThreadUnread: async () => {},
        onOpenDetails: () => {},
        onOpenSearch: () => {},
        onOpenTask: () => {},
        onThreadChange: () => {},
        onThreadDraftChange: () => {},
        searchTargetMessageId: null,
        tasks: [],
        threadDraft: '',
        threadRootMessageId: null,
        workspaceId,
      })}
      <Toaster />
    </AgentHqQueryProvider>
  )
}

render(() => <Harness />, document.getElementById('harness-root')!)
