// A message whose answer never came is posted once and answered once, whatever happened before it is
// sent again. The server here keeps the first message of a key, as Adea and the desktop host do.
import { afterAll, afterEach, beforeEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { AgentSummary, ChannelSummary, MessageSummary } from '@adea-ai/types'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createRoot, createSignal, flush, Show } = await import('solid-js')
const { QueryClient, QueryClientProvider } = await import('@tanstack/solid-query')
const { ConversationSurface } = await import('../../src/conversation-surface')
const { createPendingOpenings, openingRetryDraft, sendOpeningAway } =
  await import('../../src/pending-openings')
const { setOctyDefaultPayer } = await import('../../src/octy-payer')
const { until } = await import('./until')

let dispose: (() => void) | undefined
let conversation = 0
beforeEach(() => {
  conversation += 1
})
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
  setOctyDefaultPayer('w-once', undefined)
  flush()
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const wait = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms))
const settle = async () => {
  for (let index = 0; index < 20; index += 1) await wait()
  await wait(50)
  for (let index = 0; index < 20; index += 1) await wait()
}
const noop = () => undefined
const settled = async () => undefined

const lead = {
  id: 'agent-lead',
  workspaceId: 'w-once',
  name: 'Octy',
  lifecycleState: 'active',
  isWorkspaceLead: true,
  profile: { id: 'p', state: 'available', version: '1' },
} as unknown as AgentSummary

const target = {
  location: 'local_device',
  harness: 'pi_durable',
  harnessVersion: '1.1.0',
  providerBinding: 'pi_durable_models',
}
const choice = (hex: string) => ({
  connectionRef: `mconn_${hex.repeat(32)}`,
  providerModel: `model-${hex}`,
})
const selection = (hex: string) => ({
  lead: { selectionRef: `msel_${hex.repeat(32)}`, selectionRevision: 1 },
})

type Body = Readonly<{
  bodyText: string
  idempotencyKey: string
  leadTurn?: boolean
  requestedModelSelections?: unknown
  requestedPayer?: unknown
}>

const refuse = (message: string) =>
  Object.assign(new Error(message), { status: 409, code: 'conversation_conflict' })

