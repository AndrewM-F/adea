// #386: a follow-up typed while the chat's lead turn runs joins that run, as in Pi, instead of
// waiting behind it as a second turn. The message is still posted to the transcript; only the turn
// is skipped. A run that does not take it (it just ended, or an older machine) gets a turn.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { AgentSummary, ChannelSummary, MessageSummary } from '@adea-ai/types'
import type { Accessor } from 'solid-js'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal, Show } = await import('solid-js')
const { QueryClient, QueryClientProvider } = await import('@tanstack/solid-query')
const { ConversationSurface } = await import('../../src/conversation-surface')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const wait = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms))
const { until } = await import('./until')
const settle = async () => {
  for (let index = 0; index < 20; index += 1) await wait()
}
const noop = () => undefined
const settled = async () => undefined

const lead = {
  id: 'agent-lead',
  workspaceId: 'w-steer',
  name: 'Octy',
  lifecycleState: 'active',
  isWorkspaceLead: true,
  profile: { id: 'p', state: 'available', version: '1' },
} as unknown as AgentSummary
const channel = {
  createdAt: '2026-11-27T21:00:00.000Z',
  id: 'c-lead',
  kind: 'direct_agent',
  agentId: lead.id,
  lifecycleState: 'active',
  participants: [],
  title: 'Octy',
  updatedAt: '2026-11-27T21:00:00.000Z',
  version: 1,
  visibility: 'private',
  workspaceId: 'w-steer',
} as unknown as ChannelSummary

const message = (id: string, sequence: number, bodyText: string): MessageSummary => ({
  id,
  workspaceId: 'w-steer',
  channelId: channel.id,
  bodyText,
  artifactIds: [],
  mentions: [],
  deleted: false,
  sender: { kind: 'user', userId: 'current-user' },
  sequence,
  version: 1,
  createdAt: '2026-11-27T21:52:00.000Z',
  updatedAt: '2026-11-27T21:52:00.000Z',
})

const running = (messageId: string) => ({
  schemaVersion: 'adea-lead-turn/v1',
  intentId: `intent-${messageId}`,
  messageId,
  state: 'running',
  availability: 'available',
  dispatchId: `dispatch_${'a'.repeat(32)}`,
})

function workspace(steer: 'delivered' | 'refused' | 'lost', failPosts = 0) {
  const messages: MessageSummary[] = [message('m-first', 1, 'Plan the launch')]
  let latest = running('m-first')
  let mode = steer
  let statusReads = 0
  let failing = failPosts
  const posted: { bodyText: string; leadTurn: boolean }[] = []
  const steered: Record<string, unknown>[] = []
  const client = {
    listMessages: async () => ({ messages: [...messages] }),
    createMessage: async (
      _workspaceId: string,
      _channelId: string,
      body: { bodyText: string; leadTurn?: boolean }
    ) => {
      if (failing > 0) {
        failing -= 1
        throw new Error('offline')
      }
      const created = message(`m-${messages.length + 1}`, messages.length + 1, body.bodyText)
      messages.push(created)
      posted.push({ bodyText: body.bodyText, leadTurn: body.leadTurn === true })
      return {
        message: created,
        ...(body.leadTurn
          ? { leadTurn: { intentId: `intent-${created.id}`, messageId: created.id } }
          : {}),
      }
    },
    messageLeadTurn: async (_workspaceId: string, request: Record<string, unknown>) => {
      steered.push(request)
      if (mode === 'lost') throw new Error('RELAY_UNAVAILABLE')
      if (mode === 'refused')
        throw Object.assign(new Error('not running'), { code: 'PI_SESSION_NOT_RUNNING' })
      return { outcome: 'delivered', requestId: request.requestId }
    },
    getChannelLeadTurn: async () => ({ leadTurn: latest }),
    getLeadTurnStatus: async () => {
      statusReads += 1
      return { leadTurn: latest }
    },
    getLeadTurnProgress: async () => ({ events: [], cursor: 0 }),
    getModelSelectionFunding: async () => ({ funding: { state: 'unavailable' } }),
    localAgentPort: () => undefined,
  }
  /** The machine answers again, once the run it was asked about is over. */
  const recover = () => {
    mode = 'delivered'
    latest = { ...latest, state: 'completed' }
  }
  /** The run finished, but its answer could not be saved to the chat. */
  const finishUnsaved = () => {
    latest = {
      ...latest,
      state: 'completed',
      reasonCode: 'PUBLICATION_WITHHELD',
      observedAt: new Date().toISOString(),
    } as typeof latest
  }
  const endRun = () => {
    latest = { ...latest, state: 'completed' }
  }
  return { client, posted, steered, endRun, recover, finishUnsaved, reads: () => statusReads }
}

