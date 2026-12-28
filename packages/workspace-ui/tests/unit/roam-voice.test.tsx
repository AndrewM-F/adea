// The microphone and voice mode in a conversation of Pi Roam: what is dictated goes into the draft,
// and voice mode reads the answer to what was said, never the answer to an earlier message.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { VoiceClient } from '@adea-ai/app-framework/voice'
import type { RoamEntry, RoamLive } from '@adea-ai/types/roam/conversation'
import type { RoamAgentOps } from '../../src/roam/areas'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { flush } = await import('solid-js')
const { RoamError } = await import('@adea-ai/types/roam/core')
const { workspaceStore } = await import('@adea-ai/state')
const { RoamAgentView } = await import('../../src/roam/agent-view')
const { RoamVoiceProvider } = await import('../../src/roam/voice')
const { fakeRoam, settle } = await import('./roam-fake')
const { until } = await import('./until')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
  workspaceStore.replaceConventionalState({ drafts: {} })
  localStorage.clear()
  flush()
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const live = (more: Partial<RoamLive> = {}): RoamLive => ({
  working: false,
  parts: [],
  tools: [],
  compactions: [],
  ...more,
})
const input = (id: number, text: string): RoamEntry => ({
  id,
  type: 'input',
  author: { kind: 'person', id: 'me', name: 'Me' },
  text,
  images: [],
  mentions: [],
})
const answer = (id: number, text: string, stop = 'stop'): RoamEntry => ({
  id,
  type: 'answer',
  parts: [{ type: 'text', text }],
  stop,
  model: 'm',
})
const button = (name: string) =>
  [...document.querySelectorAll('button')].find(
    (each) => (each.getAttribute('aria-label') ?? each.textContent?.trim()) === name
  )
/** A control that cannot be used says so without going out of reach of the keyboard. */
const usable = (name: string) => {
  const found = button(name)
  return found !== undefined && !found.disabled && found.getAttribute('aria-disabled') !== 'true'
}
const field = () =>
  document.querySelector<HTMLTextAreaElement>('textarea[data-slot="composer-input"]')!
const model = { provider: 'p', model: 'm', thinking: 'off' }

function open(options: { mode?: boolean; working?: boolean; refuse?: boolean } = {}) {
  const read: string[] = []
  const sent: { parts: unknown[]; whenBusy: string; requestId: string }[] = []
  let turn: ((event: unknown) => void) | undefined
  let heard: ((text: string) => void) | undefined
  const available = { route: { provider: 'apple' }, availability: { status: 'available' } }
  const voice = {
    platform: 'desktop',
    capabilities: async () => ({
      platform: 'desktop',
      speechToText: available,
      textToSpeech: available,
    }),
    settings: {
      read: () => ({ settings: { dictation: { autoSend: false }, stt: {} } }),
      subscribe: () => () => {},
    },
    permission: async () => ({ state: 'granted' }),
    dictate: async () => ({
      result: new Promise<string>((resolve) => {
        heard = resolve
      }),
      end: async () => {},
      cancel: async () => {},
    }),
    converse: async ({ onEvent }: { onEvent: (event: unknown) => void }) => {
      turn = onEvent
      return {
        respond: async (text: string) => void read.push(text),
        listen: async () => {},
        stopListening: async () => {},
        cancel: async () => {},
        done: new Promise(() => {}),
      }
    },
  } as unknown as VoiceClient
  const { roam, watches } = fakeRoam<RoamAgentOps>(
    {
      'roam.identity': () => ({ personId: 'me' }),
      'sessions.models': () => ({ complete: true, providers: [] }),
      'sessions.machines': () => ({ machines: [] }),
      'conversation.send': (message) => {
        sent.push(message)
        if (options.refuse) throw new RoamError('unavailable')
        return {}
      },
    },
    ({ op, handlers }) => {
      if (op === 'conversation.watch')
        handlers.onEvent({
          type: 'snapshot',
          entries: [input(1, 'Plan the launch')],
          live: live({ working: options.working }),
          queue: [],
          returned: [],
          figures: { spent: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 } },
          may: { send: true, stop: true, compact: false },
        })
      if (op === 'commands.scope') handlers.onEvent({ may: ['send', 'stop'], working: false })
      if (op === 'sessions.choice') handlers.onEvent({ model, name: null, archived: false })
      if (op === 'spend.watch')
        handlers.onEvent({ capUsd: 1, spentUsd: 0, unpricedTokens: 0, state: 'open' })
    }
  )
  dispose = render(
    () => (
      <RoamVoiceProvider value={() => ({ client: voice, mode: options.mode !== false })}>
        <RoamAgentView roam={roam} session="s1" conversation="1" title="T" sideViews={[]} />
      </RoamVoiceProvider>
    ),
    document.body
  )
  return {
    read,
    sent,
    hear: (text: string) => heard!(text),
    dictating: () => heard !== undefined,
    change: async (event: object) => {
      watches
        .find(({ op }) => op === 'conversation.watch')!
        .handlers.onEvent({ type: 'change', ...event })
      await settle()
    },
    say: async (text: string) => {
      await until(() => usable('Voice mode'), 'voice mode')
      button('Voice mode')!.click()
      await until(() => turn !== undefined, 'a listening turn')
      turn!({ type: 'listening' })
      turn!({ type: 'transcript', text })
      await until(() => sent.length === 1, 'the spoken message')
      await settle()
    },
  }
}

