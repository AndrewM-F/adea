// Deterministic bounds for the Source Control pane's derived views: changed-file
// projection reuse across status refreshes, one-pass side selection, and
// parsed-once History formatting.
import { describe, expect, test } from 'bun:test'

import type { GitStatus } from '@adea-ai/types/dev-runtime'
import { changeEntries, listCheckState } from '../src/source-control/source-control-model'
import {
  authorInitial,
  authorTone,
  compactAge,
  createStatusProjector,
  historyCommitAge,
  historyCommitView,
  historyCommitViews,
  statusPathSide,
  type HistoryCommit,
  type StatusProjectionStats,
} from '../src/source-control/source-control-pane-view'

type Entry = GitStatus['entries'][number]
const rootIdentity = { mtimeNs: '1', size: '1' }

function entry(relativePath: string, staged: string, unstaged: string, untracked = false): Entry {
  return {
    path: { worktreeId: 'wt-a', rootIdentity, relativePath },
    staged,
    unstaged,
    untracked,
  } as Entry
}

function fixtureEntries(count: number): Entry[] {
  return Array.from({ length: count }, (_, index) => {
    const path = `dir-${index % 40}/sub-${index % 7}/file-${index}.txt`
    if (index % 37 === 0) return entry(path, 'U', 'U')
    if (index % 11 === 0) return entry(path, '?', '?', true)
    if (index % 5 === 0) return entry(path, 'M', '.')
    if (index % 3 === 0) return entry(path, 'M', 'M')
    return entry(path, '.', 'M')
  })
}

function stats(): StatusProjectionStats {
  return {
    projections: 0,
    unchangedReuses: 0,
    fullDerivations: 0,
    entriesScanned: 0,
    entriesClassified: 0,
    rowsAllocated: 0,
    rowsReused: 0,
    rowIndexScans: 0,
    untrackedScans: 0,
    rowsScanned: 0,
  }
}