async function send() {
  await settle()
  document
    .querySelector('form')!
    .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  await settle()
  await wait(50)
  await settle()
}

async function sendWhileRunning(
  steer: 'delivered' | 'refused' | 'lost',
  failPosts = 0,
  opened: Accessor<boolean> = () => true,
  over: Record<string, unknown> = {},
  host = workspace(steer, failPosts)
) {
  Object.assign(host.client, over)
  const [draft, setDraft] = createSignal('')
  const surface = () => (
    <ConversationSurface
      agents={[lead]}
      artifacts={[]}
      channel={channel}
      client={host.client as never}
      draft={draft()}
      onDraftChange={setDraft}
      onOpenDetails={noop}
      onOpenSearch={noop}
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
      workspaceId="w-steer"
    />
  )
  dispose = render(
    () => (
      <QueryClientProvider client={new QueryClient()}>
        <Show when={opened()}>{surface()}</Show>
      </QueryClientProvider>
    ),
    document.body
  )
  await settle()
  await wait(50)
  await settle()
  setDraft('Use the blue palette')
  await send()
  return host
}

test('a follow-up sent while the lead works joins its run and starts no turn of its own', async () => {
  const host = await sendWhileRunning('delivered')
  expect(host.steered).toHaveLength(1)
  expect(host.steered[0]).toMatchObject({
    dispatchId: `dispatch_${'a'.repeat(32)}`,
    messageId: 'm-first',
    text: 'Use the blue palette',
  })
  expect(String(host.steered[0]!.requestId)).toMatch(/^pi-lead-message:[0-9a-f]{32}$/)
  // The message stays in the transcript, the one authority, without a second turn.
  expect(host.posted).toEqual([{ bodyText: 'Use the blue palette', leadTurn: false }])
})

const waiting = async () => ({ leadTurn: { ...running('m-first'), state: 'awaiting_input' } })

test('a message sent while the turn waits on a question answers it and starts no turn', async () => {
  const host = workspace('delivered')
  const requestId = `pi-question:${'0'.repeat(32)}`
  const answered: Record<string, unknown>[] = []
  Object.assign(host.client, {
    getChannelLeadTurn: waiting,
    getLeadTurnStatus: waiting,
    leadTurnEvents: () => ({
      events: async (afterSeq: number) => ({
        events: afterSeq
          ? []
          : [
              {
                kind: 'question.requested',
                eventId: 'q',
                payload: {
                  schemaVersion: 1,
                  requestId,
                  eligibility: { eligible: true, command: 'pi-durable.lead.question-answer' },
                  questions: [{ id: 'c', prompt: 'Which color?', required: true, kind: 'text' }],
                },
              },
            ],
        nextSeq: 1,
        complete: true,
      }),
    }),
    answerLeadQuestion: async (_workspaceId: string, request: Record<string, unknown>) => {
      answered.push(request)
      return {}
    },
  })
  await sendWhileRunning('delivered', 0, () => true, {}, host)
  expect(answered).toHaveLength(1)
  expect(answered[0]).toMatchObject({
    requestId,
    messageId: 'm-first',
    answers: [{ questionId: 'c', text: 'Use the blue palette' }],
  })
  expect(host.steered).toEqual([])
  expect(host.posted).toEqual([{ bodyText: 'Use the blue palette', leadTurn: false }])
})

test('a follow-up the run does not take goes as its own turn', async () => {
  const host = await sendWhileRunning('refused')
  expect(host.steered).toHaveLength(1)
  expect(host.posted).toEqual([{ bodyText: 'Use the blue palette', leadTurn: true }])
})

test('a follow-up whose answer was lost keeps its draft, and sent again is not run twice', async () => {
  const host = await sendWhileRunning('lost')
  // The run may have it, so no second turn is started for it.
  expect(host.posted).toEqual([])
  expect(host.steered).toHaveLength(2)
  host.recover()
  document
    .querySelector('form')!
    .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  await until(() => host.posted.length > 0, 'the post')
  expect(host.steered).toHaveLength(3)
  expect(host.steered[2]).toEqual(host.steered[0])
  expect(host.posted).toEqual([{ bodyText: 'Use the blue palette', leadTurn: false }])
})

