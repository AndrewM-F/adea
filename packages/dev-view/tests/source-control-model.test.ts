/*
 * Source control model tests (#399): status bucket grouping with conflicts,
 * branch labels, and the bounded plain-text diff renderer.
 */
import { describe, expect, test } from 'bun:test'

import type { DiffHunk, GitStatus } from '@adea-ai/types/dev-runtime'

import { checkStateLabel, describeError, sentenceCase } from '../src/source-control/remote-model'
import {
  keepStatusEntries,
  branchLabel,
  changeEntries,
  changeLabel,
  commitHint,
  groupStatus,
  listCheckState,
  moveChangeFocus,
  hunkHeader,
  renderUnifiedDiff,
  sameDiffHunks,
  sameDiffLines,
  splitFileHunks,
  statusLabel,
} from '../src/source-control/source-control-model'

function entry(relativePath: string, staged: string, unstaged: string, untracked = false) {
  return {
    path: {
      worktreeId: 'wt',
      rootIdentity: { mtimeNs: '1', size: '1' },
      relativePath,
    },
    staged,
    unstaged,
    untracked,
  }
}

function trackedLines(count: number, changedAt = -1) {
  let reads = 0
  const lines = Array.from({ length: count }, (_, index) => ({
    kind: 'context' as const,
    get text() {
      reads += 1
      return index === changedAt ? 'changed' : `line-${index}`
    },
  }))
  return { lines, reads: () => reads }
}

function hunkOf(relativePath: string, oldStart: number): DiffHunk {
  return {
    path: {
      worktreeId: 'wt',
      rootIdentity: { mtimeNs: '1', size: '1' },
      relativePath,
    },
    oldStart,
    oldLines: 1,
    newStart: oldStart,
    newLines: 2,
    lines: [{ kind: 'context', text: 'x' }],
  }
}

const BASE: GitStatus = {
  worktreeId: 'wt',
  indexSha: '0'.repeat(64),
  entries: [],
  observedAt: '2026-01-01T00:00:00.000Z',
}

