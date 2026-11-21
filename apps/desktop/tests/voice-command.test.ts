import { describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import type { VoiceHost } from '@adea-ai/app-framework/voice-host'

import { runVoiceCommand, voiceHelpersDir } from '../shell/src/voice'

function fakeHost(handle: VoiceHost['handle']): VoiceHost & { calls: [string, unknown][] } {
  const calls: [string, unknown][] = []
  return {
    calls,
    handles: (name: string): name is Parameters<VoiceHost['handle']>[0] =>
      name.startsWith('voice.'),
    handle: async (name, input) => {
      calls.push([name, input])
      return handle(name, input)
    },
    bundled: () => ({}) as ReturnType<VoiceHost['bundled']>,
    dispose: async () => undefined,
  }
}

describe('the voice command', () => {
  test('answers a service value as ok', async () => {
    const host = fakeHost(async () => ({ state: 'granted' }))
    expect(
      await runVoiceCommand(host, { service: 'voice.permission', input: { request: true } })
    ).toEqual({ ok: true, value: { state: 'granted' } })
    expect(host.calls).toEqual([['voice.permission', { request: true }]])
  })

  test('passes a missing input as null', async () => {
    const host = fakeHost(async () => null)
    await runVoiceCommand(host, { service: 'voice.speak-stop' })
    expect(host.calls).toEqual([['voice.speak-stop', null]])
  })

  test('keeps a typed failure code and message instead of throwing', async () => {
    const host = fakeHost(async () => {
      throw Object.assign(new Error('Someone else is dictating.'), { code: 'busy' })
    })
    expect(await runVoiceCommand(host, { service: 'voice.dictate-start', input: {} })).toEqual({
      ok: false,
      code: 'busy',
      message: 'Someone else is dictating.',
    })
  })

  test('an untyped failure reads as failed', async () => {
    const host = fakeHost(async () => {
      throw 'boom'
    })
    expect(await runVoiceCommand(host, { service: 'voice.voices', input: {} })).toEqual({
      ok: false,
      code: 'failed',
      message: 'Voice failed.',
    })
  })

  test('refuses an unknown or missing service without calling the host', async () => {
    const host = fakeHost(async () => 'never')
    for (const args of [{ service: 'dictation_start' }, { service: 7 }, {}, null, undefined])
      expect(await runVoiceCommand(host, args)).toEqual({
        ok: false,
        code: 'bad_request',
        message: 'Unknown voice service.',
      })
    expect(host.calls).toEqual([])
  })

  test('says voice is unavailable when the shell has no host', async () => {
    expect(await runVoiceCommand(undefined, { service: 'voice.capabilities' })).toEqual({
      ok: false,
      code: 'unavailable',
      message: 'Voice is not available here.',
    })
  })
})

describe('the helpers folder', () => {
  test('without a packaged folder beside the bundle, a source run uses the stage directory', () => {
    const bundleDir = join('/', 'nonexistent-adea-shell', 'shell', 'out', 'bun')
    expect(voiceHelpersDir(bundleDir)).toBe(
      join('/', 'nonexistent-adea-shell', 'shell', 'build', 'voice-helpers')
    )
  })
})
