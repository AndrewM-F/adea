// Which host a new conversation starts on, over a Roam connection held in memory.
import { describe, expect, test } from 'bun:test'
import { RoamError } from '@adea-ai/types/roam/core'
import type { RoamProvider } from '@adea-ai/types/roam/providers'
import { flush } from 'solid-js'

import { keptHost } from '../../src/composer-keep'
import type { NewConversationStart } from '../../src/new-conversation'
import {
  octyRunsHere,
  publishMachineSelection,
  publishThisMachineDevice,
} from '../../src/machine-selection'
import { composerFailureMessage } from '../../src/message-composer'
import { createChatHost, type RoamChatOps } from '../../src/roam/chat-host'
import { fakeRoam } from './roam-fake'

const groq = { provider: 'p1', type: 'groq', method: 'api_key', set: true, signInAgain: false }
const start = (
  over: Partial<NewConversationStart> = {},
  submission: Partial<NewConversationStart['submission']> = {}
): NewConversationStart => ({
  agentId: 'lead',
  leadModel: {
    provider: 'groq',
    providerModel: 'big',
    fundingSource: 'byo_api',
    thinkingLevel: 'high',
  },
  requestedChoices: {},
  submission: {
    artifactIds: [],
    mentions: [],
    bodyText: 'Plan the launch',
    idempotencyKey: 'k1',
    ...submission,
  },
  ...over,
})

type Handler = (input: any) => unknown
function machine(calls: Record<string, Handler> = {}) {
  const now: { providers?: object[]; end?: RoamError } = { providers: [groq] }
  const fake = fakeRoam<RoamChatOps>(
    {
      'spend.state': () => ({ capUsd: 5, spentUsd: 0, unpricedTokens: 0, state: 'open' }),
      'sessions.models': () => ({
        complete: true,
        providers: [
          { id: 'p0', name: 'Groq', available: true, models: [{ id: 'big' }] },
          { id: 'p1', name: 'Groq', available: true, models: [{ id: 'big' }] },
        ],
      }),
      'sessions.create': () => ({ session: 's1', conversation: '1' }),
      'sessions.archive': () => undefined,
      'conversation.send': () => undefined,
      ...calls,
    },
    ({ handlers }) => {
      if (now.end) handlers.onEnd?.(now.end)
      else if (now.providers) handlers.onEvent({ providers: now.providers as RoamProvider[] })
    }
  )
  const asked = (op: string) => fake.made.filter((each) => each.op === op).map(({ input }) => input)
  return { ...fake, now, asked }
}
/** After a restart: only what the browser keeps is there. */
const newWindow = () => createChatHost(5_000, keptHost)
/** Nothing was made or sent on Roam, so the chat starts on the Pi host. */
const untouched = (on: ReturnType<typeof machine>) => {
  expect(on.asked('sessions.create')).toEqual([])
  expect(on.asked('conversation.send')).toEqual([])
}

describe('with a usable key', () => {
  test('the chat starts on Roam with the model asked for and the provider that has the key', async () => {
    const on = machine()
    expect(await createChatHost().start('w', on.roam, start())).toEqual({
      session: 's1',
      conversation: '1',
    })
    expect(on.asked('sessions.create')).toEqual([
      { model: { provider: 'p1', model: 'big', thinking: 'high' } },
    ])
    expect(on.asked('conversation.send')).toEqual([
      {
        session: 's1',
        conversation: '1',
        parts: ['Plan the launch'],
        whenBusy: 'followUp',
        requestId: 'k1',
      },
    ])
  })
})

describe('the chat stays on the Pi host', () => {
  test.each([
    ['no key', []],
    ['a provider without its key', [{ ...groq, set: false }]],
    ['a key that needs a new sign-in', [{ ...groq, signInAgain: true }]],
    ['a key of another provider', [{ ...groq, type: 'openai' }]],
    ['a sign-in where the person pays by key', [{ ...groq, method: 'oauth' }]],
  ])('%s', async (_name, providers) => {
    const on = machine()
    on.now.providers = providers
    expect(await createChatHost().start('w', on.roam, start())).toBeUndefined()
    untouched(on)
  })

  test('no answer in five seconds', async () => {
    const on = machine()
    on.now.providers = undefined
    const from = performance.now()
    expect(await createChatHost().start('w', on.roam, start())).toBeUndefined()
    const took = performance.now() - from
    expect(took).toBeGreaterThan(4_900)
    expect(took).toBeLessThan(6_000)
    untouched(on)
    expect(on.live('providers.watch')).toEqual([])
  }, 10_000)

  test('Roam refuses the question', async () => {
    const on = machine()
    on.now.end = new RoamError('off')
    expect(await createChatHost().start('w', on.roam, start())).toBeUndefined()
    untouched(on)
  })

  test.each<[string, NewConversationStart]>([
    ['a group', start({ groupAgentIds: ['lead', 'other'] })],
    ['a conversation in a project', start({ projectId: 'project' })],
    ['another Agent', start({ leadModel: undefined })],
    ['a file', start({}, { artifactIds: ['file'] })],
    ['a mention', start({}, { mentions: [{ kind: 'agent', agentId: 'other' }] as never })],
    [
      'Adea pays',
      start({ leadModel: { provider: 'groq', providerModel: 'big', fundingSource: 'hq_managed' } }),
    ],
    ['another payer is asked for', start({ requestedChoices: { payer: 'external_subscription' } })],
  ])('%s, without asking Roam', async (_name, each) => {
    const on = machine()
    expect(await createChatHost().start('w', on.roam, each)).toBeUndefined()
    untouched(on)
    expect(on.watches).toEqual([])
  })

  test('a model Roam does not have', async () => {
    const on = machine({ 'sessions.models': () => ({ complete: true, providers: [] }) })
    expect(await createChatHost().start('w', on.roam, start())).toBeUndefined()
    untouched(on)
  })

  test('spending is not counted there', async () => {
    const on = machine({
      'spend.state': () => {
        throw new RoamError('unavailable')
      },
    })
    expect(await createChatHost().start('w', on.roam, start())).toBeUndefined()
    untouched(on)
  })

  test('Roam says the workspace pays, and the empty session is put away', async () => {
    const on = machine({
      'conversation.send': () => {
        throw new RoamError('forbidden', 'workspace_spend_unavailable')
      },
    })
    const host = createChatHost()
    expect(await host.start('w', on.roam, start())).toBeUndefined()
    expect(on.asked('sessions.archive')).toEqual([{ session: 's1' }])
    expect(await host.start('w', on.roam, start())).toBeUndefined()
    expect(on.asked('conversation.send')).toHaveLength(1)
  })
})

