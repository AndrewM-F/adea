import { describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import type { VoiceHost } from '@adea-ai/app-framework/voice-host'

import type { MacPermissionReport } from '../../../packages/types/src/desktop-permissions'
import {
  combineMicrophonePermission,
  runVoiceCommand,
  voiceHelpersDir,
  type MicrophoneAuthority,
} from '../shell/src/voice'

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

/** The shell's own microphone authority (desktop-permissions.ts), scripted. */
function fakeMicrophone(
  measured: Omit<MacPermissionReport, 'id' | 'probedAt'>,
  afterRequest = measured
): MicrophoneAuthority & { requests: number } {
  const authority = {
    requests: 0,
    probe: async () => ({ id: 'microphone' as const, probedAt: 'now', ...measured }),
    request: async () => {
      authority.requests += 1
      return {
        permissionId: 'microphone' as const,
        report: { id: 'microphone' as const, probedAt: 'now', ...afterRequest },
      }
    },
  }
  return authority
}

const report = (patch: Omit<MacPermissionReport, 'id' | 'probedAt'>): MacPermissionReport => ({
  id: 'microphone',
  probedAt: 'now',
  ...patch,
})

describe('microphone access, asked by the Adea process', () => {
  test('Check microphone asks from the shell first, then lets the helper add speech', async () => {
    const microphone = fakeMicrophone({ state: 'not_determined' }, { state: 'granted' })
    const host = fakeHost(async () => ({
      state: 'granted',
      microphone: 'granted',
      speech: 'granted',
    }))
    expect(
      await runVoiceCommand(
        host,
        { service: 'voice.permission', input: { request: true } },
        { microphone }
      )
    ).toEqual({ ok: true, value: { state: 'granted', microphone: 'granted', speech: 'granted' } })
    expect(microphone.requests).toBe(1)
    expect(host.calls).toEqual([['voice.permission', { request: true }]])
  })

  test('a denial says why, even when the helper is missing', async () => {
    const microphone = fakeMicrophone({ state: 'denied' })
    expect(
      await runVoiceCommand(
        undefined,
        { service: 'voice.permission', input: { request: true } },
        { microphone }
      )
    ).toEqual({
      ok: true,
      value: { state: 'denied', microphone: 'denied', speech: 'unknown', reason: 'denied' },
    })
  })

  test('a helper that fails no longer turns a known microphone into "Unavailable"', async () => {
    const host = fakeHost(async () => {
      throw Object.assign(new Error('not registered'), { code: 'providerNotRegistered' })
    })
    const reply = await runVoiceCommand(
      host,
      { service: 'voice.permission', input: { request: false } },
      { microphone: fakeMicrophone({ state: 'granted' }) }
    )
    expect(reply).toEqual({
      ok: true,
      value: {
        state: 'granted',
        microphone: 'granted',
        speech: 'unknown',
        reason: 'voice_unavailable',
      },
    })
  })

  test('capabilities carry the shell-measured microphone state', async () => {
    const host = fakeHost(async () => ({
      os: 'macos',
      permission: { state: 'unavailable', microphone: 'unknown', speech: 'unknown' },
    }))
    const reply = await runVoiceCommand(
      host,
      { service: 'voice.capabilities', input: {} },
      { microphone: fakeMicrophone({ state: 'denied', note: 'restricted' }) }
    )
    expect(reply).toEqual({
      ok: true,
      value: {
        os: 'macos',
        permission: {
          state: 'denied',
          microphone: 'restricted',
          speech: 'unknown',
          reason: 'restricted',
        },
      },
    })
  })

  test('with no in-process answer (not macOS), the helper answers as before', async () => {
    const host = fakeHost(async () => ({ state: 'prompt' }))
    const microphone = fakeMicrophone({
      state: 'unavailable',
      unavailableReason: 'unsupported_platform',
    })
    expect(
      await runVoiceCommand(
        host,
        { service: 'voice.permission', input: { request: true } },
        { microphone }
      )
    ).toEqual({ ok: true, value: { state: 'prompt' } })
  })

  test('combines each measured state with the helper report', () => {
    const helper = { state: 'granted' as const, microphone: 'granted', speech: 'denied' }
    expect(combineMicrophonePermission(report({ state: 'granted' }), helper)).toEqual({
      state: 'denied',
      microphone: 'granted',
      speech: 'denied',
      reason: 'speech_denied',
    })
    expect(
      combineMicrophonePermission(
        report({ state: 'not_determined', note: 'no_input_device' }),
        undefined
      )
    ).toEqual({
      state: 'prompt',
      microphone: 'prompt',
      speech: 'unknown',
      reason: 'no_input_device',
    })
    expect(
      combineMicrophonePermission(report({ state: 'granted', note: 'no_input_device' }), undefined)
    ).toEqual({
      state: 'unavailable',
      microphone: 'granted',
      speech: 'unknown',
      reason: 'no_input_device',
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