describe('source control model', () => {
  test('groups staged, unstaged, untracked, and conflicted entries', () => {
    const grouped = groupStatus({
      ...BASE,
      entries: [
        entry('staged-only.ts', 'M', '.'),
        entry('both.ts', 'M', 'M'),
        entry('unstaged-only.ts', '.', 'D'),
        entry('new.ts', '?', '?', true),
        entry('conflict1.ts', 'U', 'U'),
        entry('conflict2.ts', 'A', 'A'),
      ],
    })
    expect(grouped.staged.map((e) => e.path.relativePath)).toEqual(['staged-only.ts', 'both.ts'])
    expect(grouped.unstaged.map((e) => e.path.relativePath)).toEqual([
      'both.ts',
      'unstaged-only.ts',
    ])
    expect(grouped.untracked.map((e) => e.path.relativePath)).toEqual(['new.ts'])
    expect(grouped.conflicted.map((e) => e.path.relativePath)).toEqual([
      'conflict1.ts',
      'conflict2.ts',
    ])
  })

  test('the Changes list shows each path once with its stage state', () => {
    const rows = changeEntries({
      entries: [
        entry('src/staged.ts', 'A', '.'),
        entry('src/deep/both.ts', 'M', 'M'),
        entry('edited.ts', '.', 'D'),
        entry('new.ts', '.', '.', true),
        entry('clash.ts', 'U', 'U'),
        entry('clean.ts', '.', '.'),
      ],
    })
    // Conflicts lead; a clean entry is no row.
    expect(rows.map((row) => row.path)).toEqual([
      'clash.ts',
      'src/staged.ts',
      'src/deep/both.ts',
      'edited.ts',
      'new.ts',
    ])
    const byPath = new Map(rows.map((row) => [row.path, row]))
    expect(byPath.get('src/staged.ts')).toMatchObject({
      name: 'staged.ts',
      directory: 'src',
      code: 'A',
      check: 'checked',
      diffMode: 'staged',
      discardable: false,
    })
    // Staged with later edits on top: half-checked, and the row shows the worktree side.
    expect(byPath.get('src/deep/both.ts')).toMatchObject({
      name: 'both.ts',
      directory: 'src/deep',
      code: 'M',
      check: 'indeterminate',
      diffMode: 'worktree',
      discardable: true,
    })
    expect(byPath.get('edited.ts')).toMatchObject({
      directory: '',
      code: 'D',
      check: 'unchecked',
      discardable: true,
    })
    expect(byPath.get('new.ts')).toMatchObject({
      code: 'U',
      check: 'unchecked',
      discardable: false,
    })
    expect(byPath.get('clash.ts')).toMatchObject({
      code: '!',
      conflicted: true,
      check: 'unchecked',
      discardable: false,
    })
    expect(rows.map(changeLabel)).toEqual(['conflict', 'added', 'modified', 'deleted', 'untracked'])
  })

  test('the list stage box follows its rows', () => {
    expect(listCheckState([])).toBe('unchecked')
    expect(listCheckState(changeEntries({ entries: [entry('a.ts', 'M', '.')] }))).toBe('checked')
    expect(
      listCheckState(changeEntries({ entries: [entry('a.ts', 'M', '.'), entry('b.ts', '.', 'M')] }))
    ).toBe('indeterminate')
    expect(listCheckState(changeEntries({ entries: [entry('a.ts', 'M', 'M')] }))).toBe(
      'indeterminate'
    )
    expect(listCheckState(changeEntries({ entries: [entry('b.ts', '.', 'M')] }))).toBe('unchecked')
  })

  test('list keys stop at the first and last row', () => {
    expect(moveChangeFocus(3, 0, -1)).toBe(0)
    expect(moveChangeFocus(3, 0, 1)).toBe(1)
    expect(moveChangeFocus(3, 2, 1)).toBe(2)
    expect(moveChangeFocus(0, 0, 1)).toBe(-1)
  })

  test('the Commit hint says what a press commits or why it cannot', () => {
    expect(commitHint(0, true, '⌘↩')).toBe('Stage changes to commit')
    expect(commitHint(2, false, '⌘↩')).toBe('Enter a commit message')
    expect(commitHint(1, true, '⌘↩')).toBe('Commit 1 staged file (⌘↩)')
    expect(commitHint(2, true, 'Ctrl+Enter')).toBe('Commit 2 staged files (Ctrl+Enter)')
    // Its shortcut turned off.
    expect(commitHint(2, true, '')).toBe('Commit 2 staged files')
    expect(commitHint(500, true, '⌘↩', true)).toBe('Commit 500+ staged files (⌘↩)')
  })

  test('pane notices and check states read as words', () => {
    expect(sentenceCase('  the worktree is dirty')).toBe('The worktree is dirty')
    expect(sentenceCase('')).toBe('')
    expect(checkStateLabel({ status: 'in_progress' })).toBe('Running')
    expect(checkStateLabel({ status: 'queued' })).toBe('Queued')
    expect(checkStateLabel({ status: 'completed', conclusion: 'timed_out' })).toBe('Timed out')
    expect(checkStateLabel({ status: 'completed' })).toBe('Completed')
  })

  test('labels codes and branches', () => {
    expect(statusLabel('M')).toBe('modified')
    expect(statusLabel('.')).toBe('clean')
    expect(statusLabel('U')).toBe('conflict')
    expect(branchLabel({ headRef: 'main', headSha: undefined })).toBe('main')
    expect(branchLabel({ headRef: undefined, headSha: 'abc1234def4567890' })).toBe(
      'detached HEAD @ abc1234'
    )
  })

  test('renderUnifiedDiff bounds output with an explicit truncation budget', () => {
    const hunk: DiffHunk = {
      path: { worktreeId: 'wt', rootIdentity: { mtimeNs: '1', size: '1' }, relativePath: 'a.ts' },
      oldStart: 1,
      oldLines: 2,
      newStart: 1,
      newLines: 2,
      lines: [
        { kind: 'context', text: 'keep' },
        { kind: 'delete', text: 'old' },
        { kind: 'add', text: 'new' },
      ],
    }
    const rendered = renderUnifiedDiff([hunk])
    expect(rendered.length).toBe(4)
    expect(rendered[0]?.kind).toBe('meta')
    expect(rendered[2]?.text).toBe('-old')
    // Budget of 2 lines: the header plus one line, never an unbounded dump.
    expect(renderUnifiedDiff([hunk], 2).length).toBe(2)
  })

  test('splitFileHunks groups the diff page into per-file hunk lists in order', () => {
    const groups = splitFileHunks([
      hunkOf('a.ts', 1),
      hunkOf('a.ts', 10),
      hunkOf('b.ts', 4),
      hunkOf('a.ts', 20),
    ])
    expect(groups.map((group) => group.path)).toEqual(['a.ts', 'b.ts'])
    expect(groups[0]?.hunks.map((hunk) => hunk.oldStart)).toEqual([1, 10, 20])
    expect(groups[1]?.hunks.map((hunk) => hunk.oldStart)).toEqual([4])
    expect(splitFileHunks([])).toEqual([])
  })

  test('sameDiffHunks compares every structural field without serializing', () => {
    const base: DiffHunk = {
      path: {
        worktreeId: 'wt',
        rootIdentity: { mtimeNs: '1', size: '1', contentSha256: 'abc' },
        relativePath: 'src/a.ts',
      },
      oldPath: {
        worktreeId: 'wt',
        rootIdentity: { mtimeNs: '1', size: '1', contentSha256: 'abc' },
        relativePath: 'src/old.ts',
      },
      oldStart: 2,
      oldLines: 1,
      newStart: 2,
      newLines: 2,
      lines: [
        { kind: 'context', text: 'keep' },
        { kind: 'add', text: 'new' },
      ],
    }
    const copy = (): DiffHunk => JSON.parse(JSON.stringify(base)) as DiffHunk
    expect(sameDiffHunks([base], [copy()])).toBe(true)
    expect(sameDiffHunks([], [])).toBe(true)
    expect(sameDiffHunks([base], [base])).toBe(true)
    expect(sameDiffHunks([base], [])).toBe(false)
    expect(sameDiffHunks([base], [{ ...copy(), oldStart: 3 }])).toBe(false)
    expect(sameDiffHunks([base], [{ ...copy(), oldPath: undefined }])).toBe(false)
    expect(
      sameDiffHunks([base], [{ ...copy(), path: { ...base.path, relativePath: 'src/b.ts' } }])
    ).toBe(false)
    expect(
      sameDiffHunks(
        [base],
        [
          {
            ...copy(),
            path: {
              ...base.path,
              rootIdentity: { ...base.path.rootIdentity, mtimeNs: '2' },
            },
          },
        ]
      )
    ).toBe(false)
    expect(
      sameDiffHunks(
        [base],
        [{ ...copy(), lines: [base.lines[0]!, { kind: 'add', text: 'different' }] }]
      )
    ).toBe(false)
    expect(
      sameDiffHunks(
        [base],
        [{ ...copy(), lines: [base.lines[0]!, { kind: 'delete', text: 'new' }] }]
      )
    ).toBe(false)
  })

  test('diff equality never calls JSON serialization and reads each line at most once', () => {
    let serialized = 0
    const withToJSON = <T extends object>(value: T): T => ({
      ...value,
      toJSON() {
        serialized += 1
        return value
      },
    })
    const make = () => {
      const path = withToJSON({
        worktreeId: 'wt',
        rootIdentity: withToJSON({ mtimeNs: '1', size: '1' }),
        relativePath: 'src/a.ts',
      })
      return withToJSON({
        path,
        oldStart: 1,
        oldLines: 1,
        newStart: 1,
        newLines: 1,
        lines: [
          withToJSON({ kind: 'context' as const, text: 'keep' }),
          withToJSON({ kind: 'add' as const, text: 'new' }),
        ],
      }) as unknown as DiffHunk
    }
    const left = make()
    const right = make()
    expect(sameDiffHunks([left], [right])).toBe(true)
    expect(sameDiffLines(left.lines, right.lines)).toBe(true)
    expect(serialized).toBe(0)

    const equalLeft = trackedLines(1_000)
    const equalRight = trackedLines(1_000)
    expect(sameDiffLines(equalLeft.lines, equalRight.lines)).toBe(true)
    expect(equalLeft.reads()).toBe(1_000)
    expect(equalRight.reads()).toBe(1_000)
    const changedLeft = trackedLines(1_000)
    const changedRight = trackedLines(1_000, 400)
    expect(sameDiffLines(changedLeft.lines, changedRight.lines)).toBe(false)
    // Stops at the first differing line instead of scanning (or serializing) the rest.
    expect(changedLeft.reads()).toBe(401)
    expect(changedRight.reads()).toBe(401)
    const earlyLines = trackedLines(1_000)
    const changedRange: DiffHunk = {
      ...left,
      oldStart: 2,
      lines: earlyLines.lines as DiffHunk['lines'],
    }
    expect(sameDiffHunks([left], [changedRange])).toBe(false)
    expect(earlyLines.reads()).toBe(0)
  })

  test('hunkHeader derives the @@ header from the structural ranges', () => {
    expect(
      hunkHeader({
        path: {
          worktreeId: 'wt',
          rootIdentity: { mtimeNs: '1', size: '1' },
          relativePath: 'src/a.ts',
        },
        oldStart: 3,
        oldLines: 0,
        newStart: 4,
        newLines: 2,
        lines: [],
      })
    ).toBe('@@ -3,0 +4,2 @@ src/a.ts')
  })
})

