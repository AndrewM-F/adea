// The runtime session event log indexes this scope's records per session (harness/events.ts), so
// an append reads its own session instead of passing over the whole scope. This differential test
// drives a seeded mix of sessions, generations, retries, evictions, compactions and a second
// scope's writer through one journal, and after every step requires the live log's projections to
// equal both a freshly loaded log and a whole-file scan of the journal (the projection as it was
// computed before the index: filter the scope, strip the envelope, sort, page).
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { RuntimeEvent, Scope } from '../../../packages/types/src/dev-runtime'
import {
  createSessionEventLog,
  type SessionEventInput,
} from '../shell/src/dev-runtime/harness/events'
import { readSessionEventRecords } from './support/session-event-journal'

const SCOPE_A: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}
const SCOPE_B: Scope = { ...SCOPE_A, workspaceId: '00000000-0000-4000-8000-000000000077' }
const SESSIONS = [1, 2, 3, 4].map((n) => `00000000-0000-4000-8000-0000000000d${n}`)
const GENERATIONS = [undefined, 1, 2] as const

const directories: string[] = []
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

// Compaction is scheduled for the next turn; let it run between steps as a live host would.
const settleCompaction = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

/** A small deterministic generator (mulberry32), so a failure replays exactly. */
function random(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let value = state
    value = Math.imul(value ^ (value >>> 15), value | 1)
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61)
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296
  }
}

function compareRetention(left: RuntimeEvent, right: RuntimeEvent): number {
  if (left.generation !== right.generation) return left.generation - right.generation
  const leftSeq = BigInt(left.seq)
  const rightSeq = BigInt(right.seq)
  if (leftSeq !== rightSeq) return leftSeq < rightSeq ? -1 : 1
  return left.eventId.localeCompare(right.eventId)
}

/** The scope's projections computed from the whole journal file, the way every read did before. */
function scanned(dataDir: string, scope: Scope): RuntimeEvent[] {
  return readSessionEventRecords(dataDir)
    .filter((record) => JSON.stringify(record.scope) === JSON.stringify(scope))
    .map((record) => {
      const event = { ...record }
      delete event.scope
      return event as RuntimeEvent
    })
}

describe('session event log per-session index', () => {
  for (const seed of [1, 7, 42]) {
    test(`projections match a fresh load and a whole-file scan after every append (seed ${seed})`, async () => {
      const dataDir = mkdtempSync(join(tmpdir(), 'adea-event-index-'))
      directories.push(dataDir)
      const bounds = { maxPerSession: 9, maxTotal: 24, compactMinBytes: 4096 }
      const log = createSessionEventLog({ dataDir, scope: SCOPE_A, ...bounds })
      const other = createSessionEventLog({ dataDir, scope: SCOPE_B, ...bounds })
      const next = random(seed)
      const pick = <T>(values: readonly T[]): T => values[Math.floor(next() * values.length)]!
      const sent: SessionEventInput[] = []

      for (let step = 0; step < 400; step += 1) {
        const roll = next()
        if (roll < 0.15) {
          // Another scope's writer shares the journal: this log reads its lines as a tail.
          other.append({
            runtimeSessionId: pick(SESSIONS),
            generation: 1,
            kind: 'run.ready',
            sourceEventId: `other-${step}`,
          })
        } else if (roll < 0.25 && sent.length > 0) {
          // An exact retry is a no-op while its record is retained, and a new record once evicted.
          log.append(pick(sent))
        } else {
          const input: SessionEventInput = {
            runtimeSessionId: pick(SESSIONS),
            generation: next() < 0.7 ? 1 : 2,
            kind: pick(['run.ready', 'run.created', 'session.created'] as const),
            sourceEventId: `event-${step}`,
            payload: {},
          }
          sent.push(input)
          log.append(input)
        }
        await settleCompaction()

        const reference = scanned(dataDir, SCOPE_A)
        const fresh = createSessionEventLog({ dataDir, scope: SCOPE_A, ...bounds })
        expect(log.events()).toEqual(reference)
        expect(fresh.events()).toEqual(reference)
        expect(reference.length).toBeLessThanOrEqual(bounds.maxTotal)
        for (const sessionId of SESSIONS) {
          const ofSession = reference.filter((event) => event.runtimeSessionId === sessionId)
          expect(ofSession.length).toBeLessThanOrEqual(bounds.maxPerSession)
          for (const generation of GENERATIONS) {
            const expected = ofSession
              .filter((event) => generation === undefined || event.generation === generation)
              .toSorted(compareRetention)
            const options = { limit: 500, ...(generation === undefined ? {} : { generation }) }
            expect(log.read(sessionId, options)).toEqual(expected)
            expect(fresh.read(sessionId, options)).toEqual(expected)
            const latest = expected
              .map((event) => BigInt(event.seq))
              .reduce((max, seq) => (seq > max ? seq : max), 0n)
              .toString()
            expect(log.latestSequence(sessionId, generation)).toBe(latest)
            expect(fresh.latestSequence(sessionId, generation)).toBe(latest)
          }
        }
      }
    })
  }
})
