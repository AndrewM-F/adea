// The runtime session event log on disk (harness/events.ts over jsonl-journal.ts): one flushed line
// per append, compaction through a temporary file and a rename, recovery from a torn last line or
// a compaction that died before its rename, and the move from the whole-file JSON format.
import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { Scope } from '../../../packages/types/src/dev-runtime'
import {
  createSessionEventLog,
  SESSION_EVENTS_FILE,
  type SessionEventInput,
} from '../shell/src/dev-runtime/harness/events'
import { readSessionEventRecords } from './support/session-event-journal'

const SCOPE_A: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}
const SCOPE_B: Scope = { ...SCOPE_A, workspaceId: '00000000-0000-4000-8000-000000000077' }
const SESSION = '00000000-0000-4000-8000-0000000000d1'

const directories: string[] = []
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

function dataDir(): string {
  const directory = mkdtempSync(join(tmpdir(), 'adea-event-journal-'))
  directories.push(directory)
  return directory
}

const journalOf = (dir: string) => join(dir, SESSION_EVENTS_FILE)
const legacyOf = (dir: string) => join(dir, 'dev-runtime', 'harness', 'session-events.json')

function input(overrides: Partial<SessionEventInput> = {}): SessionEventInput {
  return {
    runtimeSessionId: SESSION,
    generation: 1,
    kind: 'run.ready',
    sourceEventId: `evt-${randomUUID()}`,
    payload: {},
    ...overrides,
  }
}

const lines = (dir: string) => readFileSync(journalOf(dir), 'utf8').split('\n')