function server() {
  const channelId = `c-once-${conversation}`
  const channel = {
    createdAt: '2026-12-25T01:00:00.000Z',
    id: channelId,
    kind: 'direct_agent',
    agentId: lead.id,
    lifecycleState: 'active',
    participants: [],
    title: 'Octy',
    updatedAt: '2026-12-25T01:00:00.000Z',
    version: 1,
    visibility: 'private',
    workspaceId: 'w-once',
  } as unknown as ChannelSummary
  const kept: { body: Body; message: MessageSummary }[] = []
  const steered: unknown[] = []
  const prepared: string[] = []
  const state = {
    lose: 0,
    defaultHex: 'a',
    running: undefined as string | undefined,
    blocked: undefined as string | undefined,
  }
  const answer = (entry: (typeof kept)[number]) => ({
    message: entry.message,
    ...(entry.body.leadTurn
      ? { leadTurn: { intentId: `intent-${entry.message.id}`, messageId: entry.message.id } }
      : {}),
  })
  const turn = () =>
    state.running
      ? {
          schemaVersion: 'adea-lead-turn/v1',
          intentId: `intent-${state.running}`,
          messageId: state.running,
          state: 'running',
          availability: 'available',
          dispatchId: `dispatch_${'a'.repeat(32)}`,
        }
      : state.blocked
        ? {
            schemaVersion: 'adea-lead-turn/v1',
            intentId: `intent-${state.blocked}`,
            messageId: state.blocked,
            state: 'blocked',
            availability: 'available',
          }
        : null
  const client = {
    // Adea's message list stays as it was, as when the event stream is down too.
    listMessages: async () => ({ messages: [] }),
    createMessage: async (_workspaceId: string, _channelId: string, body: Body) => {
      let entry = kept.find((candidate) => candidate.body.idempotencyKey === body.idempotencyKey)
      if (entry) {
        if (entry.body.leadTurn !== body.leadTurn) throw refuse('Message idempotency conflict')
        if (
          JSON.stringify([entry.body.requestedModelSelections, entry.body.requestedPayer]) !==
          JSON.stringify([body.requestedModelSelections, body.requestedPayer])
        )
          throw refuse('Lead turn model selection conflict')
      } else {
        const id = `${channelId}-m${kept.length + 1}`
        const at = new Date().toISOString()
        entry = {
          body,
          message: {
            id,
            workspaceId: 'w-once',
            channelId,
            bodyText: body.bodyText,
            artifactIds: [],
            mentions: [],
            deleted: false,
            sender: { kind: 'user', userId: 'current-user' },
            sequence: kept.length + 1,
            version: 1,
            createdAt: at,
            updatedAt: at,
          },
        }
        kept.push(entry)
      }
      if (state.lose > 0) {
        state.lose -= 1
        throw new Error('The connection closed')
      }
      return answer(entry)
    },
    messageLeadTurn: async (_workspaceId: string, request: { requestId: string }) => {
      steered.push(request)
      return { outcome: 'delivered', requestId: request.requestId }
    },
    prepareLeadTurn: async (_workspaceId: string, intentId: string) => {
      prepared.push(intentId)
      return { leadTurn: turn() }
    },
    getChannelLeadTurn: async () => ({ leadTurn: turn() }),
    getLeadTurnStatus: async () => ({ leadTurn: turn() }),
    getLeadTurnProgress: async () => ({ events: [], cursor: 0 }),
    getModelSelectionFunding: async () => ({ funding: { state: 'unavailable' } }),
    localAgentPort: noop,
    listModelConnections: async () => ({
      availability: 'available',
      target,
      canManage: true,
      connections: ['a', 'b'].map((hex) => ({
        ...choice(hex),
        revision: 1,
        provider: 'test',
        accountRef: 'test-account',
        authKind: 'api_key',
        fundingSource: 'byo_api',
        status: 'active',
        models: [
          {
            providerModel: `model-${hex}`,
            readiness: { ready: true, reasonCode: 'READY', remedy: null },
          },
        ],
      })),
    }),
    getWorkspaceModelDefaults: async () => ({
      availability: 'available',
      defaults: { revision: 1, lead: choice(state.defaultHex) },
    }),
    resolveWorkspaceModelSelection: async (
      _workspaceId: string,
      { override }: { override: { connectionRef: string } }
    ) => ({
      selection: {
        ...override,
        target,
        selectionRef: override.connectionRef.replace('mconn_', 'msel_'),
        selectionRevision: 1,
      },
    }),
  }
  return { channel, client, kept, prepared, state, steered }
}

type Openings = ReturnType<typeof createPendingOpenings>

/** The conversation as its shell shows it: the opening messages and the draft outlive the view. */
function show(host: ReturnType<typeof server>, openings: Openings, startOpen = true, agent = lead) {
  const [draft, setDraft] = createSignal('')
  const [opened, setOpened] = createSignal(startOpen)
  const restore = (channelId: string) => {
    const opening = openings.retained(channelId)
    const retry = opening ? openingRetryDraft(draft(), opening) : undefined
    if (retry !== undefined) setDraft(retry)
  }
  dispose = render(
    () => (
      <QueryClientProvider client={new QueryClient()}>
        <Show when={opened()}>
          <ConversationSurface
            agents={[agent]}
            artifacts={[]}
            channel={host.channel}
            client={host.client as never}
            draft={draft()}
            initialSubmission={openings.toSend(host.channel.id)}
            onInitialSubmissionTaken={openings.taken}
            retainedSubmission={openings.retained(host.channel.id)}
            onSubmissionSettled={openings.settle}
            onInitialSubmissionFailed={restore}
            onDraftChange={setDraft}
            onOpenTask={noop}
            onMarkRead={settled}
            onMarkThreadRead={settled}
            onMarkThreadUnread={settled}
            onThreadDraftChange={noop}
            onThreadChange={noop}
            searchTargetMessageId={null}
            tasks={[]}
            threadDraft=""
            threadRootMessageId={null}
            workspaceId="w-once"
          />
        </Show>
      </QueryClientProvider>
    ),
    document.body
  )
  return {
    draft,
    restore,
    type: async (text: string) => {
      setDraft(text)
      await settle()
    },
    leaveAndReturn: async () => {
      setOpened(false)
      await settle()
      setOpened(true)
      await settle()
    },
    open: async () => {
      setOpened(true)
      await settle()
    },
    send: async () => {
      document
        .querySelector('form')!
        .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
      await settle()
    },
  }
}

