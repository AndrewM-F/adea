// A retained event is decoded once, and an evicted one not at all. The log used to decode every tool
// call and usage record of a session again for each event it appended, so each step of an agent took
// longer the more the session had already done, and a load decoded events it then threw away.
import { afterEach, expect, spyOn, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  createSessionEventLog,
  type SessionEventInput,
} from '../shell/src/dev-runtime/harness/events'

const directories: string[] = []
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

const events: Record<string, (index: number) => Partial<SessionEventInput>> = {
  'tool calls': (index) => ({
    kind: 'tool.completed',
    classification: 'restricted_local',
    payload: {
      schemaVersion: 1,
      callId: `call-${index}`,
      phase: 'completed',
      permissionEligibility: 'unknown',
      output: { type: 'inline', value: { text: 'done' } },
    },
  }),
  'usage records': (index) => ({
    kind: 'usage.observed',
    payload: {
      schemaVersion: 1,
      model: { providerId: 'provider-a', modelId: 'model-a' },
      generation: 1,
      context: { used: index, total: 200_000 },
    },
  }),
}

for (const [name, eventOf] of Object.entries(events)) {
  test(`appending to a session with many ${name} decodes no retained event again`, () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-event-append-cost-'))
    directories.push(dataDir)
    const log = createSessionEventLog({
      dataDir,
      scope: { accountId: 'a', workspaceId: 'w', runtimeNodeId: 'n' },
    })
    let index = 0
    const append = () => {
      index += 1
      log.append({
        runtimeSessionId: 'session-1',
        harnessRunId: 'run-1',
        generation: 1,
        source: 'acp',
        confidence: 'authoritative',
        sourceEventId: `event-${index}`,
        ...eventOf(index),
      } as SessionEventInput)
    }
    // The strict decoders reflect over every object they read, so this counts decoding work.
    const reflectionsPerAppend = () => {
      const reflected = spyOn(Reflect, 'ownKeys')
      const described = spyOn(Object, 'getOwnPropertyDescriptor')
      try {
        append()
        return reflected.mock.calls.length + described.mock.calls.length
      } finally {
        reflected.mockRestore()
        described.mockRestore()
      }
    }

    append()
    append()
    const early = reflectionsPerAppend()
    for (let more = 0; more < 200; more += 1) append()
    const late = reflectionsPerAppend()
    expect(early).toBeGreaterThan(0)
    expect(late).toBe(early)
    // Every event is still there.
    expect(log.read('session-1', { limit: 500 })).toHaveLength(index)
  })
}

test('loading the log decodes only the events it still holds', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'adea-event-load-cost-'))
  directories.push(dataDir)
  const bounds = {
    dataDir,
    scope: { accountId: 'a', workspaceId: 'w', runtimeNodeId: 'n' },
    maxPerSession: 10,
  }
  const log = createSessionEventLog(bounds)
  const append = (index: number) =>
    log.append({
      runtimeSessionId: 'session-1',
      harnessRunId: 'run-1',
      generation: 1,
      source: 'acp',
      confidence: 'authoritative',
      sourceEventId: `event-${index}`,
      ...events['tool calls']!(index),
    } as SessionEventInput)
  const reflectionsOfALoad = () => {
    const described = spyOn(Object, 'getOwnPropertyDescriptor')
    try {
      expect(createSessionEventLog(bounds).events()).toEqual(log.events())
      return described.mock.calls.length
    } finally {
      described.mockRestore()
    }
  }

  for (let index = 1; index <= 10; index += 1) append(index)
  const full = reflectionsOfALoad()
  // The journal keeps the evicted events' lines until it is compacted; a load skips over them.
  for (let index = 11; index <= 60; index += 1) append(index)
  expect(full).toBeGreaterThan(0)
  expect(reflectionsOfALoad()).toBe(full)
})