test('a follow-up whose answer was lost asks its run again after the conversation was left', async () => {
  const [opened, setOpened] = createSignal(true)
  const host = await sendWhileRunning('lost', 0, opened)
  expect(host.posted).toEqual([])
  host.recover()
  setOpened(false)
  await settle()
  setOpened(true)
  await wait(50)
  await send()
  await until(() => host.posted.length > 0, 'the post')
  expect(host.steered).toHaveLength(3)
  expect(host.steered[2]).toEqual(host.steered[0])
  expect(host.posted).toEqual([{ bodyText: 'Use the blue palette', leadTurn: false }])
})

test('a finished turn whose answer is not in the chat yet is read again', async () => {
  const host = await sendWhileRunning('delivered')
  host.finishUnsaved()
  // Showing the window again reads at once, as the poll's next tick does.
  const again = async () => {
    const before = host.reads()
    document.dispatchEvent(new Event('visibilitychange'))
    await until(() => host.reads() > before, 'the turn to be read again')
    await settle()
    return host.reads() - before
  }
  expect(await again()).toBe(1)
  expect(await again()).toBe(1)
})

test('a follow-up the run took, whose post failed, is not answered again when it is sent again', async () => {
  const host = await sendWhileRunning('delivered', 1)
  expect(host.steered).toHaveLength(1)
  expect(host.posted).toEqual([])
  // The run answers both messages and ends before the person sends the kept draft again.
  host.endRun()
  document.querySelector<HTMLButtonElement>('button[aria-label="Refresh status"]')!.click()
  await wait(50)
  await send()
  expect(host.posted).toEqual([{ bodyText: 'Use the blue palette', leadTurn: false }])
})

test('that holds when the conversation was left and opened again in between', async () => {
  const [opened, setOpened] = createSignal(true)
  const host = await sendWhileRunning('delivered', 1, opened)
  expect(host.steered).toHaveLength(1)
  host.endRun()
  setOpened(false)
  await settle()
  setOpened(true)
  await wait(50)
  await send()
  expect(host.posted).toEqual([{ bodyText: 'Use the blue palette', leadTurn: false }])
})

const choice = (hex: string) => ({
  connectionRef: `mconn_${hex.repeat(32)}`,
  providerModel: `model-${hex}`,
})
const connection = (hex: string) => ({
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
})