const opening = (host: ReturnType<typeof server>, bodyText: string, hex?: string) => ({
  channelId: host.channel.id,
  ...(hex ? { requestedChoices: { lead: choice(hex) } } : {}),
  submission: {
    artifactIds: [],
    bodyText,
    idempotencyKey: `opening-${host.channel.id}`,
    mentions: [],
  },
})

test('a message sent with a picked model is not posted twice after leaving the chat', async () => {
  const host = server()
  const openings = createRoot(() => createPendingOpenings())
  // Its opening message picks a model, which stays picked for the next one.
  openings.start(opening(host, 'Hello', 'b'))
  const view = show(host, openings)
  await settle()
  expect(host.kept).toHaveLength(1)
  host.state.lose = 1
  await view.type('Plan the launch')
  await view.send()
  expect(host.kept).toHaveLength(2)
  expect(view.draft()).toBe('Plan the launch')
  await view.leaveAndReturn()
  await view.send()
  expect(host.kept.map(({ body }) => body.requestedModelSelections)).toEqual([
    selection('b'),
    selection('b'),
  ])
  expect(view.draft()).toBe('')
})

test('an opening message sent with a picked model can be sent again after leaving the chat', async () => {
  const host = server()
  host.state.lose = 1
  const openings = createRoot(() => createPendingOpenings())
  openings.start(opening(host, 'Hello', 'b'))
  const view = show(host, openings)
  await settle()
  expect(view.draft()).toBe('Hello')
  await view.leaveAndReturn()
  await view.send()
  expect(host.kept).toHaveLength(1)
  expect(view.draft()).toBe('')
})

test('an opening message sent while its page was left can be sent again with its model', async () => {
  const host = server()
  host.state.lose = 1
  const openings = createRoot(() => createPendingOpenings())
  const first = opening(host, 'Hello', 'b')
  const view = show(host, openings, false)
  openings.start(first)
  openings.taken(host.channel.id)
  await expect(
    sendOpeningAway({
      agent: lead,
      channel: host.channel,
      client: host.client as never,
      current: () => true,
      opening: first,
      post: (body) => host.client.createMessage('w-once', host.channel.id, body as Body) as never,
    })
  ).rejects.toThrow('The connection closed')
  view.restore(host.channel.id)
  await view.open()
  await view.send()
  expect(host.kept).toHaveLength(1)
  expect(view.draft()).toBe('')
})

test('a message sent again while its own turn runs is not given to that turn as a follow-up', async () => {
  const host = server()
  host.state.lose = 1
  const view = show(
    host,
    createRoot(() => createPendingOpenings())
  )
  await settle()
  await view.type('Plan the launch')
  await view.send()
  expect(host.kept).toHaveLength(1)
  // The message did arrive: its turn is found and runs, while the draft still says "Not sent".
  host.state.running = host.kept[0]!.message.id
  await view.leaveAndReturn()
  await until(() => Boolean(document.querySelector('[data-slot="conversation-turn"]')), 'the turn')
  await view.send()
  expect(host.steered).toEqual([])
  expect(host.kept).toHaveLength(1)
  expect(view.draft()).toBe('')
})

test('a message refused once can be sent after the default payer is changed', async () => {
  const host = server()
  const view = show(
    host,
    createRoot(() => createPendingOpenings())
  )
  await settle()
  const { createMessage } = host.client
  host.client.createMessage = async () => {
    throw new Error('offline')
  }
  await view.type('Plan the launch')
  await view.send()
  expect(view.draft()).toBe('Plan the launch')
  host.client.createMessage = createMessage
  setOctyDefaultPayer('w-once', 'byo_api')
  await settle()
  await view.send()
  expect(host.kept.map(({ body }) => body.requestedPayer)).toEqual([{ fundingSource: 'byo_api' }])
  expect(view.draft()).toBe('')
})

