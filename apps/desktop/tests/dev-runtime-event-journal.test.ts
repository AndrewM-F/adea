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
import { createJsonlJournal } from '../shell/src/dev-runtime/jsonl-journal'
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

// Compaction is scheduled for the next turn after the append that crossed the bounds.
const settleCompaction = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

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
  for (const phase of ['compaction', 'append', 'tail'] as const) {
    test(`a peer append during ${phase} is visible and survives the next write`, async () => {
      const dir = dataDir()
      const local = createSessionEventLog({
        dataDir: dir,
        scope: SCOPE_A,
        maxPerSession: 2,
        compactMinBytes: 0,
      })
      const peer = createSessionEventLog({ dataDir: dir, scope: SCOPE_A })
      const otherSession = randomUUID()
      if (phase === 'compaction') {
        for (let i = 0; i < 5; i++) local.append(input({ runtimeSessionId: otherSession }))
      } else local.append(input({ runtimeSessionId: otherSession }))
      if (phase === 'tail') peer.append(input({ runtimeSessionId: otherSession }))
      let inserted: string | undefined
      // Finish the peer's durable append after the local I/O but before its metadata snapshot.
      const name = (
        { compaction: 'renameSync', append: 'fdatasyncSync', tail: 'readSync' } as const
      )[phase]
      const original = fs[name]
      const hook = spyOn(fs, name)
      hook.mockImplementation(((...args: Parameters<typeof original>) => {
        hook.mockRestore()
        const result = Reflect.apply(original, fs, args)
        inserted = peer.append(input())!.eventId
        return result
      }) as typeof original)
      try {
        if (phase === 'compaction') await settleCompaction()
        else if (phase === 'tail') local.read(SESSION)
        else local.append(input({ runtimeSessionId: otherSession }))
      } finally {
        hook.mockRestore()
      }
      expect(inserted).toBeDefined()
      const fresh = createSessionEventLog({ dataDir: dir, scope: SCOPE_A })
      const before = fresh.read(SESSION).map((event) => event.eventId)
      expect(before).toContain(inserted!)
      const last = local.append(input())!
      const reopened = createSessionEventLog({ dataDir: dir, scope: SCOPE_A })
      expect(reopened.read(SESSION).map((event) => event.eventId)).toEqual([
        ...before,
        last.eventId,
      ])
    })
  }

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

  test('a compaction that died before its rename leaves the journal as it was', async () => {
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
    await settleCompaction()
    expect(statSync(journalOf(dir), { bigint: true }).ino).not.toBe(before)
    expect(existsSync(temporary)).toBe(false)
    expect(
      readdirSync(join(dir, 'dev-runtime', 'harness')).filter((name) => name.includes('.tmp-'))
    ).toEqual([])
    const fresh = createSessionEventLog(options)
    expect(fresh.read(SESSION)).toEqual(restarted.read(SESSION))
    expect(fresh.read(SESSION).map((event) => event.seq)).toEqual(['7', '8', '9'])
  })

  test('a compaction that fails leaves the append it follows stored and reported', async () => {
    const dir = dataDir()
    const options = { dataDir: dir, scope: SCOPE_A, maxPerSession: 2, compactMinBytes: 0 }
    const log = createSessionEventLog(options)
    for (let index = 0; index < 4; index += 1) log.append(input())
    const seen: string[] = []
    log.subscribe(SESSION, (event) => seen.push(event.seq))
    // After the fifth append the file holds more than twice what is live: it compacts later.
    const rename = spyOn(fs, 'renameSync').mockImplementationOnce(() => {
      throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' })
    })
    let fifth
    try {
      fifth = log.append(input())!
      // Compaction is off the append path: the durable append returns before the rewrite.
      expect(rename).not.toHaveBeenCalled()
      await settleCompaction()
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
    await settleCompaction()
    expect(statSync(journalOf(dir), { bigint: true }).ino).not.toBe(before)
    expect(
      createSessionEventLog(options)
        .read(SESSION)
        .map((event) => event.seq)
    ).toEqual(['5', '6'])
  })

  test('compaction bounds the file and keeps what a fresh load reads', async () => {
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
      // Compaction runs on the next turn; the file stays bounded once it settles.
      await settleCompaction()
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

  test('a damaged line costs its own session what came before it, and no other session anything', async () => {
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
    await settleCompaction()
    await settleCompaction()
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

  test('successive durable appends follow the platform handle policy across refreshes and rewrites', async () => {
    const dir = dataDir()
    const a = createSessionEventLog({ dataDir: dir, scope: SCOPE_A })
    const b = createSessionEventLog({
      dataDir: dir,
      scope: SCOPE_B,
      maxPerSession: 1,
      compactMinBytes: 0,
    })
    const first = a.append(input())!
    // The first append creates the journal; the next opens the kept write handle.
    a.append(input({ sourceEventId: 'a-2' }))
    const bSession = '00000000-0000-4000-8000-0000000000e9'
    b.append(input({ runtimeSessionId: bSession, sourceEventId: 'b-1' }))

    const tailOpens = spyOn(fs, 'openSync')
    const tailCloses = spyOn(fs, 'closeSync')
    const tailSyncs = spyOn(fs, 'fdatasyncSync')
    let afterTail
    try {
      afterTail = a.append(input({ sourceEventId: 'a-3' }))!
      // Reading b's line takes one open/close pair. Only Windows also opens and closes
      // the durable append handle, so compaction by another journal can replace the file.
      const filePairs = process.platform === 'win32' ? 2 : 1
      expect(tailOpens).toHaveBeenCalledTimes(filePairs)
      expect(tailCloses).toHaveBeenCalledTimes(filePairs)
      expect(tailSyncs).toHaveBeenCalledTimes(1)
    } finally {
      tailOpens.mockRestore()
      tailCloses.mockRestore()
      tailSyncs.mockRestore()
    }
    expect(afterTail.seq).toBe('3')
    expect(first.seq).toBe('1')

    // b rewrites the file through a compaction. a's kept handle then points at the old inode and
    // must be discarded by refresh before a writes to the new file at the path.
    const inoBefore = statSync(journalOf(dir), { bigint: true }).ino
    for (let index = 0; index < 12; index += 1)
      b.append(input({ runtimeSessionId: bSession, sourceEventId: `b-${index + 2}` }))
    await settleCompaction()
    expect(statSync(journalOf(dir), { bigint: true }).ino).not.toBe(inoBefore)

    const afterRewrite = a.append(input({ sourceEventId: 'a-4' }))!
    expect(afterRewrite.seq).toBe('4')
    const freshA = createSessionEventLog({ dataDir: dir, scope: SCOPE_A })
    const freshB = createSessionEventLog({ dataDir: dir, scope: SCOPE_B })
    expect(freshA.read(SESSION)).toEqual(a.read(SESSION))
    expect(freshA.read(SESSION).map((event) => event.sourceEventId)).toEqual([
      first.sourceEventId,
      'a-2',
      'a-3',
      'a-4',
    ])
    expect(freshB.read(bSession)).toEqual(b.read(bSession))
    expect(freshB.read(bSession).at(-1)?.sourceEventId).toBe('b-13')
  })

  test('compaction is scheduled off the append path and keeps a concurrent writer’s line', async () => {
    const dir = dataDir()
    const options = { dataDir: dir, scope: SCOPE_A, maxPerSession: 2, compactMinBytes: 0 }
    const a = createSessionEventLog(options)
    const b = createSessionEventLog({ ...options, scope: SCOPE_B, maxPerSession: 50 })
    a.append(input({ sourceEventId: 'seed' }))
    const rename = spyOn(fs, 'renameSync')
    const dirSyncs = spyOn(fs, 'fsyncSync')
    try {
      for (let index = 0; index < 5; index += 1) a.append(input({ sourceEventId: `a-${index}` }))
      // The append that crossed the bounds returned without rewriting the file.
      expect(rename).not.toHaveBeenCalled()
      expect(dirSyncs).not.toHaveBeenCalled()
      const inoBefore = statSync(journalOf(dir), { bigint: true }).ino

      // Before the scheduled compaction runs, another writer appends a durable line. The old
      // journal is whole and replayable (also what a crash before the timer leaves behind).
      const foreign = b.append(
        input({
          runtimeSessionId: '00000000-0000-4000-8000-0000000000e8',
          sourceEventId: 'foreign',
        })
      )!
      const beforeCompaction = createSessionEventLog(options)
      expect(beforeCompaction.read(SESSION)).toEqual(a.read(SESSION))
      expect(
        createSessionEventLog({ ...options, scope: SCOPE_B })
          .read('00000000-0000-4000-8000-0000000000e8')
          .map((event) => event.eventId)
      ).toEqual([foreign.eventId])

      await settleCompaction()
      expect(rename).toHaveBeenCalledTimes(1)
      expect(dirSyncs.mock.calls.length).toBeGreaterThanOrEqual(2)
      expect(statSync(journalOf(dir), { bigint: true }).ino).not.toBe(inoBefore)
      const freshA = createSessionEventLog(options)
      const freshB = createSessionEventLog({ ...options, scope: SCOPE_B })
      expect(freshA.read(SESSION)).toEqual(a.read(SESSION))
      expect(freshB.read('00000000-0000-4000-8000-0000000000e8')).toEqual(
        b.read('00000000-0000-4000-8000-0000000000e8')
      )
      expect(freshB.read('00000000-0000-4000-8000-0000000000e8').at(-1)?.eventId).toBe(
        foreign.eventId
      )
    } finally {
      rename.mockRestore()
      dirSyncs.mockRestore()
    }
  })

  test('a log nobody writes to any more keeps no file open', async () => {
    const dir = dataDir()
    const opened = new Set<number>()
    const { openSync, closeSync } = fs
    const opens = spyOn(fs, 'openSync').mockImplementation(((
      ...args: Parameters<typeof openSync>
    ) => {
      const fd = openSync(...args)
      opened.add(fd)
      return fd
    }) as typeof openSync)
    const closes = spyOn(fs, 'closeSync').mockImplementation((fd) => {
      closeSync(fd)
      opened.delete(fd)
    })
    try {
      // Signing in, signing out and changing workspace each build the log again over the same file.
      for (let index = 0; index < 4; index += 1) {
        const log = createSessionEventLog({ dataDir: dir, scope: SCOPE_A })
        log.append(input())
        log.append(input())
      }
      if (process.platform === 'win32') {
        expect(opened.size).toBe(0)
      } else {
        expect(opened.size).toBeGreaterThan(0)
        for (let waited = 0; opened.size > 0 && waited < 4_000; waited += 50) await Bun.sleep(50)
      }
      expect(opened.size).toBe(0)
    } finally {
      opens.mockRestore()
      closes.mockRestore()
    }
  })

  test('on Windows no handle is held between appends, so another log can replace the file', () => {
    const dir = dataDir()
    const journal = createJsonlJournal<{ n: number }>({
      file: join(dir, 'journal.jsonl'),
      format: 'test',
      version: 1,
      label: 'test',
      decode: (value) => value as { n: number },
      keepWriteHandle: false,
    })
    journal.rewrite([])
    const opens = spyOn(fs, 'openSync')
    const closes = spyOn(fs, 'closeSync')
    try {
      for (let n = 0; n < 3; n += 1) {
        expect(journal.refresh().kind).toBe('unchanged')
        journal.append(JSON.stringify({ n }))
        expect(closes).toHaveBeenCalledTimes(opens.mock.calls.length)
      }
      expect(opens).toHaveBeenCalledTimes(3)
    } finally {
      opens.mockRestore()
      closes.mockRestore()
    }
    journal.forget()
    const read = journal.refresh()
    expect(read.kind === 'reload' && read.lines.map(({ n }) => n)).toEqual([0, 1, 2])
  })

  test('durable appends follow the platform handle policy and compaction fsyncs and renames afterward', async () => {
    const dir = dataDir()
    const options = { dataDir: dir, scope: SCOPE_A, maxPerSession: 2, compactMinBytes: 0 }
    const log = createSessionEventLog(options)
    log.append(input({ sourceEventId: 'seed' }))
    const opens = spyOn(fs, 'openSync')
    const closes = spyOn(fs, 'closeSync')
    const syncs = spyOn(fs, 'fdatasyncSync')
    const fsyncs = spyOn(fs, 'fsyncSync')
    const renames = spyOn(fs, 'renameSync')
    try {
      for (let index = 0; index < 6; index += 1)
        log.append(input({ sourceEventId: `event-${index}` }))
      const windows = process.platform === 'win32'
      expect(opens).toHaveBeenCalledTimes(windows ? 6 : 1)
      expect(closes).toHaveBeenCalledTimes(windows ? 6 : 0)
      expect(syncs).toHaveBeenCalledTimes(6)
      expect(fsyncs).not.toHaveBeenCalled()
      expect(renames).not.toHaveBeenCalled()

      await settleCompaction()
      expect(fsyncs.mock.calls.length).toBeGreaterThanOrEqual(2)
      expect(renames).toHaveBeenCalledTimes(1)
      expect(createSessionEventLog(options).read(SESSION)).toEqual(log.read(SESSION))
    } finally {
      opens.mockRestore()
      closes.mockRestore()
      syncs.mockRestore()
      fsyncs.mockRestore()
      renames.mockRestore()
    }
  })
})