function statusPath(relativePath: string) {
  return { worktreeId: 'wt', rootIdentity: { mtimeNs: '1', size: '1' }, relativePath }
}

function statusRead(...entries: [string, string, string][]): Pick<GitStatus, 'entries'> {
  return {
    entries: entries.map(([relativePath, staged, unstaged]) => ({
      path: statusPath(relativePath),
      staged,
      unstaged,
      untracked: false,
    })),
  }
}

describe('keepStatusEntries', () => {
  test('a re-read keeps unchanged entries and replaces changed ones', () => {
    const first = statusRead(['a.ts', '.', 'M'], ['b.ts', 'M', '.'])
    const second = keepStatusEntries(
      first,
      statusRead(['a.ts', '.', 'M'], ['b.ts', 'M', 'M'], ['c.ts', 'A', '.'])
    )
    expect(second.entries[0]).toBe(first.entries[0]!)
    expect(second.entries[1]).not.toBe(first.entries[1]!)
    expect(second.entries[1]!.unstaged).toBe('M')
    expect(second.entries.map((item) => item.path.relativePath)).toEqual(['a.ts', 'b.ts', 'c.ts'])
  })

  test('a read with nothing in common is returned as is', () => {
    const next = statusRead(['z.ts', '.', 'M'])
    expect(keepStatusEntries(statusRead(['a.ts', '.', 'M']), next)).toBe(next)
    expect(keepStatusEntries(undefined, next)).toBe(next)
  })
})

