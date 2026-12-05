/*
 * Pure view-model for the machine-wide janitor tab: sections in display
 * order, per-section totals, and the confirmation summary. The rules mirror
 * the host's safety contract: an unmeasured item stays unknown (never zero),
 * every item shows how it will be disposed of, and the confirmation names
 * what will be removed and the total size before anything runs.
 */
import type { JanitorItem } from '@adea-ai/types/dev-runtime'

/** Worktrees lead: they are usually the largest, least visible leftovers. */
export const JANITOR_SECTION_ORDER = [
  'worktree',
  'build_artifacts',
  'derived_data',
  'xcode',
  'dev_cache',
  'cache',
  'logs',
  'temp',
  'trash',
] as const

export type JanitorSectionId = (typeof JANITOR_SECTION_ORDER)[number]

export const JANITOR_SECTION_TITLES: Record<JanitorSectionId, string> = {
  worktree: 'Git worktrees',
  build_artifacts: 'Stale dependencies & build output',
  derived_data: 'Xcode Derived Data',
  xcode: 'Xcode archives & device support',
  dev_cache: 'Developer tool caches',
  cache: 'Caches',
  logs: 'Application logs',
  temp: 'Old temporary files',
  trash: 'Trash',
}

export const JANITOR_DISPOSAL_LABELS: Record<JanitorItem['disposal'], string> = {
  trash: 'Moves to Trash',
  trash_empty: 'Empties the Trash entry permanently',
  prune: 'Prunes Git’s stale registry entry',
}

/** The most items one cleanup plan names; the host refuses more. */
export const JANITOR_MAX_SELECTION = 100

/** How an item is disposed of, as the confirmation states it. A healthy
 * worktree also leaves Git's registry, which the label says. */
export function janitorDisposalLabel(item: JanitorItem): string {
  if (item.section === 'worktree' && item.disposal === 'trash') {
    return 'Moves to Trash and unregisters from Git'
  }
  return JANITOR_DISPOSAL_LABELS[item.disposal]
}

/** The change time reads "last used" for a stale dependency or build folder,
 * whose age (and its project's) is the reason it is offered. */
export function janitorAgeLabel(item: JanitorItem): string {
  return item.section === 'build_artifacts' ? 'last used' : 'changed'
}

/** A folder the owner typed or picked, as the settings store it: home folders
 * abbreviate to `~`. The host normalizes again; this only trims and dedupes. */
export function janitorFolderDraft(
  current: readonly string[],
  typed: string
): readonly string[] | undefined {
  const folder = typed.trim()
  if (folder.length === 0 || folder.length > 512) return undefined
  if (!folder.startsWith('/') && !folder.startsWith('~')) return undefined
  if (current.includes(folder) || current.length >= 16) return undefined
  return [...current, folder]
}

/** Row title: a worktree reads `repository · branch`, anything else its name. */
export function janitorItemTitle(item: JanitorItem): string {
  const repo = item.worktree?.repoLabel
  return repo !== undefined && item.section === 'worktree' ? `${repo} · ${item.label}` : item.label
}

export type JanitorWarning = Readonly<{ kind: 'uncommitted' | 'unpushed'; label: string }>

/** What a Trash move would carry away that Git alone would not keep safe:
 * uncommitted work and commits no remote has. Empty until the host has read
 * the worktree, and never inferred from absence. */
export function janitorWorktreeWarnings(item: JanitorItem): readonly JanitorWarning[] {
  const worktree = item.worktree
  if (worktree === undefined || item.disposal !== 'trash') return []
  const warnings: JanitorWarning[] = []
  if (worktree.changes === 'uncommitted') {
    warnings.push({ kind: 'uncommitted', label: 'Uncommitted changes' })
  }
  if (worktree.unpushedCommits !== undefined && worktree.unpushedCommits > 0) {
    const count = worktree.unpushedCommits
    warnings.push({
      kind: 'unpushed',
      label: `${count} unpushed ${count === 1 ? 'commit' : 'commits'}`,
    })
  }
  return warnings
}

/** True once the host read a healthy worktree and found nothing at risk. */
export function janitorWorktreeIsClean(item: JanitorItem): boolean {
  const worktree = item.worktree
  return (
    worktree !== undefined &&
    item.disposal === 'trash' &&
    worktree.changes === 'clean' &&
    worktree.unpushedCommits === 0
  )
}

export type JanitorSectionView = Readonly<{
  id: JanitorSectionId
  title: string
  items: readonly JanitorItem[]
  /** Sum of measured bytes; absent while any item is unmeasured. */
  totalBytes?: number
}>

function bytes(value: string | undefined): number | undefined {
  if (value === undefined) return undefined
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined
}

/** The scan report grouped into display sections; empty sections are absent. */
export function janitorSections(items: readonly JanitorItem[]): JanitorSectionView[] {
  const grouped = new Map<JanitorSectionId, JanitorItem[]>()
  for (const item of items) {
    if (!JANITOR_SECTION_ORDER.includes(item.section as JanitorSectionId)) continue
    const list = grouped.get(item.section as JanitorSectionId) ?? []
    list.push(item)
    grouped.set(item.section as JanitorSectionId, list)
  }
  return JANITOR_SECTION_ORDER.filter((section) => grouped.has(section)).map((section) => {
    const list = grouped.get(section) as JanitorItem[]
    const measured = list.map((item) => bytes(item.bytes))
    const total = measured.every((value) => value !== undefined)
      ? measured.reduce<number>((sum, value) => sum + (value ?? 0), 0)
      : undefined
    return {
      id: section,
      title: JANITOR_SECTION_TITLES[section],
      items: list,
      ...(total !== undefined ? { totalBytes: total } : {}),
    }
  })
}

