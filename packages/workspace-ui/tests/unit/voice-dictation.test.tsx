// A voice client's dictation as the shared dictation button's source, and the Agent composer
// drawing that button. The DOM is registered before the components load.
import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { VoiceCapabilitiesView, VoiceClient } from '@adea-ai/app-framework/voice'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createRoot, createSignal, flush } = await import('solid-js')
const { ViewActiveProvider } = await import('../../src/view-active')
const { recordedToasts, clearRecordedToasts } = await import('./toast-recorder')
const { createVoiceDictation, dictationUnavailableReason, DICTATION_DESKTOP_ONLY } =
  await import('../../src/voice-dictation')
const { MessageComposer } = await import('../../src/message-composer')
const { TaskDictationButton } = await import('../../src/task-dictation')
const { observePermission } = await import('../../src/voice-microphone-note')

afterAll(() => GlobalRegistrator.unregister())
const disposers: Array<() => void> = []
afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
  clearRecordedToasts()
})

const available = {
  route: { provider: 'apple' },
  availability: { status: 'available' },
}
const unavailable = (reason: string, message: string) => ({
  route: undefined,
  availability: { status: 'unavailable', unavailable: { reason, message } },
})
const view = (platform: 'desktop' | 'web', speechToText: unknown) =>
  ({ platform, speechToText }) as unknown as VoiceCapabilitiesView

function fakeClient(speechToText: unknown): VoiceClient {
  return {
    platform: 'desktop',
    capabilities: async () => view('desktop', speechToText),
    settings: {
      read: () => ({ settings: { dictation: { autoSend: false } } }),
      subscribe: () => () => {},
    },
  } as unknown as VoiceClient
}

/** A client whose microphone the test speaks into. */
function speakingClient(autoSend = false) {
  let onPartial: ((text: string) => void) | undefined
  let finish!: { resolve(text: string): void; reject(error: unknown): void }
  const calls = { cancel: 0 }
  const client = {
    ...fakeClient(available),
    settings: {
      read: () => ({ settings: { dictation: { autoSend }, stt: {} } }),
      subscribe: () => () => {},
    },
    permission: async () => ({ state: 'granted' }),
    dictate: async (options: { onPartial?: (text: string) => void }) => {
      onPartial = options.onPartial
      const result = new Promise<string>((resolve, reject) => {
        finish = { resolve, reject }
      })
      return {
        result,
        end: async () => {},
        cancel: async () => {
          calls.cancel += 1
          finish.reject(Object.assign(new Error('cancelled'), { code: 'cancelled' }))
        },
      }
    },
  } as unknown as VoiceClient
  return {
    client,
    calls,
    hear: (text: string) => onPartial?.(text),
    finish: (text: string) => finish.resolve(text),
  }
}

const settle = async () => {
  for (let i = 0; i < 12; i += 1) {
    await Promise.resolve()
    flush()
  }
}

/** A client whose engines the test changes under it. */
function changing(first: unknown) {
  let answer = first
  let asked = 0
  const client = {
    ...fakeClient(available),
    settings: {
      read: () => ({ settings: { dictation: { autoSend: false }, stt: {} } }),
      subscribe: () => () => {},
    },
    capabilities: async () => {
      asked += 1
      return view('desktop', answer)
    },
  } as unknown as VoiceClient
  return { client, set: (next: unknown) => (answer = next), asked: () => asked }
}

const dictationOf = (client: VoiceClient) => {
  let dictation!: ReturnType<typeof createVoiceDictation>
  disposers.push(
    createRoot((dispose) => {
      dictation = createVoiceDictation(client)
      return dispose
    })
  )
  return dictation
}

