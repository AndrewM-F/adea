// #387: the line above the composer of a chat with an agent that lives with a provider. It follows
// what became of the last message, and has the timeline read again when an answer landed: on this
// computer's own workspace nothing else says that one did.
import { afterAll, afterEach, beforeEach, expect, jest, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { ApiExternalAgentDeliveryStatus } from '@adea-ai/api-client'

import type { ExternalAgentWaiting } from '../../src/external-agent-waiting'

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
    /** Holds the timeline read an answer asks for, when set. */
    timeline: undefined as Promise<unknown> | undefined,
    waiting: undefined as ExternalAgentWaiting | undefined,
    retried: [] as string[],
    workingStatus: undefined as { text: string; at: string; expiresAt: string } | undefined,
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
              return state.workingStatus
                ? { deliveries: state.deliveries, workingStatus: state.workingStatus }
                : { deliveries: state.deliveries }
            },
            retryExternalDelivery: async (_ws: string, _ch: string, messageId: string) => {
              state.retried.push(messageId)
              const queued: ApiExternalAgentDeliveryStatus = {
                messageId,
                state: 'queued',
                failureCode: null,
                late: false,
              }
              state.deliveries = [queued]
              return { delivery: queued }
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
        onTimelineChange={() => {
          state.timelineReads += 1
          return state.timeline
        }}
        onWaitingChange={(waiting) => (state.waiting = waiting)}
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

test('a long wait is looked at less and less, and a settled one not at all', async () => {
  const chat = mount([delivery('m1', 'sent')])
  await pass()
  const readsIn = async (ms: number) => {
    const before = chat.state.reads
    await pass(ms)
    return chat.state.reads - before
  }
  expect(await readsIn(60_000)).toBe(60)
  await pass(2 * 60_000)
  expect(await readsIn(60_000)).toBe(20)
  await pass(7 * 60_000)
  expect(await readsIn(60_000)).toBe(4)
  chat.state.deliveries = [delivery('m1', 'failed')]
  await pass(15_000)
  expect(await readsIn(10 * 60_000)).toBe(0)
})

test('a failed read is not repeated at the fast pace, and is given up', async () => {
  const chat = mount([])
  chat.state.failing = true
  await pass(10 * 60_000)
  expect(chat.state.reads).toBeLessThanOrEqual(12)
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

test('a wait is told from the send until the answer is on show', async () => {
  const chat = mount([delivery('m1', 'answered')])
  await pass()
  expect(chat.state.waiting).toBeUndefined()
  chat.send()
  expect(chat.state.waiting).toMatchObject({ channelId: 'channel-1', phase: 'sending' })
  chat.state.deliveries = [delivery('m2', 'queued'), delivery('m1', 'answered')]
  await pass(3_000)
  expect(chat.state.waiting).toMatchObject({ messageId: 'm2', phase: 'queued' })
  chat.state.deliveries = [delivery('m2', 'sent'), delivery('m1', 'answered')]
  await pass(3_000)
  expect(chat.state.waiting).toMatchObject({ messageId: 'm2', phase: 'sent' })

  let shown!: () => void
  chat.state.timeline = new Promise<void>((resolve) => (shown = resolve))
  chat.state.deliveries = [delivery('m2', 'answered'), delivery('m1', 'answered')]
  await pass(3_000)
  expect(chat.state.waiting).toMatchObject({ messageId: 'm2' })
  shown()
  await pass()
  expect(chat.state.waiting).toBeUndefined()
})

test('a message that failed, or that nothing here delivers, is not waited for', async () => {
  const chat = mount([delivery('m1', 'sent')])
  await pass()
  chat.state.deliveries = [delivery('m1', 'failed')]
  await pass(3_000)
  expect(chat.state.waiting).toBeUndefined()
  expect(text()).toContain('Not delivered')
  chat.send()
  await pass(60_000)
  expect(chat.state.waiting).toBeUndefined()
})

test('a newly posted message is awaited even if mounted after an earlier answered delivery', async () => {
  let deliveries: readonly ApiExternalAgentDeliveryStatus[] = [delivery('m1', 'answered')]
  let waiting: ExternalAgentWaiting | undefined
  dispose = render(
    () => (
      <ExternalAgentChatStatus
        client={
          {
            channelExternalDeliveries: async () => ({ deliveries }),
          } as never
        }
        workspaceId="workspace-1"
        channelId="channel-1"
        agent={
          {
            id: 'agent-dot',
            external: {
              provider: 'openai_dot',
              state: 'ready',
              webhookSet: true,
              sharedContext: true,
            },
          } as never
        }
        sentKey={1}
        sentMessageId="m2"
        onTimelineChange={() => undefined}
        onWaitingChange={(next) => (waiting = next)}
      />
    ),
    document.body
  )
  expect(waiting).toMatchObject({ channelId: 'channel-1', messageId: 'm2', phase: 'sending' })
  await pass()
  expect(waiting).toMatchObject({ channelId: 'channel-1', messageId: 'm2', phase: 'sending' })
  deliveries = [delivery('m2', 'sent'), delivery('m1', 'answered')]
  await pass(3_000)
  expect(waiting).toMatchObject({ channelId: 'channel-1', messageId: 'm2', phase: 'sent' })
})

test('a failed delivery shows a Retry button that resends the same messageId', async () => {
  const chat = mount([
    { messageId: 'm-fail', state: 'failed', failureCode: 'WEBHOOK_NOT_FOUND', late: false },
  ])
  await pass()
  expect(text()).toContain('Not delivered: the routine webhook URL was not found (404)')
  const button = document.body.querySelector('button')
  expect(button?.textContent).toBe('Retry')
  button!.click()
  await pass()
  expect(chat.state.retried).toEqual(['m-fail'])
  expect(chat.state.waiting).toEqual({
    channelId: 'channel-1',
    messageId: 'm-fail',
    phase: 'queued',
  })
  chat.state.deliveries = [delivery('m-fail', 'answered')]
  await pass(3_000)
  expect(text()).toContain('Answered')
  expect(document.body.querySelector('button')).toBeNull()
})

test('transient workingStatus shows in waiting row and clears once answered', async () => {
  const chat = mount([delivery('m-work', 'sent')])
  await pass()
  chat.state.workingStatus = {
    text: 'Checking CI logs…',
    at: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  }
  await pass(3_000)
  expect(chat.state.waiting).toEqual({
    channelId: 'channel-1',
    messageId: 'm-work',
    phase: 'sent',
    workingText: 'Checking CI logs…',
  })
  chat.state.workingStatus = undefined
  chat.state.deliveries = [delivery('m-work', 'answered')]
  await pass(3_000)
  expect(chat.state.waiting).toBeUndefined()
  expect(text()).toContain('Answered')
})
