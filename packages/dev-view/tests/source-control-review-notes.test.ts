/*
 * Local review notes on an agent's diff (#395): anchoring single- and
 * multi-line ranges and whole files, revalidation against changed diff
 * revisions (current, re-anchored, stale, never silently attached elsewhere),
 * renames, deletions, stage/unstage moves, reload recovery, the bounded
 * message, target resolution and delivery through the follow-up queue port.
 */
import { describe, expect, test } from 'bun:test'

import type { DiffHunk } from '@adea-ai/types/dev-runtime'
import type { FollowUpQueueSnapshot } from '@adea-ai/types/dev-runtime-follow-ups'

import type { FollowUpQueuePort } from '../src/chat/model/follow-ups'
import {
  REVIEW_DRAFT_TTL_MS,
  REVIEW_NOTES_MAX,
  acknowledgeNotes,
  addNote,
  anchorFile,
  anchorLines,
  composeReview,
  editNote,
  liveReviewTargets,
  loadReviewNotes,
  noteStateLabel,
  numberHunkLines,
  rangeLabel,
  rangeOfLines,
  resolveReviewTarget,
  revalidateNote,
  reviewNotesStorageKey,
  saveReviewNotes,
  type ReviewNote,
  type ReviewNoteState,
} from '../src/source-control/review-notes-model'
import { reviewOutcomeText, sendReview } from '../src/source-control/review-send'

type Line = DiffHunk['lines'][number]

function path(relativePath: string) {
  return {
    worktreeId: 'wt-1',
    rootIdentity: { mtimeNs: '1', size: '1' },
    relativePath,
  }
}

function hunk(
  relativePath: string,
  oldStart: number,
  newStart: number,
  lines: readonly Line[],
  oldPath?: string
): DiffHunk {
  return {
    path: path(relativePath),
    ...(oldPath ? { oldPath: path(oldPath) } : {}),
    oldStart,
    oldLines: lines.filter((line) => line.kind !== 'add').length,
    newStart,
    newLines: lines.filter((line) => line.kind !== 'delete').length,
    lines,
  }
}

const ctx = (text: string): Line => ({ kind: 'context', text })
const add = (text: string): Line => ({ kind: 'add', text })
const del = (text: string): Line => ({ kind: 'delete', text })

const NOW = new Date('2026-12-15T10:00:00.000Z')

const BASE = hunk('src/app.ts', 10, 10, [
  ctx('function main() {'),
  del('  run(1)'),
  add('  run(2)'),
  add('  log("done")'),
  ctx('}'),
])

function note(
  id: string,
  anchor: NonNullable<ReturnType<typeof anchorLines>>,
  body = `Fix ${id}`
): ReviewNote {
  return addNote([], { id, body, anchor, now: NOW })![0]!
}

function linesNote(
  id = 'n1',
  from = 2,
  to = 3,
  h: DiffHunk = BASE,
  mode: 'worktree' | 'staged' = 'worktree'
) {
  const anchor = anchorLines({
    mode,
    hunk: h,
    lines: numberHunkLines(h).slice(from, to + 1),
    revision: { headSha: 'a'.repeat(40) },
  })
  return note(id, anchor!)
}

describe('anchors', () => {
  test('numbers both sides and picks the new side unless only deletions are selected', () => {
    const lines = numberHunkLines(BASE)
    expect(lines.map((line) => [line.oldLine, line.newLine])).toEqual([
      [10, 10],
      [11, undefined],
      [undefined, 11],
      [undefined, 12],
      [12, 13],
    ])
    expect(rangeOfLines(lines.slice(2, 4))).toEqual({
      side: 'new',
      start: 11,
      end: 12,
    })
    expect(rangeOfLines(lines.slice(1, 2))).toEqual({
      side: 'old',
      start: 11,
      end: 11,
    })
    expect(rangeOfLines(lines.slice(1, 4))).toEqual({
      side: 'new',
      start: 11,
      end: 12,
    })
    expect(rangeLabel({ side: 'new', start: 11, end: 11 })).toBe('Line 11')
    expect(rangeLabel({ side: 'old', start: 11, end: 12 })).toBe('Lines 11–12 (removed)')
    expect(rangeLabel(undefined)).toBe('File')
  })

  test('captures path, revision and a bounded excerpt; refuses an oversized range', () => {
    const anchor = linesNote().anchor
    expect(anchor).toMatchObject({
      mode: 'worktree',
      path: 'src/app.ts',
      range: { side: 'new', start: 11, end: 12 },
      lineCount: 2,
    })
    expect(anchor.excerpt).toEqual(['+  run(2)', '+  log("done")'])
    expect(anchor.headSha).toBe('a'.repeat(40))
    const big = hunk(
      'big.ts',
      1,
      1,
      Array.from({ length: 201 }, (_, index) => add(`line ${index}`))
    )
    expect(
      anchorLines({ mode: 'worktree', hunk: big, lines: numberHunkLines(big) })
    ).toBeUndefined()
    const long = hunk('long.ts', 1, 1, [add('x'.repeat(500)), add('bell\u0007')])
    const excerpt = anchorLines({
      mode: 'worktree',
      hunk: long,
      lines: numberHunkLines(long),
    })!.excerpt
    expect(excerpt[0]!.length).toBe(200)
    expect(excerpt[1]).toBe('+bell�')
  })
})