function mountComposer(voice: VoiceClient) {
  const [channel, setChannel] = createSignal('channel-a')
  const [drafts, setDrafts] = createSignal<Record<string, string>>({})
  const sent: string[] = []
  const host = document.createElement('div')
  document.body.append(host)
  disposers.push(
    render(
      () => (
        <MessageComposer
          agents={[]}
          artifacts={[]}
          channelId={channel()}
          draft={drafts()[channel()] ?? ''}
          onDraftChange={(text) => {
            const id = channel()
            setDrafts((all) => ({ ...all, [id]: text }))
          }}
          onSubmit={async ({ bodyText }) => {
            sent.push(`${channel()}: ${bodyText}`)
          }}
          voice={voice}
        />
      ),
      host
    )
  )
  return { host, drafts, setChannel, sent }
}

const micOf = (host: HTMLElement) =>
  host.querySelector<HTMLButtonElement>('[data-slot="dictation"] button')!

describe('dictationUnavailableReason', () => {
  test('says nothing when speech to text can run', () => {
    expect(dictationUnavailableReason(view('desktop', available))).toBeUndefined()
  })

  test('sends a web platform gap to Adea Desktop and keeps the engine’s own words otherwise', () => {
    expect(
      dictationUnavailableReason(view('web', unavailable('unsupportedPlatform', 'No engine')))
    ).toBe(DICTATION_DESKTOP_ONLY)
    expect(
      dictationUnavailableReason(view('desktop', unavailable('denied', 'Microphone is off')))
    ).toBe('Microphone is off')
  })

  test('a desktop build without the speech engine says so in plain words', () => {
    // What the voice host answers on Linux and Windows, where the app ships no voice helper yet.
    const missing = unavailable(
      'providerNotRegistered',
      'this build registers no speechToText provider from its routing chain (transcribe.cpp)'
    )
    expect(dictationUnavailableReason(view('desktop', missing))).toBe(
      'Dictation is not included in this build'
    )
  })
})

describe('createVoiceDictation', () => {
  test('without a client it cannot run, and says where it can', () => {
    createRoot((dispose) => {
      expect(createVoiceDictation(undefined).unavailable?.()).toBe(DICTATION_DESKTOP_ONLY)
      dispose()
    })
  })

  test('follows the client’s capabilities', async () => {
    let dictation!: ReturnType<typeof createVoiceDictation>
    disposers.push(
      createRoot((dispose) => {
        dictation = createVoiceDictation(fakeClient(unavailable('denied', 'Microphone is off')))
        return dispose
      })
    )
    await settle()
    expect(dictation.unavailable?.()).toBe('Microphone is off')
    expect(dictation.state()).toBe('idle')
  })
})

describe('a microphone that could not run', () => {
  const missing = unavailable('modelNotInstalled', 'The speech model is not on this Mac yet.')

  test('follows the languages Settings installs and removes', async () => {
    const engine = changing(missing)
    const dictation = dictationOf(engine.client)
    await settle()
    expect(dictation.unavailable?.()).toBe('The speech model is not on this Mac yet.')
    const panel = observePermission(engine.client, () => {})
    let installed!: () => void
    engine.client.installAssets = async () => ({
      done: new Promise<void>((resolve) => (installed = resolve)),
      cancel: async () => {},
    })
    engine.client.releaseAssets = async () => ({}) as never
    await panel.installAssets('es-ES')
    engine.set(available)
    installed()
    await settle()
    expect(dictation.unavailable?.()).toBeUndefined()
    // And the next composer to open agrees.
    const later = dictationOf(engine.client)
    await settle()
    expect(later.unavailable?.()).toBeUndefined()

    engine.set(missing)
    await panel.releaseAssets('es-ES')
    await settle()
    expect(dictation.unavailable?.()).toBe('The speech model is not on this Mac yet.')
  })

  test('works once Check microphone in Settings is allowed', async () => {
    const engine = changing(unavailable('permissionDenied', 'Microphone access is off.'))
    engine.client.permission = async () => ({ state: 'granted' }) as never
    const dictation = dictationOf(engine.client)
    await settle()
    expect(dictation.unavailable?.()).toBe('Microphone access is off.')
    engine.set(available)
    await observePermission(engine.client, () => {}).permission(true)
    await settle()
    expect(dictation.unavailable?.()).toBeUndefined()
  })

  test('works once the person allows it in System Settings and comes back', async () => {
    const engine = changing(unavailable('permissionDenied', 'Microphone access is off.'))
    const first = dictationOf(engine.client)
    const second = dictationOf(engine.client)
    await settle()
    expect(first.unavailable?.()).toBe('Microphone access is off.')
    engine.set(available)
    window.dispatchEvent(new Event('focus'))
    await settle()
    expect(first.unavailable?.()).toBeUndefined()
    expect(second.unavailable?.()).toBeUndefined()
    // One question for every microphone on screen, and none once it works.
    expect(engine.asked()).toBe(2)
    window.dispatchEvent(new Event('focus'))
    await settle()
    expect(engine.asked()).toBe(2)
  })
})

