// The harness run history (harness/runs.ts) is a JSONL journal: a transition appends one line, the
// run as it now stands, flushed before the call returns, where it used to read the whole store
// three times and rewrite all of it. A torn last line is ignored, a compaction is atomic, the old
// whole-file store is read until the first change migrates it, and another scope's runs are never
// written.
import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import * as fs from 'node:fs'
import {
  appendFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { HarnessRun, Scope } from '../../../packages/types/src/dev-runtime'
import { createRunHistoryStore, HARNESS_RUNS_FILE } from '../shell/src/dev-runtime/harness/runs'

const SCOPE: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}
const OTHER: Scope = { ...SCOPE, workspaceId: '00000000-0000-4000-8000-000000000077' }

const directories: string[] = []
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

function dataDir() {
  const directory = mkdtempSync(join(tmpdir(), 'adea-run-journal-'))
  directories.push(directory)
  return directory
}

const journalOf = (directory: string) => join(directory, HARNESS_RUNS_FILE)
const legacyOf = (directory: string) => join(directory, 'dev-runtime', 'harness', 'runs.json')
const lines = (directory: string) => readFileSync(journalOf(directory), 'utf8').split('\n')

function run(id: string, scope: Scope = SCOPE, overrides: Partial<HarnessRun> = {}): HarnessRun {
  return {
    id,
    scope,
    runtimeSessionId: '00000000-0000-4000-8000-0000000000d1',
    installationId: '00000000-0000-4000-8000-0000000000e1',
    agentProfile: {
      id: 'profile-1',
      version: 1,
      displayName: 'profile-1',
      capabilityPolicyVersion: 1,
    },
    state: 'starting',
    generation: 1,
    version: 1,
    ...overrides,
  }
}

const observe = (
  store: ReturnType<typeof createRunHistoryStore>,
  runId: string,
  to: HarnessRun['state']
) => store.observe({ runId, to, source: 'host', observedAt: new Date().toISOString() })