describe('revalidation', () => {
  test('the same lines in the same place are current', () => {
    expect(revalidateNote(linesNote(), { worktree: [BASE], staged: [] })).toEqual({
      kind: 'current',
    })
  })

  test('an unread diff leaves the note unchecked', () => {
    expect(revalidateNote(linesNote(), {})).toEqual({ kind: 'unchecked' })
  })

  test('lines that moved re-anchor, and say where', () => {
    const moved = hunk('src/app.ts', 30, 34, BASE.lines)
    const state = revalidateNote(linesNote(), {
      worktree: [moved],
      staged: [],
    })
    expect(state.kind).toBe('reanchored')
    if (state.kind !== 'reanchored') return
    expect(state.anchor.range).toEqual({ side: 'new', start: 35, end: 36 })
    expect(noteStateLabel(state)).toBe('Moved to lines 35–36')
  })

  test('changed lines are stale and are never attached to other lines', () => {
    const edited = hunk('src/app.ts', 10, 10, [
      ctx('function main() {'),
      del('  run(1)'),
      add('  run(3)'),
      add('  log("done")'),
      ctx('}'),
    ])
    expect(revalidateNote(linesNote(), { worktree: [edited], staged: [] })).toEqual({
      kind: 'stale',
      why: 'lines_changed',
    })
  })

  test('the same lines in two places are ambiguous, so stale', () => {
    const twice = [hunk('src/app.ts', 10, 10, BASE.lines), hunk('src/app.ts', 50, 50, BASE.lines)]
    const anchored = linesNote('n1', 2, 3, hunk('src/app.ts', 90, 90, BASE.lines))
    expect(revalidateNote(anchored, { worktree: twice, staged: [] })).toEqual({
      kind: 'stale',
      why: 'ambiguous',
    })
  })

  test('a staged hunk moves its note to the staged diff, and back when unstaged', () => {
    const state = revalidateNote(linesNote(), { worktree: [], staged: [BASE] })
    expect(state).toMatchObject({
      kind: 'reanchored',
      why: 'mode',
      anchor: { mode: 'staged' },
    })
    expect(noteStateLabel(state)).toBe('Now in Staged')
    const staged = linesNote('n2', 2, 3, BASE, 'staged')
    expect(revalidateNote(staged, { worktree: [BASE], staged: [] })).toMatchObject({
      kind: 'reanchored',
      anchor: { mode: 'worktree' },
    })
  })

  test('a renamed file carries its notes to the new path', () => {
    const renamed = hunk('src/main.ts', 10, 10, BASE.lines, 'src/app.ts')
    const state = revalidateNote(linesNote(), {
      worktree: [renamed],
      staged: [],
    })
    expect(state).toMatchObject({
      kind: 'reanchored',
      why: 'renamed',
      anchor: { path: 'src/main.ts', oldPath: 'src/app.ts' },
    })
    expect(noteStateLabel(state)).toBe('Moved to src/main.ts')
  })

  test('a deleted file anchors on the removed side', () => {
    const deleted = hunk('src/old.ts', 1, 0, [del('export const a = 1'), del('export const b = 2')])
    const anchored = linesNote('n1', 0, 1, deleted)
    expect(anchored.anchor.range).toEqual({ side: 'old', start: 1, end: 2 })
    expect(revalidateNote(anchored, { worktree: [deleted], staged: [] })).toEqual({
      kind: 'current',
    })
  })

  test('a file that is no longer changed is stale; a partial page leaves it unchecked', () => {
    expect(revalidateNote(linesNote(), { worktree: [], staged: [] })).toEqual({
      kind: 'stale',
      why: 'file_gone',
    })
    expect(
      revalidateNote(linesNote(), {
        worktree: [],
        staged: [],
        partial: { worktree: true },
      })
    ).toEqual({ kind: 'unchecked' })
  })

  test('file notes follow the file', () => {
    const fileNote = note('f1', anchorFile({ mode: 'worktree', path: 'src/app.ts' }))
    expect(revalidateNote(fileNote, { worktree: [BASE], staged: [] })).toEqual({
      kind: 'current',
    })
    expect(revalidateNote(fileNote, { worktree: [], staged: [BASE] })).toMatchObject({
      kind: 'reanchored',
      why: 'mode',
    })
    expect(revalidateNote(fileNote, { worktree: [], staged: [] })).toEqual({
      kind: 'stale',
      why: 'file_gone',
    })
  })
})