describe('the task composers', () => {
  test('words heard while a reply is sending join the next draft', async () => {
    const voice = speakingClient()
    const [draft, setDraft] = createSignal('first')
    const [sending, setSending] = createSignal(false)
    const host = document.createElement('div')
    document.body.append(host)
    disposers.push(
      render(
        () => (
          <TaskDictationButton
            voice={voice.client}
            draft={draft()}
            onDraft={setDraft}
            disabled={sending()}
          />
        ),
        host
      )
    )
    await settle()
    host.querySelector('button')!.click()
    await settle()
    setSending(true)
    await settle()
    voice.finish('second')
    await settle()
    // The send lands: the composer empties and opens again.
    setDraft('')
    setSending(false)
    await settle()
    expect(draft()).toBe('second')
  })
})

describe('the Agent composer', () => {
  test('switching conversations ends the dictation; its words never reach the next one', async () => {
    const voice = speakingClient(true)
    const composer = mountComposer(voice.client)
    await settle()
    micOf(composer.host).click()
    await settle()
    composer.setChannel('channel-b')
    await settle()
    voice.hear('a private thought')
    voice.finish('a private thought')
    await settle()
    expect(composer.drafts()['channel-b'] ?? '').toBe('')
    expect(composer.sent).toEqual([])
    expect(voice.calls.cancel).toBe(1)
  })

  test('sending while it listens sends what is shown and closes the microphone', async () => {
    const voice = speakingClient()
    const composer = mountComposer(voice.client)
    await settle()
    micOf(composer.host).click()
    await settle()
    voice.hear('ship it')
    await settle()
    expect(composer.drafts()['channel-a']).toBe('ship it')
    composer.host
      .querySelector('textarea')!
      .dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
      )
    await settle()
    expect(composer.sent).toEqual(['channel-a: ship it'])
    expect(voice.calls.cancel).toBe(1)
    expect(composer.host.querySelector<HTMLElement>('[data-slot="dictation"]')!.dataset.state).toBe(
      'idle'
    )
    expect(composer.drafts()['channel-a']).toBe('')
  })

  test('draws the shared dictation button in its bar', async () => {
    const host = document.createElement('div')
    document.body.append(host)
    disposers.push(
      render(
        () => (
          <MessageComposer
            agents={[]}
            artifacts={[]}
            channelId="channel-a"
            draft=""
            onDraftChange={() => {}}
            onSubmit={async () => {}}
            voice={fakeClient(available)}
          />
        ),
        host
      )
    )
    await settle()
    const pill = host.querySelector<HTMLElement>('[data-slot="dictation"]')!
    expect(pill.dataset.state).toBe('idle')
    const mic = pill.querySelector('button')!
    expect(mic.getAttribute('aria-label')).toBe('Dictate')
    expect(mic.className).toContain('size-control-sm')
    expect(mic.getAttribute('aria-disabled')).not.toBe('true')
    expect(host.querySelector('[data-slot="dictation-meter-track"]')!.className).toContain('w-0')
  })
})

