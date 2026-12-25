// Settings › Voice over a desktop voice client: the microphone row follows what the person changed
// outside ADEA. The DOM is registered before the components load.
import { afterAll, afterEach, beforeEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { VoiceClient } from '@adea-ai/app-framework/voice'

GlobalRegistrator.register()

const { clearRecordedToasts, recordedTitles } = await import('./toast-recorder')
const { render } = await import('@solidjs/web')
const { default: VoiceSettings } = await import('../../src/workspace-voice-settings')
const { promisesSettled, until } = await import('./until')

const settings = {
  schemaVersion: 2,
  stt: { networkConsent: false },
  tts: { networkConsent: false },
  models: { allowDownload: false, cache: true, folders: [] },
  privacy: { offlineOnly: false },
  dictation: { autoSend: false },
}
const disposers: Array<() => void> = []
beforeEach(() => clearRecordedToasts())
afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
  clearRecordedToasts()
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const available = {
  availability: { status: 'available' },
  route: { descriptor: { id: 'apple.analyzer', displayName: 'Apple', execution: 'on-device' } },
}

function desktopClient(open: () => Promise<void> = async () => undefined) {
  let permission: Record<string, string> = {
    state: 'denied',
    microphone: 'denied',
    speech: 'granted',
    reason: 'denied',
  }
  const calls = { capabilities: 0 }
  const client = {
    platform: 'desktop',
    settings: {
      read: () => ({ settings, issues: [] }),
      update: () => settings,
      subscribe: () => () => {},
    },
    capabilities: async () => {
      calls.capabilities += 1
      return {
        platform: 'desktop',
        speechToText: available,
        textToSpeech: available,
        providers: [],
        permission,
        localModels: [],
      }
    },
    permission: async () => permission,
    voices: async () => [],
    locales: async () => [],
    openMicrophoneSettings: open,
  } as unknown as VoiceClient
  return {
    client,
    calls,
    allow: () => {
      permission = { state: 'granted', microphone: 'granted', speech: 'granted' }
    },
  }
}

function mount(client: VoiceClient) {
  const host = document.createElement('div')
  document.body.append(host)
  disposers.push(render(() => <VoiceSettings client={client} />, host))
  const access = () =>
    host.querySelector('[data-voice-permission]')?.getAttribute('data-voice-permission')
  return { host, access }
}

test('microphone access allowed in System Settings shows on return', async () => {
  const { client, calls, allow } = desktopClient()
  const { host, access } = mount(client)
  await until(() => access() === 'denied', 'the denied microphone')
  await until(() => host.querySelector('[data-voice-microphone-note]') !== null, 'its note')
  allow()
  window.dispatchEvent(new Event('focus'))
  await until(() => access() === 'granted', 'the allowed microphone')
  expect(host.querySelector('[data-voice-microphone-note]')).toBeNull()
  // Allowed: coming back again asks nothing.
  const asked = calls.capabilities
  window.dispatchEvent(new Event('focus'))
  await new Promise((resolve) => setTimeout(resolve, 200))
  expect(calls.capabilities).toBe(asked)
})

test('System Settings that will not open says so', async () => {
  const { client } = desktopClient(async () => {
    throw new Error('no opener')
  })
  const { host } = mount(client)
  const button = () =>
    [...host.querySelectorAll('button')].find((item) =>
      item.textContent?.includes('Open System Settings')
    )
  await until(() => button() !== undefined, 'the button')
  button()!.click()
  await until(() => recordedTitles().length > 0, 'the toast')
  expect(recordedTitles()).toEqual(['Could not open System Settings.'])
})

test('closing Settings while the voice sample starts keeps it from playing', async () => {
  let started!: (handle: unknown) => void
  let cancelled = 0
  const { client } = desktopClient()
  Object.assign(client, {
    speak: () => new Promise((resolve) => (started = resolve)),
  })
  const { host } = mount(client)
  const sample = () =>
    host.querySelector<HTMLButtonElement>(
      '[data-voice-action="test-voice"]:not([aria-disabled="true"])'
    )
  await until(() => sample() !== null, 'Test voice')
  sample()!.click()
  await until(() => started !== undefined, 'the sample')
  for (const dispose of disposers.splice(0)) dispose()
  started({
    id: 'speech-1',
    done: new Promise(() => {}),
    cancel: async () => {
      cancelled += 1
    },
  })
  await promisesSettled()
  expect(cancelled).toBe(1)
})