test('a message can be sent again after its Agent was given another model', async () => {
  for (const arrived of [false, true]) {
    conversation += 1
    const host = server()
    let profileHex = 'a'
    Object.assign(host.client, {
      listAgentModelProfiles: async () => [
        { id: 'profile-1', name: 'Mine', ...choice(profileHex) },
      ],
    })
    const { createMessage } = host.client
    if (arrived) host.state.lose = 1
    else
      host.client.createMessage = async () => {
        throw new Error('offline')
      }
    const view = show(
      host,
      createRoot(() => createPendingOpenings()),
      true,
      { ...lead, modelProfileId: 'profile-1' } as AgentSummary
    )
    await settle()
    await view.type('Plan the launch')
    await view.send()
    expect(view.draft()).toBe('Plan the launch')
    host.client.createMessage = createMessage
    profileHex = 'b'
    await view.send()
    expect(host.kept.map(({ body }) => body.requestedModelSelections)).toEqual([
      selection(arrived ? 'a' : 'b'),
    ])
    expect(view.draft()).toBe('')
    dispose!()
    dispose = undefined
  }
})

test('a message the server already has clears its draft instead of saying it was not sent', async () => {
  const host = server()
  host.state.lose = 1
  const view = show(
    host,
    createRoot(() => createPendingOpenings())
  )
  await settle()
  // The models cannot be read for the first try, so it asks for none; the second try reads them.
  const { listModelConnections } = host.client
  host.client.listModelConnections = async () => {
    throw new Error('offline')
  }
  await view.type('Plan the launch')
  await view.send()
  expect(host.kept[0]!.body.requestedModelSelections).toBeUndefined()
  host.client.listModelConnections = listModelConnections
  host.state.blocked = host.kept[0]!.message.id
  await view.send()
  expect(host.kept).toHaveLength(1)
  // Its turn is prepared, as any just-sent one: without that Octy would not answer.
  expect(host.prepared).toEqual([`intent-${host.kept[0]!.message.id}`])
  expect(view.draft()).toBe('')
})

test('a model the composer starts on by itself does not make a message another one', async () => {
  const host = server()
  host.state.lose = 1
  // No default model is set, so the composer starts on the first one once the models are read.
  const { listModelConnections } = host.client
  const read = Promise.withResolvers<void>()
  Object.assign(host.client, {
    getWorkspaceModelDefaults: async () => ({
      availability: 'available',
      defaults: { revision: 1 },
    }),
    listModelConnections: async () => {
      await read.promise
      return listModelConnections()
    },
  })
  const view = show(
    host,
    createRoot(() => createPendingOpenings())
  )
  await settle()
  await view.type('Plan the launch')
  await view.send()
  read.resolve()
  await until(
    () => document.body.textContent!.includes('Model A'),
    'the composer to start on a model'
  )
  await settle()
  expect(host.kept).toHaveLength(1)
  expect(view.draft()).toBe('Plan the launch')
  await view.send()
  expect(host.kept).toHaveLength(1)
  expect(view.draft()).toBe('')
})

test('an opening message whose text came back keeps its key once its host forgot it', async () => {
  const host = server()
  host.state.lose = 1
  let openings = createRoot(() => createPendingOpenings())
  openings.start(opening(host, 'Hello', 'b'))
  const first = show(host, openings)
  await settle()
  expect(first.draft()).toBe('Hello')
  // A reload: only the draft and what this window keeps are left.
  dispose!()
  openings = createRoot(() => createPendingOpenings())
  const view = show(host, openings)
  await view.type('Hello')
  await view.send()
  expect(host.kept).toHaveLength(1)
  expect(view.draft()).toBe('')
})

test('after an opening message, who pays follows the setting', async () => {
  for (const again of [false, true]) {
    conversation += 1
    const host = server()
    setOctyDefaultPayer('w-once', 'byo_api')
    const openings = createRoot(() => createPendingOpenings())
    // New conversation sends the payer of that moment with the first message.
    const first = opening(host, 'Hello', 'b')
    if (again) host.state.lose = 1
    openings.start({
      ...first,
      requestedChoices: { ...first.requestedChoices!, payer: 'byo_api' as const },
    })
    const view = show(host, openings)
    await settle()
    setOctyDefaultPayer('w-once', 'hq_managed')
    // Unanswered, its text is back in the draft; another message is written over it.
    if (again) await view.leaveAndReturn()
    await view.type('Plan the launch')
    await view.send()
    expect(host.kept.map(({ body }) => body.requestedPayer)).toEqual([
      { fundingSource: 'byo_api' },
      { fundingSource: 'hq_managed' },
    ])
    dispose!()
    dispose = undefined
  }
})