/** A voice client whose engine the test speaks through, and which records what was let go. */
function twoWayClient() {
  const cancelled: string[] = []
  let partial: ((text: string) => void) | undefined
  let finish: ((text: string) => void) | undefined
  let onEvent: ((event: unknown) => void) | undefined
  const answers: string[] = []
  const client = {
    platform: 'desktop',
    capabilities: async () => ({
      ...view('desktop', available),
      textToSpeech: available,
    }),
    permission: async () => ({ state: 'granted' }),
    settings: {
      read: () => ({ settings: { dictation: { autoSend: false } } }),
      subscribe: () => () => {},
    },
    dictate: async (options: { onPartial?: (text: string) => void }) => {
      partial = options.onPartial
      const result = Promise.withResolvers<string>()
      finish = result.resolve
      return {
        result: result.promise,
        end: async () => {},
        cancel: async () => {
          cancelled.push('dictation')
          result.reject(Object.assign(new Error('cancelled'), { name: 'AbortError' }))
        },
      }
    },
    converse: async (options: { onEvent: (event: unknown) => void }) => {
      onEvent = options.onEvent
      return {
        respond: async (text: string) => void answers.push(text),
        listen: async () => {},
        stopListening: async () => {},
        end: async () => {},
        cancel: async () => void cancelled.push('conversation'),
        done: new Promise<void>(() => {}),
      }
    },
  } as unknown as VoiceClient
  return {
    client,
    cancelled,
    answers,
    hear: (text: string) => partial?.(text),
    finish: (text: string) => finish?.(text),
    event: (event: unknown) => onEvent?.(event),
  }
}

type Submission = { bodyText: string; idempotencyKey: string }

const reply = async () => 'Done.'

/** The composer over two conversations' drafts, as the workspace keeps them. */
async function mountDictating(options: {
  voice: VoiceClient
  onSubmit?: (submission: Submission) => Promise<void>
}) {
  const [channelId, setChannelId] = createSignal('channel-a')
  const [drafts, setDrafts] = createSignal<Record<string, string>>({})
  const [shown, setShown] = createSignal(true)
  const sent: (Submission & { channelId: string })[] = []
  const host = document.createElement('div')
  document.body.append(host)
  disposers.push(
    render(
      () => (
        <ViewActiveProvider value={shown}>
          <MessageComposer
            agents={[]}
            artifacts={[]}
            channelId={channelId()}
            draft={drafts()[channelId()] ?? ''}
            onDraftChange={(value) => {
              const id = channelId()
              setDrafts((current) => ({ ...current, [id]: value }))
            }}
            onSubmit={async (submission) => {
              sent.push({ ...submission, channelId: channelId() })
              await options.onSubmit?.(submission)
            }}
            voice={options.voice}
            voiceReply={reply}
            desktopVoiceMode
          />
        </ViewActiveProvider>
      ),
      host
    )
  )
  await settle()
  const dictation = () => host.querySelector<HTMLElement>('[data-slot="dictation"]')!
  const voiceMode = () => host.querySelector<HTMLButtonElement>('button[data-mode="toggle"]')!
  return {
    host,
    sent,
    drafts,
    setDrafts,
    setChannelId,
    setShown,
    dictation,
    voiceMode,
    dictate: async () => {
      dictation().querySelector('button')!.click()
      await settle()
      await settle()
      expect(dictation().dataset.state).toBe('listening')
    },
    converse: async () => {
      voiceMode().click()
      await settle()
      await settle()
    },
    send: async () => {
      host
        .querySelector('form')!
        .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
      await settle()
    },
  }
}

