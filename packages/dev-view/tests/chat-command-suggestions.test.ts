import { describe, expect, test } from 'bun:test'

import type { RuntimeEvent } from '@adea-ai/types/dev-runtime'
import { latestCommandSuggestions } from '../src/chat/model/available-commands'

let seq = 0
function report(
  commands: unknown[],
  overrides: Partial<Record<keyof RuntimeEvent, unknown>> = {}
): RuntimeEvent {
  seq += 1
  return {
    schemaVersion: 1,
    eventId: `event-${seq}`,
    runtimeSessionId: 'session-1',
    harnessRunId: 'run-1',
    generation: 3,
    seq: String(seq),
    occurredAt: '2026-11-10T05:00:00.000Z',
    receivedAt: '2026-11-10T05:00:01.000Z',
    source: 'acp',
    sourceEventId: `commands:${seq}`,
    confidence: 'authoritative',
    classification: 'workspace_metadata',
    kind: 'commands.available',
    payload: { schemaVersion: 1, commands },
    ...overrides,
  } as RuntimeEvent
}

describe('command suggestions', () => {
  test('the newest report of the generation on screen is the whole set', () => {
    const events = [
      report([{ name: 'old' }]),
      report([{ name: 'review', description: 'Review changes' }, { name: 'compact' }]),
      report([{ name: 'elsewhere' }], { generation: 2 }),
    ]
    expect(latestCommandSuggestions(events, 3)).toEqual([
      { text: '/review', description: 'Review changes' },
      { text: '/compact' },
    ])
    expect(latestCommandSuggestions(events, 2)).toEqual([{ text: '/elsewhere' }])
    expect(latestCommandSuggestions(events, 4)).toEqual([])
  })

  test('an empty report clears the set, and a command that needs input is never a one-click chip', () => {
    expect(latestCommandSuggestions([report([{ name: 'a' }]), report([])], 3)).toEqual([])
    expect(
      latestCommandSuggestions([report([{ name: 'web', takesInput: true }, { name: 'b' }])], 3)
    ).toEqual([{ text: '/b' }])
  })

  test('a report the gate refuses is skipped, never shown', () => {
    const events = [
      report([{ name: 'kept' }]),
      report([{ name: 'spoofed' }], { source: 'host' }),
      report([{ name: 'hint' }], { confidence: 'untrusted_hint' }),
      report([{ name: 'has space' }]),
    ]
    expect(latestCommandSuggestions(events, 3)).toEqual([{ text: '/kept' }])
  })
})
