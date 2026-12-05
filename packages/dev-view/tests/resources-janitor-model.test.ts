import { describe, expect, test } from 'bun:test'

import type { JanitorItem } from '@adea-ai/types/dev-runtime'

import {
  janitorAgeLabel,
  janitorDisposalLabel,
  janitorFolderDraft,
  janitorItemTitle,
  janitorMeasureIds,
  janitorQuickItems,
  janitorQuickMeasureWindows,
  janitorQuickSummary,
  janitorSections,
  janitorSelectionSummary,
  JANITOR_DISPOSAL_LABELS,
  janitorWorktreeIsClean,
  janitorWorktreeWarnings,
  JANITOR_MEASURE_WINDOW,
  JANITOR_SECTION_ORDER,
  JANITOR_SECTION_TITLES,
} from '../src/resources/janitor-view-model'

const item = (
  overrides: Partial<JanitorItem> & Pick<JanitorItem, 'id' | 'section'>
): JanitorItem => ({
  label: overrides.id,
  pathLabel: `~/junk/${overrides.id}`,
  state: 'measured',
  disposal: 'trash',
  observedAt: '2026-10-06T09:20:00.000Z',
  ...overrides,
})

describe('janitor view model', () => {
  test('sections group in display order and skip empty ones', () => {
    const sections = janitorSections([
      item({ id: 'a', section: 'trash', bytes: '10' }),
      item({ id: 'b', section: 'derived_data', bytes: '5' }),
      item({ id: 'c', section: 'derived_data', bytes: '7' }),
      item({ id: 'd', section: 'worktree' as JanitorItem['section'], bytes: '1' }),
    ])
    expect(sections.map((section) => section.id)).toEqual(['worktree', 'derived_data', 'trash'])
    expect(sections[1]?.totalBytes).toBe(12)
    expect(sections[0]?.title).toBe('Git worktrees')
  })

  test('a section with any unmeasured item has no total, never a partial one', () => {
    const sections = janitorSections([
      item({ id: 'a', section: 'cache', bytes: '5' }),
      item({ id: 'b', section: 'cache', state: 'discovered' }),
    ])
    expect(sections[0]?.totalBytes).toBeUndefined()
    expect(sections[0]?.items).toHaveLength(2)
  })

  test('the selection summary names the count, the total, and permanence', () => {
    const trashOnly = janitorSelectionSummary([
      item({ id: 'a', section: 'derived_data', bytes: '100' }),
      item({ id: 'b', section: 'cache', bytes: '23' }),
    ])
    expect(trashOnly).toEqual({ count: 2, totalBytes: 123, permanent: false })
    const withEmpty = janitorSelectionSummary([
      item({ id: 't', section: 'trash', disposal: 'trash_empty', bytes: '4' }),
    ])
    expect(withEmpty.permanent).toBe(true)
    const unmeasured = janitorSelectionSummary([item({ id: 'u', section: 'cache' })])
    expect(unmeasured.totalBytes).toBeUndefined()
    expect(unmeasured.count).toBe(1)
  })

  test('the measure window asks only for undiscovered or stale items, bounded', () => {
    const items = Array.from({ length: JANITOR_MEASURE_WINDOW + 10 }, (_, index) =>
      item({ id: `jn-${index}`, section: 'cache', state: 'discovered' })
    )
    const withMeasured = [
      item({ id: 'stale', section: 'cache', state: 'stale' }),
      item({ id: 'done', section: 'cache', state: 'measured' }),
      ...items,
    ]
    const ids = janitorMeasureIds(withMeasured)
    expect(ids).toHaveLength(JANITOR_MEASURE_WINDOW)
    expect(ids).not.toContain('done')
    expect(ids[0]).toBe('stale')
  })

  test('every disposal and section has a display label', () => {
    for (const section of JANITOR_SECTION_ORDER) {
      expect(JANITOR_SECTION_TITLES[section]).toBeTruthy()
    }
    for (const disposal of Object.keys(JANITOR_DISPOSAL_LABELS)) {
      expect(JANITOR_DISPOSAL_LABELS[disposal as JanitorItem['disposal']]).toBeTruthy()
    }
  })

  test('a worktree reads repository · branch and states that Git forgets it too', () => {
    const worktree = item({
      id: 'w',
      section: 'worktree',
      label: 'feature/a',
      worktree: { registered: false, repoLabel: 'proj-a' },
    })
    expect(janitorItemTitle(worktree)).toBe('proj-a · feature/a')
    expect(janitorDisposalLabel(worktree)).toBe('Moves to Trash and unregisters from Git')
    expect(janitorDisposalLabel(item({ id: 'c', section: 'cache' }))).toBe('Moves to Trash')
  })

  test('warnings name uncommitted work and unpushed commits, never infer from absence', () => {
    const base = { id: 'w', section: 'worktree' as const }
    const unread = item({ ...base, worktree: { registered: false } })
    expect(janitorWorktreeWarnings(unread)).toEqual([])
    expect(janitorWorktreeIsClean(unread)).toBe(false)

    const risky = item({
      ...base,
      worktree: { registered: false, changes: 'uncommitted', unpushedCommits: 2 },
    })
    expect(janitorWorktreeWarnings(risky).map((warning) => warning.label)).toEqual([
      'Uncommitted changes',
      '2 unpushed commits',
    ])
    expect(
      janitorWorktreeWarnings(
        item({ ...base, worktree: { registered: false, changes: 'clean', unpushedCommits: 1 } })
      ).map((warning) => warning.label)
    ).toEqual(['1 unpushed commit'])

    const clean = item({
      ...base,
      worktree: { registered: false, changes: 'clean', unpushedCommits: 0 },
    })
    expect(janitorWorktreeIsClean(clean)).toBe(true)
    // Git could not say: neither a warning nor a clean badge.
    const unknown = item({ ...base, worktree: { registered: false, changes: 'unknown' } })
    expect(janitorWorktreeWarnings(unknown)).toEqual([])
    expect(janitorWorktreeIsClean(unknown)).toBe(false)
  })

  test('measure ids follow display order and include worktrees whose facts are unread', () => {
    const ids = janitorMeasureIds([
      item({ id: 'cache', section: 'cache', state: 'discovered' }),
      item({
        id: 'wt-unread',
        section: 'worktree',
        state: 'measured',
        worktree: { registered: false },
      }),
      item({
        id: 'wt-read',
        section: 'worktree',
        state: 'measured',
        worktree: { registered: false, changes: 'clean', unpushedCommits: 0 },
      }),
    ])
    expect(ids).toEqual(['wt-unread', 'cache'])
  })

  test('a stale folder reads last used, and sits second after worktrees', () => {
    expect(janitorAgeLabel(item({ id: 'a', section: 'build_artifacts' }))).toBe('last used')
    expect(janitorAgeLabel(item({ id: 'b', section: 'cache' }))).toBe('changed')
    expect(JANITOR_SECTION_ORDER.slice(0, 2)).toEqual(['worktree', 'build_artifacts'])
    expect(JANITOR_SECTION_TITLES.build_artifacts).toBe('Stale dependencies & build output')
  })

  test('a folder draft trims, requires an absolute or ~ path, and never duplicates or overflows', () => {
    expect(janitorFolderDraft([], '  ~/Work  ')).toEqual(['~/Work'])
    expect(janitorFolderDraft(['~/Work'], '/Volumes/Data/code')).toEqual([
      '~/Work',
      '/Volumes/Data/code',
    ])
    expect(janitorFolderDraft(['~/Work'], '~/Work')).toBeUndefined()
    expect(janitorFolderDraft([], 'relative/path')).toBeUndefined()
    expect(janitorFolderDraft([], '   ')).toBeUndefined()
    expect(
      janitorFolderDraft(
        Array.from({ length: 16 }, (_, i) => `~/f${i}`),
        '~/more'
      )
    ).toBeUndefined()
  })
})