test('a message whose answer was lost is sent again with the model it asked for', async () => {
  const target = {
    location: 'local_device',
    harness: 'pi_durable',
    harnessVersion: '1.1.0',
    providerBinding: 'pi_durable_models',
  }
  let defaultHex = 'a'
  const requested: unknown[] = []
  const [opened, setOpened] = createSignal(true)
  const host = await sendWhileRunning('refused', 0, opened, {
    listModelConnections: async () => ({
      availability: 'available',
      target,
      canManage: true,
      connections: [connection('a'), connection('b')],
    }),
    getWorkspaceModelDefaults: async () => ({
      availability: 'available',
      defaults: { revision: 1, lead: choice(defaultHex) },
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
    // The server keeps the message, and its answer never arrives.
    createMessage: async (_w: string, _c: string, body: { requestedModelSelections?: unknown }) => {
      requested.push(body.requestedModelSelections)
      throw new Error('offline')
    },
  })
  host.endRun()
  setOpened(false)
  await settle()
  // Another window sets another default model before the draft is sent again.
  defaultHex = 'b'
  setOpened(true)
  await wait(50)
  await send()
  const first = { lead: { selectionRef: `msel_${'a'.repeat(32)}`, selectionRevision: 1 } }
  expect(requested).toEqual([first, first])
})

/** Voice mode on this computer, whose engine the test speaks through. */
function voiceClient() {
  const available = { route: { provider: 'apple' }, availability: { status: 'available' } }
  const answers: string[] = []
  let onEvent: ((event: unknown) => void) | undefined
  const client = {
    platform: 'desktop',
    capabilities: async () => ({
      platform: 'desktop',
      speechToText: available,
      textToSpeech: available,
    }),
    permission: async () => ({ state: 'granted' }),
    settings: {
      read: () => ({ settings: { dictation: { autoSend: false } } }),
      subscribe: () => () => {},
    },
    converse: async (options: { onEvent: (event: unknown) => void }) => {
      onEvent = options.onEvent
      return {
        respond: async (text: string) => void answers.push(text),
        listen: async () => {},
        stopListening: async () => {},
        end: async () => {},
        cancel: async () => {},
        done: new Promise<void>(() => {}),
      }
    },
  }
  return { client, answers, event: (event: unknown) => onEvent?.(event) }
}

test('voice mode stops waiting when the turn it asked for fails', async () => {
  const host = workspace('refused')
  let state = 'running'
  const latest = () => ({ leadTurn: { ...running('m-2'), state } })
  Object.assign(host.client, {
    getChannelLeadTurn: async () =>
      host.posted.length ? latest() : { leadTurn: { ...running('m-first'), state: 'completed' } },
    getLeadTurnStatus: async () => latest(),
  })
  const voice = voiceClient()
  // Its own workspace: the transcript the tests above left behind is not this conversation's.
  const workspaceId = 'w-voice'
  dispose = render(
    () => (
      <QueryClientProvider client={new QueryClient()}>
        <ConversationSurface
          agents={[{ ...lead, workspaceId }]}
          artifacts={[]}
          channel={{ ...channel, workspaceId }}
          client={host.client as never}
          desktopVoiceMode
          draft=""
          onDraftChange={noop}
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
          voice={voice.client as never}
          workspaceId={workspaceId}
        />
      </QueryClientProvider>
    ),
    document.body
  )
  await settle()
  await wait(50)
  document.querySelector<HTMLButtonElement>('button[data-mode="toggle"]')!.click()
  await settle()
  voice.event({ type: 'listening' })
  voice.event({ type: 'transcript', text: 'Plan the launch again' })
  await settle()
  await wait(50)
  await settle()
  expect(host.posted).toEqual([{ bodyText: 'Plan the launch again', leadTurn: true }])
  expect(voice.answers).toEqual([])
  state = 'failed'
  document.dispatchEvent(new Event('visibilitychange'))
  window.dispatchEvent(new Event('focus'))
  // An empty answer closes the spoken turn, so it listens again instead of thinking for minutes.
  await until(() => voice.answers.length > 0, 'the spoken turn to close', 9_000)
  expect(voice.answers).toEqual([''])
}, 15_000)
// The message sent next takes the place of a turn still running (its state on screen may lag by a
// poll). Nothing else reads that turn or reports its answer, and a workspace kept on this computer
// has no event stream to announce it: the answer stayed unseen until the conversation was reopened.
test('the answer of a turn replaced by a follow-up still reaches the conversation', async () => {
  const { LeadTurnControls } = await import('../../src/lead-turn-controls')
  const { flush } = await import('solid-js')
  const earlier = { ...running('m-first'), state: 'starting' }
  const next = {
    schemaVersion: 'adea-lead-turn/v1',
    intentId: 'intent-next',
    messageId: 'm-next',
    state: 'blocked',
    availability: 'unavailable',
    reasonCode: 'CONVERSATION_BUSY',
  }
  const turns: Record<string, Record<string, unknown>> = {
    [earlier.intentId]: earlier,
    [next.intentId]: next,
  }
  const machineQueue = {
    state: 'queued',
    reason: 'conversation',
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  }
  const answer = (intentId: string) => ({
    leadTurn: turns[intentId]!,
    ...(turns[intentId]!.state === 'blocked' ? { machineQueue } : {}),
  })
  let reads = 0
  const client = {
    getChannelLeadTurn: async () => ({ leadTurn: earlier }),
    getLeadTurnStatus: async (_workspaceId: string, intentId: string) => answer(intentId),
    getLeadTurnProgress: async (_workspaceId: string, intentId: string) => ({
      ...answer(intentId),
      events: [],
      nextSequence: 0,
    }),
    getModelSelectionFunding: async () => ({ funding: { state: 'unavailable' } }),
    prepareLeadTurn: async (_workspaceId: string, intentId: string) => answer(intentId),
    hasLocalAgent: () => true,
  }
  const [receipt, setReceipt] = createSignal<unknown>(null)
  dispose = render(
    () => (
      <QueryClientProvider client={new QueryClient()}>
        <LeadTurnControls
          client={client as never}
          workspaceId="w-steer"
          channelId="c-lead"
          audienceEpoch={0}
          receipt={receipt() as never}
          sent={Boolean(receipt())}
          onTimelineChange={() => {
            reads += 1
          }}
        />
      </QueryClientProvider>
    ),
    document.body
  )
  const refresh = async () => {
    document.querySelector<HTMLButtonElement>('button[aria-label="Refresh status"]')!.click()
    document.dispatchEvent(new Event('visibilitychange'))
    await wait(20)
    await settle()
  }
  await wait(20)
  await settle()
  expect(document.body.textContent).toContain('Starting')
  setReceipt(next)
  flush()
  await settle()
  await refresh()
  expect(document.body.textContent).toContain('Queued')
  expect(reads).toBe(0)
  turns[earlier.intentId] = { ...earlier, state: 'completed', publishedMessageId: 'm-answer' }
  await refresh()
  expect(reads).toBe(1)
  await refresh()
  expect(reads).toBe(1)
})