describe('the changed-file projection', () => {
  test('matches changeEntries, listCheckState, row order and path lookups', () => {
    const entries = [
      entry('src/b.ts', '.', 'M'),
      entry('src/conflict.ts', 'U', 'U'),
      entry('src/staged.ts', 'M', '.'),
      entry('src/both.ts', 'M', 'M'),
      entry('src/new.ts', '?', '?', true),
      entry('src/clean.ts', '.', '.'),
      entry('src/remove.ts', 'D', '.'),
      entry('src/untracked-again.ts', 'D', '.'),
      entry('src/untracked-again.ts', '?', '?', true),
      entry('src/rename.ts', 'AA', 'AA'),
    ]
    const status = { entries }
    const projector = createStatusProjector()
    const projection = projector.project(status)
    const expected = changeEntries(status)
    expect(projection.rows).toEqual(expected)
    expect(projection.count).toBe(expected.length)
    expect(projection.check).toBe(listCheckState(expected))
    expect(projection.stagedCount).toBe(expected.filter((row) => row.check !== 'unchecked').length)
    for (const row of expected) {
      expect(projection.rowIndex(row.path)).toBe(
        expected.findIndex((item) => item.path === row.path)
      )
      expect(projection.hasUntracked(row.path)).toBe(
        expected.some((item) => item.path === row.path && item.untracked)
      )
    }
    expect(projection.rowIndex('missing.ts')).toBe(-1)
    expect(projection.hasUntracked('missing.ts')).toBe(false)
    // Conflicts lead, then other paths in status order; the second untracked
    // row of one path stays its own keyed row.
    expect(projection.rows.map((row) => row.code)).toEqual(expected.map((item) => item.code))
    expect(projection.rows.filter((row) => row.path === 'src/untracked-again.ts')).toHaveLength(2)
  })

  test('reuses the projection on an unchanged refresh and only allocates changed rows', () => {
    const entries = fixtureEntries(2_000)
    const counts = stats()
    const projector = createStatusProjector(counts)
    const first = { entries }
    const initial = projector.project(first)
    const initialCount = changeEntries(first).length

    expect(initial.rows).toHaveLength(initialCount)
    expect(counts.fullDerivations).toBe(1)
    expect(counts.entriesScanned).toBe(entries.length)
    expect(counts.entriesClassified).toBe(entries.length)
    expect(counts.rowsAllocated).toBe(initialCount)

    // keepStatusEntries hands back the same entry objects in a new array.
    const refreshed = projector.project({ entries: [...entries] })
    expect(refreshed).toBe(initial)
    expect(counts.unchangedReuses).toBe(1)
    expect(counts.fullDerivations).toBe(1)
    expect(counts.entriesScanned).toBe(entries.length)
    expect(counts.entriesClassified).toBe(entries.length)
    expect(counts.rowsAllocated).toBe(initialCount)

    // One file changes: its entry is a new object; every other entry stays
    // cached and every unchanged row keeps its object identity.
    let changedIndex = 1
    while (entries[changedIndex]!.staged !== '.') changedIndex += 1
    const nextEntries = [...entries]
    nextEntries[changedIndex] = entry(entries[changedIndex]!.path.relativePath, 'M', '.')
    const nextStatus = { entries: nextEntries }
    const next = projector.project(nextStatus)
    expect(next).not.toBe(initial)
    expect(next.rows).toEqual(changeEntries(nextStatus))
    expect(next.rows).toHaveLength(initialCount)
    expect(counts.fullDerivations).toBe(2)
    expect(counts.entriesScanned).toBe(entries.length * 2)
    expect(counts.entriesClassified).toBe(entries.length + 1)
    expect(counts.rowsAllocated).toBe(initialCount + 1)
    expect(counts.rowsReused).toBe(initialCount - 1)
    // Unchanged rows are the exact same objects, with only the changed path replaced.
    const changedPath = nextEntries[changedIndex]!.path.relativePath
    const beforeRows = new Map(initial.rows.map((row) => [row.path, row]))
    for (const row of next.rows) {
      if (row.path === changedPath) expect(row).not.toBe(beforeRows.get(row.path))
      else expect(row).toBe(beforeRows.get(row.path))
    }

    // Path and untracked lookups scan lazily at most once per projection.
    const beforeScans = counts.rowsScanned
    expect(next.rowIndex(changedPath)).toBe(next.rows.findIndex((row) => row.path === changedPath))
    expect(next.rowIndex(changedPath)).toBe(next.rows.findIndex((row) => row.path === changedPath))
    expect(counts.rowIndexScans).toBe(1)
    expect(counts.rowsScanned).toBe(beforeScans + next.rows.length)
    expect(next.hasUntracked(changedPath)).toBe(false)
    expect(next.hasUntracked(changedPath)).toBe(false)
    expect(counts.untrackedScans).toBe(1)

    projector.reset()
    const afterReset = projector.project(nextStatus)
    expect(afterReset).not.toBe(next)
    expect(afterReset.rows).toEqual(next.rows)
    expect(counts.entriesClassified).toBe(entries.length + 1 + entries.length)
  })

  test('preserves conflict ordering when a previously conflicted path resolves', () => {
    const entries = [entry('a.ts', '.', 'M'), entry('b.ts', 'U', 'U'), entry('c.ts', '.', 'M')]
    const projector = createStatusProjector()
    expect(projector.project({ entries }).rows.map((row) => row.path)).toEqual([
      'b.ts',
      'a.ts',
      'c.ts',
    ])
    const resolved = { entries: [entries[0]!, entry('b.ts', 'M', '.'), entries[2]!] }
    const next = projector.project(resolved)
    expect(next.rows).toEqual(changeEntries(resolved))
    expect(next.rows.map((row) => row.path)).toEqual(['a.ts', 'b.ts', 'c.ts'])
  })
})

function legacySideWithChanges(
  entries: readonly Entry[],
  path: string,
  wanted: 'worktree' | 'staged'
): 'worktree' | 'staged' {
  const sides = entries
    .filter((candidate) => candidate.path.relativePath === path)
    .flatMap((candidate) => [
      ...(candidate.untracked || candidate.unstaged !== '.' ? (['worktree'] as const) : []),
      ...(!candidate.untracked && candidate.staged !== '.' ? (['staged'] as const) : []),
    ])
  return sides.includes(wanted) ? wanted : (sides[0] ?? wanted)
}

describe('the diff side lookup', () => {
  test('matches the former filter/flatMap result in one pass, duplicate paths included', () => {
    const entries = [
      entry('both.ts', 'M', 'M'),
      entry('staged.ts', 'M', '.'),
      entry('worktree.ts', '.', 'M'),
      entry('new.ts', '?', '?', true),
      entry('conflict.ts', 'U', 'U'),
      entry('dup.ts', 'D', '.'),
      entry('dup.ts', '?', '?', true),
      entry('none.ts', '.', '.'),
    ]
    for (const item of [...entries, entry('missing.ts', '.', '.')]) {
      for (const wanted of ['worktree', 'staged'] as const) {
        const found = statusPathSide(entries, item.path.relativePath, wanted)
        expect(found.side).toBe(legacySideWithChanges(entries, item.path.relativePath, wanted))
        expect(found.listed).toBe(
          entries.some((candidate) => candidate.path.relativePath === item.path.relativePath)
        )
      }
    }
    const large = fixtureEntries(2_000)
    const target = large[1_234]!.path.relativePath
    for (const wanted of ['worktree', 'staged'] as const) {
      expect(statusPathSide(large, target, wanted).side).toBe(
        legacySideWithChanges(large, target, wanted)
      )
    }
  })
})