describe('one-click junk clean', () => {
  const found = [
    item({ id: 'cache-a', section: 'cache', bytes: '700' }),
    item({ id: 'cache-b', section: 'cache', state: 'discovered' }),
    item({ id: 'log', section: 'logs', bytes: '120' }),
    item({ id: 'npm', section: 'dev_cache', bytes: '9000' }),
    item({ id: 'tree', section: 'worktree', bytes: '50000' }),
    item({ id: 'deps', section: 'build_artifacts', bytes: '40000' }),
    item({ id: 'archive', section: 'xcode', bytes: '30000' }),
    item({ id: 'old.zip', section: 'trash', bytes: '90000', disposal: 'trash_empty' }),
  ]

  test('takes only caches, logs, temp and developer caches', () => {
    expect(janitorQuickItems(found).map((entry) => entry.id)).toEqual([
      'cache-a',
      'cache-b',
      'log',
      'npm',
    ])
  })

  test('sums what is measured, counts what is not, and lists the largest kind first', () => {
    const summary = janitorQuickSummary(found)
    expect(summary).toMatchObject({ count: 4, measuredBytes: 9820, pending: 1 })
    expect(summary.parts).toEqual([
      { id: 'dev_cache', title: 'Developer tool caches', bytes: 9000, pending: false },
      { id: 'cache', title: 'App caches', bytes: 700, pending: true },
      { id: 'logs', title: 'App logs', bytes: 120, pending: false },
    ])
  })

  test('sizes every unmeasured quick item in host-sized windows', () => {
    const many = Array.from({ length: JANITOR_MEASURE_WINDOW + 3 }, (_, index) =>
      item({ id: `c${index}`, section: 'cache', state: 'discovered' })
    )
    const windows = janitorQuickMeasureWindows([...many, ...found])
    expect(windows.map((window) => window.length)).toEqual([JANITOR_MEASURE_WINDOW, 4])
    expect(windows.flat()).toContain('cache-b')
    expect(windows.flat()).not.toContain('tree')
  })
})
