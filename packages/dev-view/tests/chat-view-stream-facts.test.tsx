// The ChatView's frame-derived facts (commands, usage, queue, run cursor and handoff
// evidence) must stay exact while a streamed window slides, and must not rescan the
// retained window for a token. The DOM is registered before the components load because
// Solid's browser build decides what it is when it is imported.
import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { RuntimeEvent } from '@adea-ai/types/dev-runtime'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal } = await import('solid-js')
const { ChatView } = await import('../src/chat/chat-view')
const { promisesSettled } = await import('./until')

afterAll(() => GlobalRegistrator.unregister())

const nextFrame = () => new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)))

const SESSION = 'session-view-facts'
const RUN = 'run-view-facts'
const SCOPE = { accountId: 'account-a', workspaceId: 'workspace-a', runtimeNodeId: 'node-a' }

let fieldReads = 0
const wrapEvent = (raw: RuntimeEvent): RuntimeEvent =>
  new Proxy(raw, {
    get(target, prop, receiver) {
      if (typeof prop === 'string') fieldReads += 1
      return Reflect.get(target, prop, receiver)
    },
  })

function fixtureEvent(
  seq: number,
  kind: RuntimeEvent['kind'],
  payload: unknown,
  over: Partial<RuntimeEvent> = {}
): RuntimeEvent {
  return {
    schemaVersion: 1,
    eventId: `view-facts-${seq}`,
    runtimeSessionId: SESSION,
    harnessRunId: RUN,
    generation: 1,
    seq: String(seq),
    occurredAt: '2026-12-30T10:00:00.000Z',
    receivedAt: '2026-12-30T10:00:00.000Z',
    source: kind === 'commands.available' ? 'acp' : 'native',
    sourceEventId: `view-facts-source-${seq}`,
    confidence: 'authoritative',
    classification: 'workspace_metadata',
    kind,
    payload,
    ...over,
  } as RuntimeEvent
}

function buildEvents(count: number): RuntimeEvent[] {
  const events: RuntimeEvent[] = []
  for (let index = 0; index < count; index += 1) {
    const seq = index + 1
    const turn = Math.floor(index / 10)
    if (seq === 450) {
      events.push(
        fixtureEvent(seq, 'usage.observed', {
          schemaVersion: 1,
          model: { providerId: 'anthropic', modelId: 'model-1' },
          generation: 1,
          context: { used: 84_000, total: 200_000 },
          cost: { amount: '0.0125', currency: 'USD' },
        })
      )
    } else if (seq === 500) {
      events.push(
        fixtureEvent(seq, 'commands.available', {
          schemaVersion: 1,
          commands: [{ name: 'review', description: 'Review changes' }, { name: 'compact' }],
        })
      )
    } else if (seq === 520) {
      events.push(fixtureEvent(seq, 'queue.updated', { version: 3 }))
    } else if (seq === 540) {
      events.push(fixtureEvent(seq, 'approval.requested', { name: 'apply' }))
    } else if (seq === 550) {
      events.push(fixtureEvent(seq, 'file.observed', { path: '/repo/src/a.ts' }))
    } else if (seq === 560) {
      events.push(fixtureEvent(seq, 'subagent.observed', { name: 'reviewer' }))
    } else if (seq % 10 === 2) {
      events.push(fixtureEvent(seq, 'turn.user_input', { text: `Question ${turn}` }))
    } else if (seq % 10 === 3) {
      events.push(fixtureEvent(seq, 'tool.started', { name: 'bash', text: `bun test ${turn}` }))
    } else if (seq % 10 === 9) {
      events.push(
        fixtureEvent(seq, 'turn.assistant_message', {
          text: `Turn ${turn} is done.`,
          messageId: `message-${turn}`,
          supersedes: 'deltas',
        })
      )
    } else {
      events.push(fixtureEvent(seq, 'turn.assistant_delta', { text: `part ${seq} ` }))
    }
  }
  return events
}

const childObservations = {
  availability: 'available' as const,
  complete: true,
  totalChildren: 2,
  children: [
    {
      delegationId: 'delegation-1',
      role: 'reviewer',
      state: 'running' as const,
      awaitingInput: false,
      stopRequested: false,
      updatedAt: '2026-12-30T10:00:00.000Z',
    },
    {
      delegationId: 'delegation-2',
      role: 'implementer',
      state: 'completed' as const,
      awaitingInput: false,
      stopRequested: false,
      updatedAt: '2026-12-30T10:00:00.000Z',
    },
  ],
}

function conversationWith(events: readonly RuntimeEvent[]) {
  return {
    runtimeSessionId: SESSION,
    scope: SCOPE,
    projectId: 'project-a',
    repoId: 'repo-a',
    worktreeId: 'worktree-a',
    title: 'A long conversation',
    status: 'active',
    archived: false,
    projection: 'chat',
    generation: 1,
    version: 1,
    activeHarnessRunId: RUN,
    draft: '',
    draftBlocks: [],
    events,
    retention: { maxEvents: 1_000, complete: true },
  } as never
}

const stateWith = (events: readonly RuntimeEvent[]) => ({
  runtimeSessionId: SESSION,
  generation: 1,
  fromSequence: '0',
  events,
  availability: { status: 'available' as const },
  retention: {
    maxEvents: 1_000,
    complete: true,
    oldestSequence: events[0]?.seq,
    newestSequence: events.at(-1)?.seq,
  },
})