describe('harness run journal', () => {
  test('a transition appends one line to the same file, flushed, and reads nothing back', () => {
    const directory = dataDir()
    const store = createRunHistoryStore({ dataDir: directory, scope: SCOPE })
    store.append(run('run-a'))
    store.append(run('run-b'))
    const before = statSync(journalOf(directory))
    const count = lines(directory).length
    const reads = spyOn(fs, 'readFileSync')
    const flushes = spyOn(fs, 'fdatasyncSync')
    try {
      observe(store, 'run-a', 'working')
      expect(reads).not.toHaveBeenCalled()
      expect(flushes).toHaveBeenCalledTimes(1)
    } finally {
      reads.mockRestore()
      flushes.mockRestore()
    }
    const after = statSync(journalOf(directory))
    expect(after.ino).toBe(before.ino)
    expect(lines(directory)).toHaveLength(count + 1)
    // A fresh store reads what the first one wrote.
    const fresh = createRunHistoryStore({ dataDir: directory, scope: SCOPE })
    expect(fresh.get('run-a')?.state).toBe('working')
    expect(fresh.transitions('run-a')).toHaveLength(1)
  })

  test('replacing a run keeps the transitions it has', () => {
    const directory = dataDir()
    const store = createRunHistoryStore({ dataDir: directory, scope: SCOPE })
    store.append(run('run-a'))
    observe(store, 'run-a', 'working')
    store.replace({ ...store.get('run-a')!, nativeConversationId: 'c-1' })
    const fresh = createRunHistoryStore({ dataDir: directory, scope: SCOPE })
    expect(fresh.get('run-a')?.nativeConversationId).toBe('c-1')
    expect(fresh.transitions('run-a')).toHaveLength(1)
  })

  test('a torn last line is ignored after a restart, and the next change cuts it off', () => {
    const directory = dataDir()
    const store = createRunHistoryStore({ dataDir: directory, scope: SCOPE })
    store.append(run('run-a'))
    observe(store, 'run-a', 'working')
    // A crash part way through the next append.
    appendFileSync(journalOf(directory), '{"put":{"id":"run-a","sta')
    const restarted = createRunHistoryStore({ dataDir: directory, scope: SCOPE })
    expect(restarted.get('run-a')?.state).toBe('working')
    observe(restarted, 'run-a', 'awaiting_input')
    expect(readFileSync(journalOf(directory), 'utf8')).not.toContain('"sta\n')
    expect(readFileSync(journalOf(directory), 'utf8').endsWith('\n')).toBe(true)
    expect(createRunHistoryStore({ dataDir: directory, scope: SCOPE }).get('run-a')?.state).toBe(
      'awaiting_input'
    )
  })

  test('the old whole-file store is read as it is, then migrated by the first change', () => {
    const directory = dataDir()
    mkdirSync(join(directory, 'dev-runtime', 'harness'), { recursive: true, mode: 0o700 })
    const seeded = [run('run-a'), run('run-x', OTHER)]
    writeFileSync(
      legacyOf(directory),
      JSON.stringify({ schemaVersion: 1, savedAt: '', records: seeded }),
      { mode: 0o600 }
    )
    const store = createRunHistoryStore({ dataDir: directory, scope: SCOPE })
    const other = createRunHistoryStore({ dataDir: directory, scope: OTHER })
    expect(store.list().map((entry) => entry.id)).toEqual(['run-a'])
    // Reads never write.
    expect(existsSync(journalOf(directory))).toBe(false)
    observe(store, 'run-a', 'working')
    expect(existsSync(journalOf(directory))).toBe(true)
    expect(existsSync(legacyOf(directory))).toBe(false)
    expect(other.get('run-x')?.state).toBe('starting')
    expect(store.get('run-a')?.state).toBe('working')
  })

  test("two scopes share the journal: each reads the other's lines, and writes only its own runs", () => {
    const directory = dataDir()
    const a = createRunHistoryStore({ dataDir: directory, scope: SCOPE })
    const b = createRunHistoryStore({ dataDir: directory, scope: OTHER })
    a.append(run('run-a'))
    b.append(run('run-b', OTHER))
    observe(a, 'run-a', 'working')
    observe(b, 'run-b', 'working')
    expect(a.sameAccountAndNodeRuns().map((entry) => entry.state)).toEqual(['working', 'working'])
    expect(a.get('run-b')).toBeUndefined()
    const written = lines(directory)
      .slice(1, -1)
      .map((line) => JSON.parse(line) as { put?: HarnessRun })
    expect(
      written
        .filter((line) => line.put?.id === 'run-b')
        .every((line) => line.put!.scope.workspaceId === OTHER.workspaceId)
    ).toBe(true)
  })

  test('compaction keeps the journal bounded and keeps what a fresh read sees', () => {
    const directory = dataDir()
    const store = createRunHistoryStore({
      dataDir: directory,
      scope: SCOPE,
      compactMinBytes: 2_048,
    })
    const other = createRunHistoryStore({
      dataDir: directory,
      scope: OTHER,
      compactMinBytes: 2_048,
    })
    other.append(run('run-x', OTHER))
    store.append(run('run-a'))
    // A second name keeps the first file's inode taken: freed, a later compaction could get it back.
    linkSync(journalOf(directory), join(directory, 'first-journal'))
    const ino = statSync(journalOf(directory)).ino
    for (let index = 0; index < 40; index += 1)
      observe(store, 'run-a', index % 2 === 0 ? 'working' : 'awaiting_input')
    expect(statSync(journalOf(directory)).ino).not.toBe(ino)
    expect(statSync(journalOf(directory)).size).toBeLessThan(3 * 2_048 + 8_192)
    // A crash mid-compaction leaves a temporary file no read looks at.
    writeFileSync(`${journalOf(directory)}.tmp-1-abc`, 'garbage')
    const fresh = createRunHistoryStore({ dataDir: directory, scope: SCOPE })
    expect(fresh.list()).toEqual(store.list())
    expect(fresh.transitions('run-a')).toEqual(store.transitions('run-a'))
    expect(createRunHistoryStore({ dataDir: directory, scope: OTHER }).get('run-x')?.id).toBe(
      'run-x'
    )
  })

  test('a damaged line hides one run, and the file is kept whole before a compaction', () => {
    const directory = dataDir()
    const store = createRunHistoryStore({ dataDir: directory, scope: SCOPE })
    store.append(run('run-a'))
    appendFileSync(journalOf(directory), '\0\0not json\n')
    store.append(run('run-b'))
    const damaged = readFileSync(journalOf(directory), 'utf8')
    const open = () =>
      createRunHistoryStore({ dataDir: directory, scope: SCOPE, compactMinBytes: 1_024 })
    expect(
      open()
        .list()
        .map((entry) => entry.id)
    ).toEqual(['run-a', 'run-b'])
    expect(readFileSync(journalOf(directory), 'utf8')).toBe(damaged)

    const next = open()
    for (let index = 0; index < 20; index += 1)
      observe(next, 'run-a', index % 2 === 0 ? 'working' : 'awaiting_input')
    expect(readFileSync(journalOf(directory), 'utf8')).not.toContain('not json')
    const folder = join(directory, 'dev-runtime', 'harness')
    const kept = readdirSync(folder).filter((name) => name.startsWith('runs.jsonl.corrupt-'))
    expect(kept).toHaveLength(1)
    expect(readFileSync(join(folder, kept[0]!), 'utf8')).toStartWith(damaged)
    expect(
      open()
        .list()
        .map((entry) => entry.id)
    ).toEqual(['run-a', 'run-b'])
  })

  test('what the store hands out is a copy', () => {
    const directory = dataDir()
    const store = createRunHistoryStore({ dataDir: directory, scope: SCOPE })
    const appended = run('run-a')
    store.append(appended)
    appended.state = 'failed'
    const listed = store.list()[0]!
    ;(listed as { state: string }).state = 'failed'
    ;(listed.scope as { workspaceId: string }).workspaceId = 'elsewhere'
    expect(store.get('run-a')?.state).toBe('starting')
    expect(store.get('run-a')?.scope.workspaceId).toBe(SCOPE.workspaceId)
  })
})