const docAuthors = ['A. Mahoney-Fernandes', 'Dana', 'octocat', '李 小龙', '']
const docNow = Date.parse('2026-12-01T12:00:00.000Z')

function referenceWhen(iso: string | undefined): string {
  const at = iso
  if (at === undefined || Number.isNaN(Date.parse(at))) return ''
  return new Date(at).toLocaleString('en-US', {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  })
}

function referenceDetails(commit: HistoryCommit, when: string): string {
  const short = commit.sha.slice(0, 7)
  return [commit.subject, [commit.authorName, when, short].filter(Boolean).join(' · ')]
    .filter(Boolean)
    .join('\n')
}

function fixtureCommits(count: number): HistoryCommit[] {
  return Array.from({ length: count }, (_, index) => ({
    sha: (index + 1).toString(16).padStart(40, 'a'),
    parents: index % 7 === 0 ? ['p1', 'p2'] : ['p1'],
    authorName: docAuthors[index % docAuthors.length]!,
    authoredAt: new Date(docNow - index * 37 * 60_000).toISOString(),
    subject: index % 13 === 0 ? '' : `Subject ${index}`,
  }))
}

describe('the History row view', () => {
  test('matches the former per-row formatting for valid and missing dates', () => {
    const commits: HistoryCommit[] = [
      ...fixtureCommits(60),
      {
        sha: 'deadbeef'.repeat(5),
        authorName: 'No Date',
        subject: 'Missing date',
      },
      {
        sha: 'cafebabe'.repeat(5),
        authorName: 'Bad Date',
        authoredAt: 'not-a-date',
        subject: 'Invalid date',
      },
    ]
    for (const [index, commit] of commits.entries()) {
      const view = historyCommitView(commit)
      const when = referenceWhen(commit.authoredAt)
      expect(view.when).toBe(when)
      expect(view.short).toBe(commit.sha.slice(0, 7))
      expect(view.merge).toBe((commit.parents?.length ?? 0) > 1)
      expect(view.initial).toBe(authorInitial(commit.authorName))
      expect(view.tone).toBe(authorTone(commit.authorName))
      expect(view.details).toBe(referenceDetails(commit, when))
      const now = docNow + index * 1_000
      expect(historyCommitAge(view, now)).toBe(compactAge(commit.authoredAt, now))
    }
  })

  test('formats each commit date once for 200 commits and only re-ages on read-time moves', () => {
    const commits = fixtureCommits(200)
    let parsed = 0
    let localeString = 0
    let localeDate = 0
    const format = {
      parse: (iso: string) => {
        parsed += 1
        return Date.parse(iso)
      },
      localeString: (ms: number) => {
        localeString += 1
        return new Date(ms).toLocaleString('en-US', {
          month: 'short',
          day: 'numeric',
          hour: 'numeric',
          minute: '2-digit',
        })
      },
      localeDate: (ms: number) => {
        localeDate += 1
        return new Date(ms).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
      },
    }
    const views = historyCommitViews(commits, format)
    expect(views).toHaveLength(200)
    expect(parsed).toBeLessThanOrEqual(200)
    expect(localeString).toBeLessThanOrEqual(200)
    expect(localeDate).toBe(0)
    const afterViews = { parsed, localeString, localeDate }
    for (const view of views) historyCommitAge(view, docNow + 60_000, format)
    expect(parsed).toBe(afterViews.parsed)
    expect(localeString).toBe(afterViews.localeString)
    expect(localeDate).toBe(afterViews.localeDate)
  })

  test('compactAge covers every age bucket', () => {
    const now = docNow
    const iso = (minutesAgo: number) => new Date(now - minutesAgo * 60_000).toISOString()
    expect(compactAge(iso(0), now)).toBe('now')
    expect(compactAge(iso(5), now)).toBe('5m')
    expect(compactAge(iso(180), now)).toBe('3h')
    expect(compactAge(iso(60 * 24 * 3), now)).toBe('3d')
    expect(compactAge(iso(60 * 24 * 21), now)).toBe('3w')
    expect(compactAge(iso(60 * 24 * 100), now)).toBe(
      new Date(now - 100 * 24 * 60 * 60_000).toLocaleDateString('en-US', {
        month: 'short',
        day: 'numeric',
      })
    )
    expect(compactAge(undefined, now)).toBe('')
    expect(compactAge('bad', now)).toBe('')
  })
})