describe('drafts', () => {
  test('add, edit and remove; edits bump the revision', () => {
    const first = linesNote()
    expect(
      addNote([first], {
        id: 'blank',
        body: '   ',
        anchor: first.anchor,
        now: NOW,
      })
    ).toBeUndefined()
    const full = Array.from({ length: REVIEW_NOTES_MAX }, (_, index) => ({
      ...first,
      id: `n${index}`,
    }))
    expect(addNote(full, { id: 'over', body: 'x', anchor: first.anchor, now: NOW })).toBeUndefined()
    const edited = editNote([first], 'n1', 'Use a constant', NOW)
    expect(edited[0]).toMatchObject({ body: 'Use a constant', revision: 2 })
    expect(editNote(edited, 'n1', 'Use a constant', NOW)[0]!.revision).toBe(2)
  })

  test('acknowledgement clears only the sent revisions; notes added or edited during the send stay', () => {
    const one = linesNote('n1')
    const two = linesNote('n2')
    const sent = [
      { id: 'n1', revision: 1 },
      { id: 'n2', revision: 1 },
    ]
    const during = [one, editNote([two], 'n2', 'Changed while sending', NOW)[0]!, linesNote('n3')]
    expect(acknowledgeNotes(during, sent).map((entry) => entry.id)).toEqual(['n2', 'n3'])
  })

  test('drafts survive a reload, drop damaged and expired entries, and tolerate blocked storage', () => {
    const map = new Map<string, string>()
    const storage = {
      getItem: (key: string) => map.get(key) ?? null,
      setItem: (key: string, value: string) => void map.set(key, value),
      removeItem: (key: string) => void map.delete(key),
    }
    const key = reviewNotesStorageKey(
      { accountId: 'a', workspaceId: 'w', runtimeNodeId: 'n' },
      'wt-1'
    )
    expect(key).toBe('adea.dev-review-notes.v1:a:w:n:wt-1')
    const kept = linesNote('n1')
    const old = {
      ...linesNote('n2'),
      updatedAt: new Date(NOW.getTime() - REVIEW_DRAFT_TTL_MS - 1).toISOString(),
    }
    expect(saveReviewNotes(storage, key, [kept, old])).toBe(true)
    const stored = JSON.parse(map.get(key)!) as { notes: unknown[] }
    stored.notes.push({ id: 'bad', body: 'x' })
    map.set(key, JSON.stringify(stored))
    expect(loadReviewNotes(storage, key, NOW)).toEqual([kept])
    const damaged = map.get(key)!
    expect(saveReviewNotes(storage, key, [])).toBe(true)
    expect(map.has(key)).toBe(false)
    // What did not read is kept beside the drafts that replaced it.
    expect(map.get(`${key}:quarantine:v1`)).toBe(damaged)
    map.set(key, '{not json')
    expect(loadReviewNotes(storage, key, NOW)).toEqual([])
    const blocked = {
      getItem: () => {
        throw new Error('blocked')
      },
      setItem: () => {
        throw new Error('blocked')
      },
      removeItem: () => undefined,
    }
    expect(loadReviewNotes(blocked, key, NOW)).toEqual([])
    expect(saveReviewNotes(blocked, key, [kept])).toBe(false)
  })
})