describe('session event journal', () => {
  test('an append adds one flushed line to the same file instead of rewriting it', () => {
    const dir = dataDir()
    const log = createSessionEventLog({ dataDir: dir, scope: SCOPE_A })
    log.append(input())
    const before = statSync(journalOf(dir), { bigint: true })
    const appended = log.append(input())!
    const after = statSync(journalOf(dir), { bigint: true })
    // The whole-file store replaced the file (a new inode) on every append.
    expect(after.ino).toBe(before.ino)
    const added = Number(after.size - before.size)
    const last = lines(dir).at(-2)!
    expect(added).toBe(last.length + 1)
    expect(JSON.parse(last).add).toMatchObject({ eventId: appended.eventId, scope: SCOPE_A })
  })

  test('a streamed delta skips the fdatasync, and the message that supersedes it still syncs', () => {
    const dir = dataDir()
    const log = createSessionEventLog({ dataDir: dir, scope: SCOPE_A })
    const reply = {
      harnessRunId: 'run-1',
      source: 'acp' as const,
      classification: 'workspace_private' as const,
    }
    const syncs = spyOn(fs, 'fdatasyncSync')
    try {
      for (let deltaIndex = 0; deltaIndex < 3; deltaIndex += 1)
        log.append(
          input({
            ...reply,
            kind: 'turn.assistant_delta',
            sourceEventId: `delta-${deltaIndex}`,
            payload: { messageId: 'message-1', deltaIndex, text: `part ${deltaIndex} ` },
          })
        )
      expect(syncs).not.toHaveBeenCalled()
      // Each delta is written before its append returns: a reader opened now sees all three.
      const reader = createSessionEventLog({ dataDir: dir, scope: SCOPE_A })
      expect(reader.read(SESSION).map((event) => event.kind)).toEqual([
        'turn.assistant_delta',
        'turn.assistant_delta',
        'turn.assistant_delta',
      ])

      log.append(
        input({
          ...reply,
          kind: 'turn.assistant_message',
          sourceEventId: 'message-1',
          payload: { messageId: 'message-1', text: 'part 0 part 1 part 2 ', supersedes: 'deltas' },
        })
      )
      expect(syncs).toHaveBeenCalledTimes(1)
    } finally {
      syncs.mockRestore()
    }
  })

  test('a torn last line is ignored on read and cut off by the next append', () => {
    const dir = dataDir()
    const log = createSessionEventLog({ dataDir: dir, scope: SCOPE_A })
    const written = [log.append(input())!, log.append(input())!]
    // A crash mid-append: part of a line, no newline.
    appendFileSync(journalOf(dir), '{"add":{"schemaVersion":1,"eventId":"torn"')

    const restarted = createSessionEventLog({ dataDir: dir, scope: SCOPE_A })
    expect(restarted.read(SESSION)).toEqual(written)
    // The log that was open sees the same: the torn piece is not a line.
    expect(log.read(SESSION)).toEqual(written)
    expect(restarted.latestSequence(SESSION)).toBe('2')

    const third = restarted.append(input())!
    expect(third.seq).toBe('3')
    const text = readFileSync(journalOf(dir), 'utf8')
    expect(text).not.toContain('torn')
    expect(text.endsWith('\n')).toBe(true)
    for (const line of text.split('\n').slice(0, -1)) expect(() => JSON.parse(line)).not.toThrow()
    expect(createSessionEventLog({ dataDir: dir, scope: SCOPE_A }).read(SESSION)).toEqual([
      ...written,
      third,
    ])
    expect(log.read(SESSION)).toEqual([...written, third])
  })

  test('a torn line appended while the log is open is cut off by its own next append', () => {
    const dir = dataDir()
    const log = createSessionEventLog({ dataDir: dir, scope: SCOPE_A })
    const first = log.append(input())!
    appendFileSync(journalOf(dir), '{"add":')
    const second = log.append(input())!
    expect(readFileSync(journalOf(dir), 'utf8')).not.toContain('{"add":\n')
    expect(createSessionEventLog({ dataDir: dir, scope: SCOPE_A }).read(SESSION)).toEqual([
      first,
      second,
    ])
  })

  test('a compaction that died before its rename leaves the journal as it was', () => {
    const dir = dataDir()
    const options = { dataDir: dir, scope: SCOPE_A, maxPerSession: 3, compactMinBytes: 0 }
    const log = createSessionEventLog(options)
    for (let index = 0; index < 3; index += 1) log.append(input())
    const kept = log.read(SESSION)
    // What a crash between writing the temporary file and renaming it leaves behind.
    const temporary = `${journalOf(dir)}.tmp-4242-0123456789ab`
    writeFileSync(temporary, '{"format":"adea.runtime-session-events","version":1}\n{"add":{"ev')
    const old = new Date(Date.now() - 5 * 60_000)
    utimesSync(temporary, old, old)

    const restarted = createSessionEventLog(options)
    expect(restarted.read(SESSION)).toEqual(kept)
    const before = statSync(journalOf(dir), { bigint: true }).ino
    // Each append past the bound evicts one, so the file soon holds twice what is live.
    for (let index = 0; index < 6; index += 1) restarted.append(input())
    expect(statSync(journalOf(dir), { bigint: true }).ino).not.toBe(before)
    expect(existsSync(temporary)).toBe(false)
    expect(
      readdirSync(join(dir, 'dev-runtime', 'harness')).filter((name) => name.includes('.tmp-'))
    ).toEqual([])
    const fresh = createSessionEventLog(options)
    expect(fresh.read(SESSION)).toEqual(restarted.read(SESSION))
    expect(fresh.read(SESSION).map((event) => event.seq)).toEqual(['7', '8', '9'])
  })

  test('a compaction that fails leaves the append it follows stored and reported', () => {
    const dir = dataDir()
    const options = { dataDir: dir, scope: SCOPE_A, maxPerSession: 2, compactMinBytes: 0 }
    const log = createSessionEventLog(options)
    for (let index = 0; index < 4; index += 1) log.append(input())
    const seen: string[] = []
    log.subscribe(SESSION, (event) => seen.push(event.seq))
    // After the fifth append the file holds more than twice what is live: it compacts.
    const rename = spyOn(fs, 'renameSync').mockImplementationOnce(() => {
      throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' })
    })
    let fifth
    try {
      fifth = log.append(input())!
      expect(rename).toHaveBeenCalledTimes(1)
    } finally {
      rename.mockRestore()
    }
    expect(fifth.seq).toBe('5')
    expect(seen).toEqual(['5'])
    expect(
      readdirSync(join(dir, 'dev-runtime', 'harness')).filter((name) => name.includes('.tmp-'))
    ).toEqual([])
    expect(createSessionEventLog(options).read(SESSION)).toEqual(log.read(SESSION))
    const before = statSync(journalOf(dir), { bigint: true }).ino
    log.append(input())
    expect(statSync(journalOf(dir), { bigint: true }).ino).not.toBe(before)
    expect(
      createSessionEventLog(options)
        .read(SESSION)
        .map((event) => event.seq)
    ).toEqual(['5', '6'])
  })

  test('compaction bounds the file and keeps what a fresh load reads', () => {
    const dir = dataDir()
    const options = { dataDir: dir, scope: SCOPE_A, maxPerSession: 4, maxTotal: 6 }
    const log = createSessionEventLog({ ...options, compactMinBytes: 0 })
    const other = createSessionEventLog({ dataDir: dir, scope: SCOPE_B })
    const theirs = other.append(
      input({ runtimeSessionId: '00000000-0000-4000-8000-0000000000e1' })
    )!
    const sessions = [SESSION, '00000000-0000-4000-8000-0000000000d2']
    let largest = 0
    for (let index = 0; index < 200; index += 1) {
      log.append(input({ runtimeSessionId: sessions[index % 2]! }))
      largest = Math.max(largest, statSync(journalOf(dir)).size)
    }
    const live = readSessionEventRecords(dir)
    expect(live).toHaveLength(7)
    // Never more than twice the live records' lines plus the one append that crossed the line.
    const lineBytes = live.map((record) => JSON.stringify({ add: record }).length + 1)
    expect(largest).toBeLessThanOrEqual(
      2 * lineBytes.reduce((sum, bytes) => sum + bytes, 0) + 2 * Math.max(...lineBytes) + 100
    )
    const fresh = createSessionEventLog(options)
    expect(log.events()).toEqual(fresh.events())
    for (const sessionId of sessions) expect(log.read(sessionId)).toEqual(fresh.read(sessionId))
    expect(other.events()).toEqual([theirs])
  })

  test('another writer’s appends are read as a tail, not by parsing the whole file again', () => {
    const dir = dataDir()
    const a = createSessionEventLog({ dataDir: dir, scope: SCOPE_A })
    const b = createSessionEventLog({ dataDir: dir, scope: SCOPE_A })
    for (let index = 0; index < 20; index += 1) a.append(input())
    expect(b.read(SESSION)).toHaveLength(20)
    const parse = spyOn(JSON, 'parse')
    try {
      a.append(input())
      expect(b.read(SESSION)).toHaveLength(21)
      expect(parse).toHaveBeenCalledTimes(1)
    } finally {
      parse.mockRestore()
    }
  })

  test('a whole-file JSON log is read as it is and moved into the journal by the first append', () => {
    const dir = dataDir()
    const seed = createSessionEventLog({ dataDir: dataDir(), scope: SCOPE_A })
    const template = seed.append(input())!
    const records = [
      { ...template, eventId: 'mine-1', sourceEventId: 'mine-1', scope: SCOPE_A },
      { ...template, eventId: 'theirs-1', sourceEventId: 'theirs-1', scope: SCOPE_B },
      { ...template, eventId: 'mine-2', sourceEventId: 'mine-2', seq: '2', scope: SCOPE_A },
    ]
    mkdirSync(join(dir, 'dev-runtime', 'harness'), { recursive: true })
    const original = JSON.stringify({ schemaVersion: 1, savedAt: template.receivedAt, records })
    writeFileSync(legacyOf(dir), original, { mode: 0o600 })

    const log = createSessionEventLog({ dataDir: dir, scope: SCOPE_A })
    expect(log.read(SESSION).map((event) => event.eventId)).toEqual(['mine-1', 'mine-2'])
    expect(log.latestSequence(SESSION)).toBe('2')
    // Reads never write: the old file stays as it was and no journal appears.
    expect(readFileSync(legacyOf(dir), 'utf8')).toBe(original)
    expect(existsSync(journalOf(dir))).toBe(false)

    const third = log.append(input())!
    expect(third.seq).toBe('3')
    expect(existsSync(legacyOf(dir))).toBe(false)
    expect(readSessionEventRecords(dir).map((record) => record.eventId)).toEqual([
      'theirs-1',
      'mine-1',
      'mine-2',
      third.eventId,
    ])
    expect(
      createSessionEventLog({ dataDir: dir, scope: SCOPE_A })
        .read(SESSION)
        .map((event) => event.eventId)
    ).toEqual(['mine-1', 'mine-2', third.eventId])
    expect(
      createSessionEventLog({ dataDir: dir, scope: SCOPE_B })
        .events()
        .map((event) => event.eventId)
    ).toEqual(['theirs-1'])

    // A crash between the journal's rename and the old file's removal: the journal wins.
    writeFileSync(legacyOf(dir), original, { mode: 0o600 })
    expect(
      createSessionEventLog({ dataDir: dir, scope: SCOPE_A })
        .read(SESSION)
        .map((event) => event.eventId)
    ).toEqual(['mine-1', 'mine-2', third.eventId])
  })

  test('a damaged line costs its own session what came before it, and no other session anything', () => {
    const dir = dataDir()
    const log = createSessionEventLog({ dataDir: dir, scope: SCOPE_A })
    const other = '00000000-0000-4000-8000-0000000000d9'
    log.append(input({ runtimeSessionId: other }))
    for (let index = 0; index < 4; index += 1) log.append(input())
    log.append(input({ runtimeSessionId: other }))
    const text = readFileSync(journalOf(dir), 'utf8').split('\n')
    text[3] = '\0\0\0{"add":not json}'
    writeFileSync(journalOf(dir), text.join('\n'))

    const reopened = createSessionEventLog({ dataDir: dir, scope: SCOPE_A })
    expect(reopened.read(other).map((event) => event.seq)).toEqual(['1', '2'])
    // Never what is left on both sides of the gap: a reader would take it for the whole chat.
    expect(reopened.read(SESSION).map((event) => event.seq)).toEqual(['3', '4'])
    expect(reopened.append(input())?.seq).toBe('5')
    expect(readFileSync(journalOf(dir), 'utf8')).toStartWith(text.join('\n'))

    // A compaction from another workspace drops the damaged line, and the gap it explained with it.
    const compacting = createSessionEventLog({ dataDir: dir, scope: SCOPE_B, compactMinBytes: 1 })
    for (let index = 0; index < 6; index += 1) compacting.append(input())
    for (let index = 0; index < 20; index += 1) {
      const small = createSessionEventLog({
        dataDir: dir,
        scope: SCOPE_B,
        compactMinBytes: 1,
        maxPerSession: 1,
      })
      small.append(input())
    }
    expect(readFileSync(journalOf(dir), 'utf8')).not.toContain('not json')
    expect(
      createSessionEventLog({ dataDir: dir, scope: SCOPE_A })
        .read(SESSION)
        .map((event) => event.seq)
    ).toEqual(['3', '4', '5'])
  })

  test('a log with a damaged header is retained and refused, one of a newer version stays', () => {
    const dir = dataDir()
    const log = createSessionEventLog({ dataDir: dir, scope: SCOPE_A })
    log.append(input())
    const text = readFileSync(journalOf(dir), 'utf8').split('\n')
    text[0] = 'not json'
    writeFileSync(journalOf(dir), text.join('\n'))
    expect(() => createSessionEventLog({ dataDir: dir, scope: SCOPE_A }).events()).toThrow(
      'corrupt_state'
    )
    const retained = readdirSync(join(dir, 'dev-runtime', 'harness')).filter((name) =>
      name.startsWith('session-events.jsonl.corrupt-')
    )
    expect(retained).toHaveLength(1)
    expect(existsSync(journalOf(dir))).toBe(false)

    const next = createSessionEventLog({ dataDir: dir, scope: SCOPE_A })
    next.append(input())
    const upgraded = lines(dir)
    upgraded[0] = JSON.stringify({ format: 'adea.runtime-session-events', version: 2 })
    writeFileSync(journalOf(dir), upgraded.join('\n'))
    expect(() => createSessionEventLog({ dataDir: dir, scope: SCOPE_A }).events()).toThrow(
      'unsupported_version'
    )
    // The newer build's log stays in place, whole, and this build never starts another over it.
    const older = createSessionEventLog({ dataDir: dir, scope: SCOPE_A })
    expect(() => older.append(input())).toThrow('unsupported_version')
    expect(readFileSync(journalOf(dir), 'utf8')).toBe(upgraded.join('\n'))
  })
})
