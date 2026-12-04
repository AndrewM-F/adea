// A voice client's dictation as the shared dictation button's source, and the Agent composer
// drawing that button. The DOM is registered before the components load.
import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { VoiceCapabilitiesView, VoiceClient } from '@adea-ai/app-framework/voice'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createRoot, flush } = await import('solid-js')
const { createVoiceDictation, dictationUnavailableReason, DICTATION_DESKTOP_ONLY } =
  await import('../../src/voice-dictation')
const { MessageComposer } = await import('../../src/message-composer')

afterAll(() => GlobalRegistrator.unregister())
const disposers: Array<() => void> = []
afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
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

const settle = async () => {
  for (let i = 0; i < 4; i += 1) {
    await Promise.resolve()
    flush()
  }
}

describe('dictationUnavailableReason', () => {
  test('says nothing when speech to text can run', () => {
    expect(dictationUnavailableReason(view('desktop', available))).toBeUndefined()
  })

  test('sends a web platform gap to ADEA Desktop and keeps the engine’s own words otherwise', () => {
    expect(
      dictationUnavailableReason(view('web', unavailable('unsupportedPlatform', 'No engine')))
    ).toBe(DICTATION_DESKTOP_ONLY)
    expect(
      dictationUnavailableReason(view('desktop', unavailable('denied', 'Microphone is off')))
    ).toBe('Microphone is off')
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

describe('the Agent composer', () => {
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