describe('target session', () => {
  const sessions = [
    {
      id: 's1',
      title: 'Fix login',
      generation: 2,
      state: 'active',
      worktreeId: 'wt-1',
    },
    {
      id: 's2',
      title: 'Refactor',
      generation: 1,
      state: 'ready',
      worktreeId: 'wt-1',
    },
    {
      id: 's3',
      title: 'Other tree',
      generation: 1,
      state: 'active',
      worktreeId: 'wt-2',
    },
    {
      id: 's4',
      title: 'Done',
      generation: 1,
      state: 'completed',
      worktreeId: 'wt-1',
    },
  ]

  test('the only live session on the worktree owns the review', () => {
    const targets = liveReviewTargets(sessions, 'wt-2')
    expect(resolveReviewTarget(targets)).toEqual({
      kind: 'resolved',
      by: 'identity',
      target: { runtimeSessionId: 's3', generation: 1, title: 'Other tree' },
    })
  })

  test('several sessions need an explicit choice; a stale choice resolves to nothing', () => {
    const targets = liveReviewTargets(sessions, 'wt-1')
    expect(targets.map((target) => target.runtimeSessionId)).toEqual(['s1', 's2'])
    expect(resolveReviewTarget(targets).kind).toBe('ambiguous')
    expect(resolveReviewTarget(targets, { runtimeSessionId: 's2', generation: 1 })).toMatchObject({
      kind: 'resolved',
      by: 'choice',
    })
    // The chosen session moved to a new generation: the choice no longer holds.
    expect(resolveReviewTarget(targets, { runtimeSessionId: 's1', generation: 1 }).kind).toBe(
      'ambiguous'
    )
    expect(resolveReviewTarget(liveReviewTargets(sessions, 'wt-9')).kind).toBe('none')
  })
})

function states(entries: Record<string, ReviewNoteState>) {
  return new Map(Object.entries(entries))
}

function snapshot(patch: Partial<FollowUpQueueSnapshot> = {}): FollowUpQueueSnapshot {
  return {
    schemaVersion: 1,
    runtimeSessionId: 's1',
    generation: 2,
    version: 1,
    delivery: 'ready',
    items: [],
    ...patch,
  }
}

describe('the message', () => {
  test('one actionable message with paths, sides and ranges; stale notes stay behind', () => {
    const one = linesNote('n1')
    const removed = linesNote('n2', 1, 1)
    const stale = linesNote('n3')
    const renamedAnchor = {
      ...one.anchor,
      path: 'src/main.ts',
      oldPath: 'src/app.ts',
    }
    const composed = composeReview({
      notes: [one, removed, stale, { ...linesNote('n4'), body: 'line one\r\nline two' }],
      states: states({
        n1: { kind: 'current' },
        n2: { kind: 'current' },
        n3: { kind: 'stale', why: 'lines_changed' },
        n4: { kind: 'reanchored', why: 'renamed', anchor: renamedAnchor },
      }),
      branch: 'feat/login',
      headSha: 'a'.repeat(40),
    })
    expect(composed.ok).toBe(true)
    if (!composed.ok) return
    expect(composed.sent).toEqual([
      { id: 'n1', revision: 1 },
      { id: 'n2', revision: 1 },
      { id: 'n4', revision: 1 },
    ])
    expect(composed.skipped).toBe(1)
    expect(composed.text).toContain('(branch feat/login, HEAD aaaaaaaaaaaa): 3 notes.')
    expect(composed.text).toContain('1. src/app.ts (lines 11–12, new side, working-tree diff)')
    expect(composed.text).toContain('2. src/app.ts (line 11, removed side, working-tree diff)')
    expect(composed.text).toContain(
      '3. src/main.ts (renamed from src/app.ts) (lines 11–12, new side, working-tree diff)'
    )
    expect(composed.text).toContain('   line one\n   line two')
    expect(composed.text).not.toContain('Fix n3')
    expect(composed.bytes).toBe(new TextEncoder().encode(composed.text).byteLength)
  })

  test('fits the limit by dropping excerpts, then refuses rather than cutting a note', () => {
    const notes = [linesNote('n1'), linesNote('n2')]
    const all = states({ n1: { kind: 'current' }, n2: { kind: 'current' } })
    const full = composeReview({ notes, states: all })
    expect(full.ok).toBe(true)
    if (!full.ok) return
    const trimmed = composeReview({
      notes,
      states: all,
      maxBytes: full.bytes - 10,
    })
    expect(trimmed).toMatchObject({ ok: true, excerptsDropped: 1 })
    expect(composeReview({ notes, states: all, maxBytes: 100 })).toEqual({
      ok: false,
      reason: 'too_long',
    })
    expect(composeReview({ notes, states: states({}) })).toEqual({
      ok: false,
      reason: 'empty',
    })
  })
})

const neverAnswers = () => new Promise<never>(() => undefined)

