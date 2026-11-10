import { describe, expect, test } from 'bun:test'

import {
  decodeRuntimeCommandsAvailablePayload,
  decodeRuntimeEvent,
  RUNTIME_COMMANDS_MAX,
} from '../src/dev-runtime-wire'

const payload = {
  schemaVersion: 1,
  commands: [
    { name: 'review', description: 'Review the current changes' },
    { name: 'web', takesInput: true },
  ],
} as const

function event(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: 1,
    eventId: 'event-commands-1',
    runtimeSessionId: 'session-1',
    harnessRunId: 'run-1',
    generation: 2,
    seq: '1',
    occurredAt: '2026-11-10T05:00:00.000Z',
    receivedAt: '2026-11-10T05:00:01.000Z',
    source: 'acp',
    sourceEventId: 'commands:1',
    confidence: 'authoritative',
    classification: 'workspace_metadata',
    kind: 'commands.available',
    payload,
    ...overrides,
  }
}

describe('commands.available contract', () => {
  test('an authoritative harness report of its commands decodes', () => {
    expect(decodeRuntimeEvent(event(), { source: 'acp' }).payload).toEqual(payload)
    expect(decodeRuntimeEvent(event({ source: 'native' }), { source: 'native' }).payload).toEqual(
      payload
    )
  })

  test('only the harness itself, authoritatively, as workspace metadata', () => {
    expect(() => decodeRuntimeEvent(event({ source: 'host' }), { source: 'host' })).toThrow()
    expect(() =>
      decodeRuntimeEvent(event({ source: 'terminal_fallback' }), { source: 'terminal_fallback' })
    ).toThrow()
    expect(() =>
      decodeRuntimeEvent(event({ confidence: 'untrusted_hint' }), { source: 'acp' })
    ).toThrow()
    expect(() =>
      decodeRuntimeEvent(event({ classification: 'workspace_private' }), { source: 'acp' })
    ).toThrow()
  })

  test.each([
    ['a path-like name', { name: '../x' }],
    ['a leading slash', { name: '/review' }],
    ['a space', { name: 'has space' }],
    ['an empty description', { name: 'a', description: '' }],
    ['a control character', { name: 'a', description: 'bad\u0007' }],
    ['an oversized description', { name: 'a', description: 'x'.repeat(257) }],
    ['takesInput false', { name: 'a', takesInput: false }],
    ['an extra key', { name: 'a', run: 'rm -rf' }],
  ])('refuses %s', (_label, command) => {
    expect(() =>
      decodeRuntimeCommandsAvailablePayload({ schemaVersion: 1, commands: [command] })
    ).toThrow()
  })

  test('refuses duplicates and more than the bound', () => {
    expect(() =>
      decodeRuntimeCommandsAvailablePayload({
        schemaVersion: 1,
        commands: [{ name: 'a' }, { name: 'a' }],
      })
    ).toThrow()
    expect(() =>
      decodeRuntimeCommandsAvailablePayload({
        schemaVersion: 1,
        commands: Array.from({ length: RUNTIME_COMMANDS_MAX + 1 }, (_, i) => ({ name: `c${i}` })),
      })
    ).toThrow()
  })

  test('an empty set is a valid report that no commands are offered', () => {
    expect(decodeRuntimeCommandsAvailablePayload({ schemaVersion: 1, commands: [] })).toEqual({
      schemaVersion: 1,
      commands: [],
    })
  })
})