test('streamed frames keep the DOM/actions exact without rescanning the window', async () => {
  const raw = buildEvents(600)
  let plain = raw.map(wrapEvent)
  let state = stateWith(plain)
  let publish!: (next: ReturnType<typeof stateWith>) => void
  const sent: Array<{ target: string; text: string }> = []
  const model = {
    openTranscript: async () => ({
      state: () => state,
      subscribe: (listener: (next: ReturnType<typeof stateWith>) => void) => {
        publish = listener
        return () => {}
      },
      close: () => {},
      loadOlder: async () => {},
      hasOlder: () => false,
    }),
    send: async (target: string, text: string) => {
      sent.push({ target, text })
    },
    cancel: async () => {},
    runState: async () => 'running' as const,
    runs: async () => [],
    attach: async () => conversationWith(plain),
  }

  const [conversation, setConversation] = createSignal(conversationWith(plain))
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(
    () => (
      <ChatView
        conversation={conversation()}
        model={model as never}
        handoff={{ childObservations }}
      />
    ),
    host
  )
  await nextFrame()
  await promisesSettled()
  await nextFrame()

  const root = host.querySelector<HTMLElement>('[data-dev-chat]')
  expect(root?.getAttribute('aria-label')).toBe('Conversation A long conversation')
  const status = host.querySelector('[data-chat-status]')
  expect(status?.getAttribute('role')).toBe('status')
  expect(status?.textContent).toContain('Live')
  const suggestions = host.querySelector('[data-chat-command-suggestions]')
  expect(suggestions?.getAttribute('aria-label')).toBe('Commands the assistant offers')
  const chip = suggestions?.querySelector('button')
  expect(chip?.textContent).toContain('/review')
  const usage = host.querySelector('[data-usage-model="model-1"]')
  expect(usage).not.toBeNull()
  expect(host.querySelector('[data-usage-cost]')?.getAttribute('title')).toBe('0.0125 USD')
  const evidence = host.querySelector('[aria-label="Evidence from the retained transcript"]')
  expect(evidence?.textContent).toContain('turn.assistant_delta #600')
  expect(evidence?.textContent).toContain('1 requested')
  expect(evidence?.textContent).toContain('Files observed1')
  expect(evidence?.textContent).toContain('Subagents observed1')
  const children = host.querySelectorAll('.dev-handoff__child')
  expect(children.length).toBe(2)
  expect(host.querySelector('[aria-label="Child delegations"]')).not.toBeNull()

  chip!.click()
  await promisesSettled()
  expect(sent).toEqual([{ target: SESSION, text: '/review' }])

  const beforeUnchanged = root!.outerHTML
  fieldReads = 0
  setConversation(conversationWith(plain))
  await nextFrame()
  await promisesSettled()
  // A host refresh for the same conversation must not rescan the retained events.
  expect(fieldReads).toBeLessThan(raw.length / 2)
  expect(root!.outerHTML).toBe(beforeUnchanged)

  let nextSeq = raw.length + 1
  const push = (event: RuntimeEvent) => {
    plain = [...plain.slice(1), wrapEvent(event)]
    state = stateWith(plain)
    publish(state)
  }

  fieldReads = 0
  for (let index = 0; index < 5; index += 1) {
    push(fixtureEvent(nextSeq++, 'turn.assistant_delta', { text: `token ${index} ` }))
    await nextFrame()
    await promisesSettled()
  }
  // Five token frames on a 600-event window would read at least 5 * 600 fields if any
  // frame-derived fact rescanned the window; only the delta rows may be read.
  expect(fieldReads).toBeLessThan(raw.length * 3)
  expect(host.querySelector('[data-chat-command-suggestions] button')).toBe(chip)
  expect(host.querySelector('.dev-handoff__child')).toBe(children[0])
  expect(evidence?.textContent).toContain(`turn.assistant_delta #${nextSeq - 1}`)
  expect(status?.textContent).toContain('Live')

  // A newer command report replaces the chips; a newer usage observation moves the context
  // figures; a file observation updates the handoff evidence count.
  push(
    fixtureEvent(nextSeq++, 'commands.available', {
      schemaVersion: 1,
      commands: [{ name: 'compact' }],
    })
  )
  await nextFrame()
  await promisesSettled()
  expect(host.querySelector('[data-chat-command-suggestions] button')?.textContent).toContain(
    '/compact'
  )

  push(
    fixtureEvent(nextSeq++, 'usage.observed', {
      schemaVersion: 1,
      model: { providerId: 'anthropic', modelId: 'model-1' },
      generation: 1,
      context: { used: 12_000, total: 100_000 },
      cost: { amount: '0.5', currency: 'USD' },
    })
  )
  await nextFrame()
  await promisesSettled()
  expect(host.querySelector('[data-usage-model="model-1"]')).not.toBeNull()
  expect(host.querySelector('[data-usage-cost]')?.getAttribute('title')).toBe('0.5 USD')

  push(fixtureEvent(nextSeq++, 'file.observed', { path: '/repo/src/b.ts' }))
  await nextFrame()
  await promisesSettled()
  expect(evidence?.textContent).toContain('2')

  dispose()
  host.remove()
})