test('voice mode sends what was said on its own and reads its answer', async () => {
  workspaceStore.getState().setDraft('roam:s1:1', 'half a thought')
  const chat = open()
  await chat.say('Use the blue palette')
  expect(chat.sent[0]).toMatchObject({ parts: ['Use the blue palette'], whenBusy: 'followUp' })
  expect(field().value).toBe('half a thought')
  await chat.change({ entries: [input(2, 'Use the blue palette')], live: live({ working: true }) })
  await chat.change({ entries: [answer(3, 'I look first', 'toolUse')] })
  expect(chat.read).toEqual([])
  await chat.change({ entries: [answer(4, 'Blue it is')], live: live() })
  expect(chat.read).toEqual(['Blue it is'])
})

test('the answer to an earlier message is not read as the one to what was said', async () => {
  const chat = open({ working: true })
  await chat.say('Use the blue palette')
  await chat.change({ entries: [answer(2, 'The launch plan')] })
  await chat.change({ entries: [input(3, 'Use the blue palette')], live: live({ working: true }) })
  expect(chat.read).toEqual([])
  await chat.change({ entries: [answer(4, 'Blue it is')], live: live() })
  expect(chat.read).toEqual(['Blue it is'])
})

test('an answer that failed and is tried again does not end the wait', async () => {
  const chat = open()
  await chat.say('Use the blue palette')
  await chat.change({
    entries: [input(2, 'Use the blue palette'), answer(3, '', 'error')],
    live: live({ working: true, retry: { at: 1, error: 'busy' } }),
  })
  await chat.change({ entries: [answer(4, 'Blue it is')], live: live() })
  expect(chat.read).toEqual(['Blue it is'])
})

test('words that did not go out are in the draft, where sending them is the same message', async () => {
  const chat = open({ refuse: true })
  await chat.say('Use the blue palette')
  await until(() => field().value === 'Use the blue palette', 'the words in the draft')
  button('End voice mode')?.click()
  await settle()
  button('Send message')!.click()
  await until(() => chat.sent.length === 2, 'the second try')
  expect(chat.sent[1]).toMatchObject({
    parts: ['Use the blue palette'],
    requestId: chat.sent[0]!.requestId,
  })
})

test('a host without voice mode still has the microphone, which writes into the draft', async () => {
  workspaceStore.getState().setDraft('roam:s1:1', 'Please')
  const chat = open({ mode: false })
  await until(() => usable('Dictate'), 'the microphone')
  expect(usable('Voice mode')).toBe(false)
  button('Dictate')!.click()
  await until(chat.dictating, 'an open microphone')
  chat.hear('book a room')
  await until(() => field().value === 'Please book a room', 'the dictated words')
  expect(chat.sent).toEqual([])
})