describe('the host is chosen once', () => {
  test('a key added later counts for the next conversation, not for one that has begun', async () => {
    const on = machine()
    on.now.providers = []
    const host = createChatHost()
    expect(await host.start('w', on.roam, start())).toBeUndefined()
    on.now.providers = [groq]
    // The same message again, as when the Pi host's answer was lost.
    expect(await host.start('w', on.roam, start())).toBeUndefined()
    untouched(on)
    expect(await host.start('w', on.roam, start({}, { idempotencyKey: 'k2' }))).toEqual({
      session: 's1',
      conversation: '1',
    })
  })

  test('a lost answer is tried again in the same session, under the same id, also without the key', async () => {
    let lost = true
    const on = machine({
      'conversation.send': () => {
        if (lost) throw new RoamError('unavailable')
      },
    })
    const host = createChatHost()
    const failure = await host.start('w', on.roam, start()).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(Error)
    lost = false
    on.now.providers = []
    expect(await host.start('w', on.roam, start())).toEqual({ session: 's1', conversation: '1' })
    expect(on.asked('sessions.create')).toHaveLength(1)
    const [first, second] = on.asked('conversation.send')
    expect(second).toEqual(first)
  })

  test('after a restart a message whose answer was lost goes to the same session, or stays off Roam', async () => {
    let lost = true
    const on = machine({
      'conversation.send': () => {
        if (lost) throw new RoamError('unavailable')
      },
    })
    await newWindow()
      .start('w', on.roam, start())
      .catch(() => {})
    lost = false
    on.now.providers = []
    expect(await newWindow().start('w', on.roam, start())).toEqual({
      session: 's1',
      conversation: '1',
    })
    expect(on.asked('sessions.create')).toHaveLength(1)
    // One that went to the Pi host stays there, also when a key was added since.
    const other = start({}, { idempotencyKey: 'k2' })
    expect(await newWindow().start('w', on.roam, other)).toBeUndefined()
    on.now.providers = [groq]
    expect(await newWindow().start('w', on.roam, other)).toBeUndefined()
    expect(on.asked('conversation.send')).toHaveLength(2)
  })

  test('a session deleted before the message was sent again does not hold the message for good', async () => {
    let session = 0
    const on = machine({
      'sessions.create': () => ({ session: `s${(session += 1)}`, conversation: '1' }),
      'conversation.send': (input) => {
        if (input.session === 's1')
          throw new RoamError(
            on.asked('conversation.send').length === 1 ? 'unavailable' : 'not_found'
          )
      },
    })
    const host = newWindow()
    const send = () => host.start('w', on.roam, start({}, { idempotencyKey: 'k3' }))
    for (const _ of ['its answer is lost', 'it is deleted'])
      expect(await send().catch((error: unknown) => error)).toBeInstanceOf(Error)
    expect(await send()).toEqual({ session: 's2', conversation: '1' })
  })

  test('at the spending limit nothing starts on either host, until the limit is raised', async () => {
    let state = 'reached'
    const on = machine({
      'spend.state': () => ({ capUsd: 5, spentUsd: 5, unpricedTokens: 0, state }),
    })
    // Roam hides the providers then.
    on.now.providers = []
    const host = createChatHost()
    const failure = await host.start('w', on.roam, start()).catch((error: unknown) => error)
    untouched(on)
    expect(composerFailureMessage(failure)).toBe(
      'Not sent. Pi Roam spent $5.00 of the $5.00 spend cap. Raise it in Settings, Octy, to send again. Your draft is kept.'
    )
    state = 'open'
    on.now.providers = [groq]
    expect(await host.start('w', on.roam, start())).toEqual({ session: 's1', conversation: '1' })
  })

  test('a limit reached while it is sent is told, and nothing goes to the other host', async () => {
    const on = machine({
      'conversation.send': () => {
        throw new RoamError('forbidden', 'spend_limit_reached')
      },
    })
    const failure = await createChatHost()
      .start('w', on.roam, start())
      .catch((error: unknown) => error)
    expect(composerFailureMessage(failure)).toStartWith('Not sent. ')
    expect(composerFailureMessage(failure)).toContain('cap')
  })
})

const octyRunsOn = (deviceId: string) =>
  publishMachineSelection('w', {
    machines: [],
    choice: { machine: { deviceId, name: 'Desk', state: 'online' }, reason: 'chosen' } as never,
  })

test('only the computer that runs Octy counts as here', () => {
  expect(octyRunsHere('w')).toBe(false)
  octyRunsOn('desk')
  flush()
  expect(octyRunsHere('w')).toBe(false)
  publishThisMachineDevice('w', 'laptop')
  flush()
  expect(octyRunsHere('w')).toBe(false)
  publishThisMachineDevice('w', 'desk')
  flush()
  expect(octyRunsHere('w')).toBe(true)
})
