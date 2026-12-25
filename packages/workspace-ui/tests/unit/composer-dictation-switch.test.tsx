// One composer serves every conversation of the Agent view. Words dictated in one conversation must
// not land in, or be sent to, the one opened while the microphone was still listening.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { VoiceClient } from '@adea-ai/app-framework/voice'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal, flush } = await import('solid-js')
const { MessageComposer } = await import('../../src/message-composer')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
})
afterAll(() => GlobalRegistrator.unregister())

const settle = async () => {
  for (let index = 0; index < 12; index += 1) {
    await Promise.resolve()
    flush()
  }
}

/** A microphone the test speaks into; "Send after dictating" is on. */
function microphone() {
  let partial!: (text: string) => void
  let finish!: (text: string) => void
  let cancelled = 0
  const voice = {
    platform: 'desktop',
    capabilities: async () => ({
      platform: 'desktop',
      speechToText: { route: { provider: 'apple' }, availability: { status: 'available' } },
    }),
    permission: async () => ({ state: 'granted' }),
    dictate: async (options: { onPartial: (text: string) => void }) => {
      partial = options.onPartial
      return {
        result: new Promise<string>((resolve) => {
          finish = resolve
        }),
        end: async () => undefined,
        cancel: async () => {
          cancelled += 1
        },
      }
    },
    settings: {
      read: () => ({ settings: { dictation: { autoSend: true } } }),
      subscribe: () => () => undefined,
    },
  } as unknown as VoiceClient
  return {
    voice,
    hear: (text: string) => partial(text),
    end: (text: string) => finish(text),
    cancelled: () => cancelled,
  }
}

function mount(voice: VoiceClient) {
  const [channelId, setChannelId] = createSignal('c-one')
  const [drafts, setDrafts] = createSignal<Readonly<Record<string, string>>>({})
  const sent: { channelId: string; bodyText: string }[] = []
  dispose = render(
    () => (
      <MessageComposer
        agents={[]}
        artifacts={[]}
        channelId={channelId()}
        draft={drafts()[channelId()] ?? ''}
        onDraftChange={(value) => setDrafts((current) => ({ ...current, [channelId()]: value }))}
        onSubmit={async ({ bodyText }) => {
          sent.push({ channelId: channelId(), bodyText })
        }}
        voice={voice}
      />
    ),
    document.body
  )
  return { drafts, sent, setChannelId }
}

const dictate = async () => {
  await settle()
  document.querySelector<HTMLButtonElement>('[data-slot="dictation"] button')!.click()
  await settle()
}

test('dictated words go to the conversation they were spoken in, and are sent there', async () => {
  const mic = microphone()
  const host = mount(mic.voice)
  await dictate()
  mic.hear('Ship')
  await settle()
  expect(host.drafts()).toEqual({ 'c-one': 'Ship' })
  mic.end('Ship it')
  await settle()
  expect(host.sent).toEqual([{ channelId: 'c-one', bodyText: 'Ship it' }])
})

test('opening another conversation ends the dictation; nothing it heard lands or is sent there', async () => {
  const mic = microphone()
  const host = mount(mic.voice)
  await dictate()
  host.setChannelId('c-two')
  await settle()
  // The button also lets go of it as it leaves.
  expect(mic.cancelled()).toBeGreaterThan(0)
  // An engine that still delivers what it heard before the cancel.
  mic.end('Ship it')
  await settle()
  expect(host.drafts()['c-two'] ?? '').toBe('')
  expect(host.sent).toEqual([])
})