const reply = (code: string, message: string) => ({ ok: false, error: { code, message } })

describe('describeError', () => {
  test('says in plain words that git is busy, or that the remote moved on', () => {
    expect(
      describeError(
        reply(
          'invalid_state',
          "fatal: Unable to create '/repo/.git/index.lock': File exists.\n\nAnother git process"
        )
      )
    ).toBe('Another git command is running here. Try again when it is done.')
    expect(
      describeError(
        reply('remote_changed', 'To /remote.git\n ! [rejected] main -> main (fetch first)'),
        'git'
      )
    ).toBe('The remote branch has commits this one does not. Pull them first, then push again.')
    expect(
      describeError(
        reply(
          'branch_protected',
          'remote: error: GH006: Protected branch update failed\nTo https://github.com/a/b.git'
        )
      )
    ).toBe(
      'This branch is protected on the remote. Push another branch and ask for it to be merged.'
    )
    expect(
      describeError(reply('auth_required', 'fatal: Authentication failed for https://h/a.git'))
    ).toBe(
      'The remote did not accept this machine’s sign-in. Sign in to it with Git, then try again.'
    )
    expect(
      describeError(reply('remote_unavailable', 'fatal: Could not resolve host: example.com'))
    ).toBe('Git could not reach the remote: Could not resolve host: example.com')
    expect(
      describeError(
        reply('remote_changed', 'To /remote.git\n ! [remote rejected] main -> main (hook declined)')
      )
    ).toBe('The remote refused this push. Its rules may not allow it.')
    expect(describeError(reply('invalid_state', 'the worktree is dirty'))).toBe(
      'the worktree is dirty'
    )
  })
})
