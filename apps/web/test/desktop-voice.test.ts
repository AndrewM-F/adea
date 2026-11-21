import { afterAll, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

// The framework's voice entry also carries its Solid controls, which need a document to load.
GlobalRegistrator.register()
afterAll(() => GlobalRegistrator.unregister())
const { createDesktopVoice } = await import('../src/lib/desktop-voice')

type Call = { command: string; args: Record<string, unknown> | undefined }

function bridge(reply: (args: Record<string, unknown> | undefined) => unknown) {
  const calls: Call[] = []
  const invoke = (async (command: string, args?: Record<string, unknown>) => {
    calls.push({ command, args })
    return reply(args)
  }) as Parameters<typeof createDesktopVoice>[0]
  return { calls, invoke }
}

const failure = async (promise: Promise<unknown>) => {
  try {
    await promise
  } catch (error) {
    return error as { code?: unknown; message?: unknown }
  }
  throw new Error('expected a failure')
}

describe('the desktop voice client', () => {
  test('sends each voice service through the shell voice command and returns its value', async () => {
    const shell = bridge(() => ({
      ok: true,
      value: { state: 'granted', microphone: 'granted', speech: 'granted' },
    }))
    const voice = createDesktopVoice(shell.invoke)
    expect(voice.platform).toBe('desktop')
    expect((await voice.permission(true)).state).toBe('granted')
    expect(shell.calls).toEqual([
      { command: 'voice', args: { service: 'voice.permission', input: { request: true } } },
    ])
    voice.dispose()
  })

  test('a typed refusal reaches the caller as a voice error with its code', async () => {
    const shell = bridge(() => ({ ok: false, code: 'denied', message: 'Microphone is off.' }))
    const voice = createDesktopVoice(shell.invoke)
    const error = await failure(voice.permission(true))
    expect(error.code).toBe('denied')
    expect(error.message).toBe('Microphone is off.')
    voice.dispose()
  })

  test('a shell without the voice command reads as unavailable', async () => {
    for (const reply of [undefined, null, 'nope', { ok: 'maybe' }]) {
      const voice = createDesktopVoice(bridge(() => reply).invoke)
      expect((await failure(voice.locales())).code).toBe('unavailable')
      voice.dispose()
    }
  })

  test('a rejected bridge call keeps the error code it carries', async () => {
    const voice = createDesktopVoice((async () => {
      throw Object.assign(new Error('channel closed'), { code: 'busy' })
    }) as Parameters<typeof createDesktopVoice>[0])
    expect((await failure(voice.stopSpeaking())).code).toBe('busy')
    voice.dispose()
  })
})
