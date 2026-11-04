import { describe, expect, test } from 'bun:test'

import {
  createDesktopTranscriptionProvider,
  loadDesktopTranscriptionProvider,
} from '../src/lib/desktop-dictation'

type Call = { command: string; args?: Record<string, unknown> }

function bridge(answers: Record<string, () => Promise<unknown>>) {
  const calls: Call[] = []
  const call = (async (command: string, args?: Record<string, unknown>) => {
    calls.push({ command, ...(args ? { args } : {}) })
    const answer = answers[command]
    if (!answer) throw new Error('unknown_command')
    return answer()
  }) as Parameters<typeof loadDesktopTranscriptionProvider>[0]
  return { calls, call }
}

describe('desktop dictation provider', () => {
  test('there is no provider unless the shell reports dictation available', async () => {
    const off = bridge({ dictation_status: async () => ({ available: false, label: 'x' }) })
    expect(await loadDesktopTranscriptionProvider(off.call)).toBeUndefined()
    // An older shell refuses the command; that reads the same as unavailable.
    expect(await loadDesktopTranscriptionProvider(bridge({}).call)).toBeUndefined()
    const malformed = bridge({ dictation_status: async () => ({ available: 'yes' }) })
    expect(await loadDesktopTranscriptionProvider(malformed.call)).toBeUndefined()
    const on = bridge({
      dictation_status: async () => ({ available: true, label: 'on-device dictation' }),
    })
    expect((await loadDesktopTranscriptionProvider(on.call))?.label).toBe('on-device dictation')
  })

  test('permission asks the shell and treats anything unexpected as unavailable', async () => {
    const granted = bridge({ dictation_permission: async () => 'granted' })
    expect(await createDesktopTranscriptionProvider('d', granted.call).requestPermission()).toBe(
      'granted'
    )
    expect(granted.calls[0]).toEqual({ command: 'dictation_permission', args: { request: true } })
    const odd = bridge({ dictation_permission: async () => 42 })
    expect(await createDesktopTranscriptionProvider('d', odd.call).requestPermission()).toBe(
      'unavailable'
    )
  })

  test('a listen completes with the text, and cancel tells the shell and rejects the result', async () => {
    const done = bridge({ dictation_start: async () => ({ text: 'send the report' }) })
    const session = await createDesktopTranscriptionProvider('d', done.call).start()
    expect(await session.completion).toEqual({ text: 'send the report' })

    let finish!: (value: unknown) => void
    const held = bridge({
      dictation_start: () => new Promise((resolve) => (finish = resolve)),
      dictation_cancel: async () => null,
    })
    const cancelled = await createDesktopTranscriptionProvider('d', held.call).start()
    cancelled.cancel()
    finish({ text: 'late words' })
    await expect(cancelled.completion).rejects.toThrow('dictation_cancelled')
    expect(held.calls.map((call) => call.command)).toEqual(['dictation_start', 'dictation_cancel'])
  })
})
