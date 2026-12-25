import { describe, expect, test } from 'bun:test'
import type { VoiceClient, VoicePermission } from '@adea-ai/app-framework/voice'

import {
  microphoneNote,
  microphoneSettingsOpener,
  observePermission,
} from '../../src/voice-microphone-note'

const permission = (patch: Partial<VoicePermission> & { reason?: string }): VoicePermission =>
  ({ state: 'denied', microphone: 'denied', speech: 'unknown', ...patch }) as VoicePermission

describe('the microphone note under Settings › Voice', () => {
  test('explains each reason in one line and offers Settings only where it can be fixed', () => {
    expect(microphoneNote(permission({ reason: 'denied' }))).toEqual({
      text: 'ADEA is off under Privacy & Security › Microphone.',
      openSettings: true,
    })
    expect(microphoneNote(permission({ reason: 'restricted' }))?.openSettings).toBe(false)
    expect(microphoneNote(permission({ reason: 'no_input_device' }))?.text).toBe(
      'No microphone is connected.'
    )
    expect(microphoneNote(permission({ reason: 'voice_unavailable' }))?.text).toContain(
      'voice helper'
    )
    // A plain report (the web lane, an older shell) has nothing to explain.
    expect(microphoneNote(permission({}))).toBeUndefined()
    expect(microphoneNote(undefined)).toBeUndefined()
    expect(microphoneNote(permission({ reason: 'surprise' }))).toBeUndefined()
  })

  test('observes permission answers from Check microphone and from capabilities', async () => {
    const seen: VoicePermission[] = []
    const denied = permission({ reason: 'denied' })
    const client = {
      platform: 'desktop',
      permission: async () => denied,
      capabilities: async () => ({ permission: permission({ state: 'granted' }) }),
      voices: async () => [],
      settings: { subscribe: () => () => {} },
    } as unknown as VoiceClient
    const observed = observePermission(client, (next) => seen.push(next))
    expect(await observed.permission(true)).toBe(denied)
    await observed.capabilities('en-US')
    expect(seen.map((next) => next.state)).toEqual(['denied', 'granted'])
    // Everything else is the client's own.
    expect(observed.platform).toBe('desktop')
    expect(await observed.voices()).toEqual([])
  })

  test('finds the desktop client’s Open System Settings, and nothing on the web client', async () => {
    let opened = 0
    const desktop = {
      openMicrophoneSettings: async () => {
        opened += 1
      },
    } as unknown as VoiceClient
    await microphoneSettingsOpener(desktop)?.()
    expect(opened).toBe(1)
    expect(microphoneSettingsOpener({} as VoiceClient)).toBeUndefined()
  })
})
