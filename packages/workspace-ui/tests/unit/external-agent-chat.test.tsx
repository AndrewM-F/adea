// #387: the line above the composer of a chat with an agent that lives with a provider. It follows
// what became of the last message, and has the timeline read again when an answer landed: on this
// computer's own workspace nothing else says that one did.
import { afterAll, afterEach, beforeEach, expect, jest, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { ApiExternalAgentDeliveryStatus } from '@adea-ai/api-client'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal, flush } = await import('solid-js')
const { ExternalAgentChatStatus } = await import('../../src/external-agent-chat')

let dispose: (() => void) | undefined
beforeEach(() => {
  jest.useFakeTimers()
})
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
  jest.useRealTimers()
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const delivery = (
  messageId: string,
  state: ApiExternalAgentDeliveryStatus['state']
): ApiExternalAgentDeliveryStatus => ({ messageId, state, failureCode: null, late: false })

function mount(initial: readonly ApiExternalAgentDeliveryStatus[]) {
  const state = {
    deliveries: initial as readonly ApiExternalAgentDeliveryStatus[],
    failing: false,
    reads: 0,
    timelineReads: 0,
  }
  const [sent, setSent] = createSignal(0)
  const [channel, setChannel] = createSignal('channel-1')
  dispose = render(
    () => (
      <ExternalAgentChatStatus
        client={
          {
            channelExternalDeliveries: async () => {
              state.reads += 1
              if (state.failing) throw new Error('bridge unavailable')
              return { deliveries: state.deliveries }
            },
          } as never
        }
        workspaceId="workspace-1"
        channelId={channel()}
        agent={
          {
            id: 'agent-grok',
            external: {
              provider: 'grok_bot',
              state: 'ready',
              webhookSet: true,
              sharedContext: true,
            },
          } as never
        }
        sentKey={sent()}
        onTimelineChange={() => (state.timelineReads += 1)}
      />
    ),
    document.body
  )
  return {
    state,
    send: () => {
      setSent((count) => count + 1)
      flush()
    },
    open: (channelId: string) => {
      setChannel(channelId)
      flush()
    },
  }
}

const pass = (ms = 0) => jest.advanceTimersByTimeAsync(ms)
const text = () => document.body.textContent ?? ''

test('one read that fails does not end the wait for the answer', async () => {
  const chat = mount([delivery('m1', 'sent')])
  await pass()
  expect(text()).toContain('Sent. Waiting for an answer.')
  chat.state.failing = true
  await pass(3_000)
  expect(text()).toContain('Sent. Waiting for an answer.')
  chat.state.failing = false
  chat.state.deliveries = [delivery('m1', 'answered')]
  await pass(3_000)
  expect(text()).toContain('Answered')
  expect(chat.state.timelineReads).toBe(1)
})

test('an answer that landed just before the next message was sent still shows', async () => {
  const chat = mount([delivery('m1', 'sent')])
  await pass()
  // The answer lands between two reads, and the person sends again before the next one.
  chat.state.deliveries = [delivery('m2', 'sent'), delivery('m1', 'answered')]
  chat.send()
  await pass()
  expect(chat.state.timelineReads).toBe(1)
})

test('a message this window hands over a moment later is followed to its answer', async () => {
  // A signed-in workspace: the message is posted first, and delivered on the carrier's next pass.
  const chat = mount([delivery('m1', 'answered')])
  await pass()
  chat.send()
  await pass()
  chat.state.deliveries = [delivery('m2', 'sent'), delivery('m1', 'answered')]
  await pass(3_000)
  expect(text()).toContain('Sent. Waiting for an answer.')
  const before = chat.state.timelineReads
  chat.state.deliveries = [delivery('m2', 'answered'), delivery('m1', 'answered')]
  await pass(3_000)
  expect(chat.state.timelineReads).toBe(before + 1)
  // Nothing is waiting any more: no more reads.
  const reads = chat.state.reads
  await pass(60_000)
  expect(chat.state.reads).toBe(reads)
})

test('a message no machine here delivers is not looked for forever', async () => {
  const chat = mount([])
  await pass()
  chat.send()
  await pass(60_000)
  const reads = chat.state.reads
  expect(reads).toBeGreaterThan(2)
  await pass(60_000)
  expect(chat.state.reads).toBe(reads)
})

test('a chat opened after its answer landed elsewhere reads its timeline again', async () => {
  const chat = mount([delivery('m1', 'answered')])
  await pass()
  expect(chat.state.timelineReads).toBe(1)
  chat.state.deliveries = []
  chat.open('channel-2')
  await pass()
  expect(chat.state.timelineReads).toBe(1)
  expect(text()).not.toContain('Answered')
})

test('nothing is read after the chat is closed', async () => {
  const chat = mount([delivery('m1', 'sent')])
  await pass()
  dispose?.()
  dispose = undefined
  const reads = chat.state.reads
  await pass(30_000)
  expect(chat.state.reads).toBe(reads)
})