export type JanitorSelectionSummary = Readonly<{
  count: number
  /** Total measured bytes of the selection; absent when any is unmeasured. */
  totalBytes?: number
  /** True when any selected item's cleanup is not a recoverable Trash move. */
  permanent: boolean
}>

/** The confirmation summary for a selection: what will be removed, how much,
 * and whether any part of it is not a recoverable Trash move. */
export function janitorSelectionSummary(items: readonly JanitorItem[]): JanitorSelectionSummary {
  const measured = items.map((item) => bytes(item.bytes))
  const allMeasured = measured.every((value) => value !== undefined)
  return {
    count: items.length,
    ...(allMeasured
      ? { totalBytes: measured.reduce<number>((sum, value) => sum + (value ?? 0), 0) }
      : {}),
    permanent: items.some((item) => item.disposal !== 'trash'),
  }
}

/** Items of one section bounded to a measure window: the sheet never asks the
 * host to size more than this many at once. */
export const JANITOR_MEASURE_WINDOW = 64

function sectionRank(item: JanitorItem): number {
  return JANITOR_SECTION_ORDER.indexOf(item.section as JanitorSectionId)
}

export function janitorMeasureIds(items: readonly JanitorItem[]): readonly string[] {
  // In display order, so the sections the sheet shows first are sized first.
  return items
    .filter(
      (item) =>
        item.state === 'discovered' ||
        item.state === 'stale' ||
        (item.worktree !== undefined &&
          item.disposal === 'trash' &&
          item.worktree.changes === undefined)
    )
    .toSorted((left, right) => sectionRank(left) - sectionRank(right))
    .slice(0, JANITOR_MEASURE_WINDOW)
    .map((item) => item.id)
}

/**
 * The junk one click cleans: caches, logs, old temp files and rebuildable
 * developer-tool caches. Apps and tools recreate all of it on demand. What
 * needs a person's judgement (worktrees, stale project dependencies, Xcode
 * archives, the Trash itself) stays in the detailed list.
 */
export const JANITOR_QUICK_SECTIONS = [
  'cache',
  'dev_cache',
  'derived_data',
  'logs',
  'temp',
] as const satisfies readonly JanitorSectionId[]

export const JANITOR_QUICK_TITLES: Record<(typeof JANITOR_QUICK_SECTIONS)[number], string> = {
  cache: 'App caches',
  dev_cache: 'Developer tool caches',
  derived_data: 'Xcode Derived Data',
  logs: 'App logs',
  temp: 'Old temporary files',
}

/** Items the one-click clean takes: a quick section, disposed of by a plain
 * Trash move. */
export function janitorQuickItems(items: readonly JanitorItem[]): readonly JanitorItem[] {
  return items.filter(
    (item) =>
      (JANITOR_QUICK_SECTIONS as readonly string[]).includes(item.section) &&
      item.disposal === 'trash'
  )
}

export type JanitorQuickSummary = Readonly<{
  count: number
  /** Measured bytes so far; the headline while `pending` items are sized. */
  measuredBytes: number
  /** Items whose size is not known yet. */
  pending: number
  /** One line per quick section that has items, in display order. */
  parts: readonly Readonly<{ id: string; title: string; bytes: number; pending: boolean }>[]
}>

export function janitorQuickSummary(items: readonly JanitorItem[]): JanitorQuickSummary {
  const quick = janitorQuickItems(items)
  const parts = JANITOR_QUICK_SECTIONS.map((section) => {
    const list = quick.filter((item) => item.section === section)
    return {
      id: section,
      title: JANITOR_QUICK_TITLES[section],
      count: list.length,
      bytes: list.reduce((sum, item) => sum + (bytes(item.bytes) ?? 0), 0),
      pending: list.some((item) => bytes(item.bytes) === undefined),
    }
  })
    .filter((part) => part.count > 0)
    .toSorted((left, right) => right.bytes - left.bytes)
    .map(({ count: _count, ...part }) => part)
  return {
    count: quick.length,
    measuredBytes: parts.reduce((sum, part) => sum + part.bytes, 0),
    pending: quick.filter((item) => bytes(item.bytes) === undefined).length,
    parts,
  }
}

/** Every quick item still to size, in windows the host accepts. */
export function janitorQuickMeasureWindows(
  items: readonly JanitorItem[]
): readonly (readonly string[])[] {
  const ids = janitorQuickItems(items)
    .filter((item) => item.state === 'discovered' || item.state === 'stale')
    .map((item) => item.id)
  const windows: string[][] = []
  for (let start = 0; start < ids.length; start += JANITOR_MEASURE_WINDOW) {
    windows.push(ids.slice(start, start + JANITOR_MEASURE_WINDOW))
  }
  return windows
}