describe('dictation follows its own conversation', () => {
  test('words spoken in one conversation never land in the next one opened', async () => {
    const voice = twoWayClient()
    const composer = await mountDictating({ voice: voice.client })
    await composer.dictate()
    composer.setChannelId('channel-b')
    await settle()
    voice.hear('tell Ana the budget')
    voice.finish('tell Ana the budget')
    await settle()
    expect(composer.drafts()['channel-b'] ?? '').toBe('')
    expect(voice.cancelled).toEqual(['dictation'])
    expect(composer.dictation().dataset.state).toBe('idle')
  })

  test('what was heard before leaving stays in the draft it was dictated into', async () => {
    const voice = twoWayClient()
    const composer = await mountDictating({ voice: voice.client })
    await composer.dictate()
    voice.hear('tell Ana')
    await settle()
    composer.setChannelId('channel-b')
    await settle()
    expect(composer.drafts()).toEqual({ 'channel-a': 'tell Ana' })
  })

  test('sending the dictated text lets go of the microphone', async () => {
    const voice = twoWayClient()
    const composer = await mountDictating({ voice: voice.client })
    await composer.dictate()
    voice.hear('tell Ana')
    await settle()
    await composer.send()
    expect(composer.sent.map(({ bodyText }) => bodyText)).toEqual(['tell Ana'])
    expect(composer.drafts()['channel-a']).toBe('')
    expect(voice.cancelled).toEqual(['dictation'])
    expect(composer.dictation().dataset.state).toBe('idle')
  })

  test('another view on screen lets go of the microphone and keeps the words', async () => {
    const voice = twoWayClient()
    const composer = await mountDictating({ voice: voice.client })
    await composer.dictate()
    voice.hear('tell Ana')
    await settle()
    composer.setShown(false)
    await settle()
    expect(voice.cancelled).toEqual(['dictation'])
    expect(composer.drafts()).toEqual({ 'channel-a': 'tell Ana' })
  })
})

describe('voice mode', () => {
  test('ends when another view is on screen, so nothing is heard or sent from there', async () => {
    const voice = twoWayClient()
    const composer = await mountDictating({ voice: voice.client })
    await composer.converse()
    voice.event({ type: 'listening' })
    await settle()
    expect(composer.voiceMode().dataset.state).toBe('listening')
    composer.setShown(false)
    await settle()
    voice.event({ type: 'transcript', text: 'something said in another view' })
    await settle()
    expect(voice.cancelled).toEqual(['conversation'])
    expect(composer.sent).toEqual([])
    expect(composer.voiceMode().dataset.state).toBe('off')
  })

  test('a spoken message that could not be sent is kept as the draft, and sent again once', async () => {
    const voice = twoWayClient()
    let refuse = true
    const composer = await mountDictating({
      voice: voice.client,
      onSubmit: async () => {
        if (refuse) throw new Error('offline')
      },
    })
    await composer.converse()
    voice.event({ type: 'listening' })
    voice.event({ type: 'transcript', text: 'Plan the launch' })
    await settle()
    await settle()
    expect(recordedToasts.at(-1)?.title).toBe('Not sent. Your draft is kept.')
    expect(composer.drafts()['channel-a']).toBe('Plan the launch')
    refuse = false
    await composer.send()
    expect(composer.sent).toHaveLength(2)
    // The first may have arrived: the same key never makes it a second message.
    expect(composer.sent[1]!.idempotencyKey).toBe(composer.sent[0]!.idempotencyKey)
  })

  test('words spoken while a typed message is on its way are sent after it', async () => {
    const voice = twoWayClient()
    const answered = Promise.withResolvers<void>()
    const composer = await mountDictating({
      voice: voice.client,
      onSubmit: async ({ bodyText }) => {
        if (bodyText === 'Typed') await answered.promise
      },
    })
    await composer.converse()
    voice.event({ type: 'listening' })
    composer.setDrafts({ 'channel-a': 'Typed' })
    await settle()
    await composer.send()
    voice.event({ type: 'transcript', text: 'And spoken' })
    await settle()
    answered.resolve()
    await settle()
    await settle()
    expect(composer.sent.map(({ bodyText }) => bodyText)).toEqual(['Typed', 'And spoken'])
    expect(voice.answers).toEqual(['Done.'])
  })
})