function port(overrides: Partial<FollowUpQueuePort>, calls: string[] = []): FollowUpQueuePort {
  return {
    read: async () => {
      calls.push('read')
      return snapshot()
    },
    enqueue: async (_identity, input) => {
      calls.push(`enqueue:${input.expectedVersion}`)
      return snapshot({
        version: 2,
        items: [{ id: input.messageId, text: input.text, bytes: 1, state: 'queued' }],
      })
    },
    remove: async () => snapshot(),
    deliver: async () => {
      calls.push('deliver')
      return snapshot({
        version: 4,
        lastDelivery: { messageId: 'review-1', status: 'accepted' },
      })
    },
    ...overrides,
  }
}

describe('sending through the follow-up queue', () => {
  const identity = { runtimeSessionId: 's1', generation: 2 }
  const send = (queue: FollowUpQueuePort) =>
    sendReview({
      port: queue,
      identity,
      text: 'Review',
      messageId: 'review-1',
      idempotencyKey: 'key-1',
    })

  // Omarchy device run (Dec 18): a Send review that never got an answer said nothing at all.
  test('a queue that never answers ends the send as not sent, with the reason', async () => {
    const outcome = await sendReview({
      port: port({ read: neverAnswers }),
      identity,
      text: 'Review',
      messageId: 'review-1',
      idempotencyKey: 'key-1',
      timeoutMs: 20,
    })
    expect(outcome).toEqual({
      kind: 'failed',
      code: 'timeout',
      message: 'The session did not answer in time.',
    })
    expect(reviewOutcomeText(outcome, 'Pi', 1)).toBe(
      'Review not sent to Pi: The session did not answer in time.'
    )
  })

  test('enqueues once and delivers when the agent is waiting', async () => {
    const calls: string[] = []
    expect(await send(port({}, calls))).toEqual({
      kind: 'delivered',
      messageId: 'review-1',
    })
    expect(calls).toEqual(['read', 'enqueue:1', 'deliver'])
  })

  test('a busy agent or earlier follow-ups leave the review queued, never delivered out of order', async () => {
    const busy = port({
      read: async () => snapshot({ delivery: 'busy' }),
      enqueue: async (_i, input) =>
        snapshot({
          delivery: 'busy',
          items: [{ id: input.messageId, text: '', bytes: 1, state: 'queued' }],
        }),
    })
    expect(await send(busy)).toEqual({
      kind: 'queued',
      messageId: 'review-1',
      why: 'busy',
    })
    const behind = port({
      enqueue: async (_i, input) =>
        snapshot({
          items: [
            { id: 'earlier', text: 'x', bytes: 1, state: 'queued' },
            { id: input.messageId, text: '', bytes: 1, state: 'queued' },
          ],
        }),
      deliver: async () => {
        throw new Error('must not deliver')
      },
    })
    expect(await send(behind)).toEqual({
      kind: 'queued',
      messageId: 'review-1',
      why: 'behind',
    })
  })

  test('a refused enqueue fails and names no other session', async () => {
    const refused = port({
      enqueue: async () => {
        throw Object.assign(new Error('The session moved to a new generation.'), {
          code: 'stale_generation',
        })
      },
    })
    expect(await send(refused)).toEqual({
      kind: 'failed',
      code: 'stale_generation',
      message: 'The session moved to a new generation.',
    })
  })

  test('an unknown enqueue outcome counts only if a fresh read lists the review', async () => {
    let reads = 0
    const lost = (listed: boolean) =>
      port({
        read: async () => {
          reads += 1
          return reads === 1 || !listed
            ? snapshot()
            : snapshot({
                delivery: 'busy',
                items: [{ id: 'review-1', text: '', bytes: 1, state: 'queued' }],
              })
        },
        enqueue: async () => {
          throw Object.assign(new Error('timed out'), { code: 'timeout' })
        },
      })
    expect(await send(lost(false))).toMatchObject({
      kind: 'failed',
      code: 'timeout',
    })
    reads = 0
    expect(await send(lost(true))).toEqual({
      kind: 'queued',
      messageId: 'review-1',
      why: 'busy',
    })
  })

  test('a failed hand-off after enqueue keeps it queued, and the words never claim the agent read it', async () => {
    const outcome = await send(
      port({
        deliver: async () => {
          throw new Error('transport closed')
        },
      })
    )
    expect(outcome).toEqual({
      kind: 'queued',
      messageId: 'review-1',
      why: 'deliver_failed',
    })
    expect(reviewOutcomeText(outcome, 'Fix login', 2)).toBe(
      'Queued 2 notes for Fix login, but it was not handed over. Send it from the session’s follow-ups.'
    )
    expect(reviewOutcomeText({ kind: 'delivered', messageId: 'x' }, 'Fix login', 1)).toBe(
      'Sent 1 note to Fix login.'
    )
  })
})
