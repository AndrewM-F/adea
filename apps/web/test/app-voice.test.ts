import { describe, expect, test } from 'bun:test'
import type { VoiceClient } from '@adea-ai/app-framework/voice'

import { migrateLegacyDictationPreferences } from '../src/lib/app-voice'

type Settings = ReturnType<VoiceClient['settings']['read']>['settings']

function memoryStorage(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial))
  return {
    values,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    removeItem: (key: string) => void values.delete(key),
  }
}

function client(initial: { locale?: string; autoSend?: boolean } = {}) {
  let settings = {
    schemaVersion: 2,
    stt: { networkConsent: false, ...(initial.locale ? { locale: initial.locale } : {}) },
    tts: { networkConsent: false },
    models: { allowDownload: false, cache: true, folders: [] },
    privacy: { offlineOnly: false },
    dictation: { autoSend: initial.autoSend ?? false },
  } as Settings
  let writes = 0
  return {
    get settings() {
      return settings
    },
    get writes() {
      return writes
    },
    voice: {
      settings: {
        read: () => ({ settings, issues: [] }),
        write: (next: Settings) => {
          writes += 1
          settings = next
          return next
        },
      },
    } as unknown as VoiceClient,
  }
}

const preferences = (dictationLocale: string) => ({
  load: async () => ({ dictationLocale }) as never,
})

describe('the legacy dictation preferences', () => {
  test('fold into the voice settings once, then are not read again', async () => {
    const storage = memoryStorage({ 'adea:dictation-auto-send:v1': 'on' })
    const device = client()
    await migrateLegacyDictationPreferences(device.voice, preferences(' es-PR '), storage)
    expect(device.settings.stt.locale).toBe('es-PR')
    expect(device.settings.dictation.autoSend).toBe(true)
    expect(storage.values.has('adea:dictation-auto-send:v1')).toBe(false)
    let loads = 0
    await migrateLegacyDictationPreferences(
      device.voice,
      {
        load: async () => {
          loads += 1
          return { dictationLocale: 'fr-FR' } as never
        },
      },
      storage
    )
    expect(loads).toBe(0)
    expect(device.settings.stt.locale).toBe('es-PR')
  })

  test('a choice already made in Voice settings wins', async () => {
    const device = client({ locale: 'en-GB' })
    await migrateLegacyDictationPreferences(device.voice, preferences('es-PR'), memoryStorage())
    expect(device.settings.stt.locale).toBe('en-GB')
  })

  test('nothing to fold writes nothing', async () => {
    const device = client()
    await migrateLegacyDictationPreferences(device.voice, preferences(''), memoryStorage())
    expect(device.writes).toBe(0)
  })

  test('unreadable preferences leave the fold for the next start', async () => {
    const storage = memoryStorage({ 'adea:dictation-auto-send:v1': 'on' })
    const device = client()
    await migrateLegacyDictationPreferences(
      device.voice,
      {
        load: async () => {
          throw new Error('shell unavailable')
        },
      },
      storage
    )
    expect(device.writes).toBe(0)
    expect(storage.values.get('adea:dictation-auto-send:v1')).toBe('on')
  })
})
