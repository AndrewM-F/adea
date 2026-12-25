/*
 * Copyright (c) 2026 Michael Yong
 * Copyright (c) 2026 Muxy
 * SPDX-License-Identifier: MIT
 *
 * Portions of the binary split behavior are substantially translated from:
 * - get-bb/bb apps/app/src/lib/split-layout/ops.ts (MIT), revision
 *   52a9256373d4d36f9b60e9e2a7f333464091a2ac.
 * - muxy-app/muxy Muxy/Models/Workspace/SplitNode.swift (MIT), revision
 *   5c5be8697c57a2fe70cda97fdbaf7c912e2e31b6.
 * Modified for immutable strict-binary nodes, Adea limits, and undoable close.
 * The local band-evening split was replaced by the shared balanced reflow
 * (`splitPaneBalanced`, adea-ai/ui#327). See NOTICE and
 * docs/research/dev-view-donor-audit.md.
 */
import type { PaneLeaf } from '@adea-ai/types/dev-runtime'
import {
  closePane as closeSharedPane,
  countLeaves as countSharedLeaves,
  MAX_LAYOUT_LEAVES,
  splitPane as splitSharedPane,
  splitPaneBalanced as splitSharedPaneBalanced,
  listLeaves as listSharedLeaves,
  undoClosePane,
  focusPane,
  type BalancedSplitPaneInput as SharedBalancedSplitPaneInput,
  type SplitLayoutState,
} from '@adea-ai/ui/components/layout/split-layout/model'
import { replaceLeaf } from '../terminal/terminal-close'

export {
  MAX_LAYOUT_LEAVES,
  MAX_LAYOUT_DEPTH,
  MIN_SPLIT_RATIO,
  MAX_SPLIT_RATIO,
  listLeaves,
  countLeaves,
  layoutDepth,
  createLayoutState,
  splitPane,
  splitPaneBalanced,
  undoClosePane,
  focusPane,
  swapPanes,
  movePane,
  resizeSplit,
  normalizeLayout,
  neighborLeaf,
} from '@adea-ai/ui/components/layout/split-layout/model'

export type DevLayoutState = SplitLayoutState<PaneLeaf>

/** The longest name a pane keeps. */
export const PANE_TITLE_MAX_LENGTH = 80

/** The pane's name: the one the person gave it, else its kind. */
export function paneTitle(leaf: PaneLeaf): string {
  return leaf.title ?? (leaf.pane === 'terminal' ? 'Terminal' : 'Editor')
}

/** The leaf renamed to `title`; a blank title gives the pane back its kind's name. */
export function withPaneTitle(leaf: PaneLeaf, title: string): PaneLeaf {
  const { title: _previous, ...rest } = leaf
  const name = title.trim().slice(0, PANE_TITLE_MAX_LENGTH)
  return name ? { ...rest, title: name } : rest
}
export type BalancedSplitPaneInput = SharedBalancedSplitPaneInput<PaneLeaf>

/**
 * The top-bar split action duplicates the focused center pane. With no project
 * selected the center holds only the ask-for-a-project empty states, so there
 * is nothing worth splitting and the action is disabled; the shared leaf cap
 * still applies once a project feeds the panes.
 */
export function splitPaneDisabled(leafCount: number, selectedProjectId: string): boolean {
  return leafCount >= MAX_LAYOUT_LEAVES || selectedProjectId === ''
}

/**
 * The narrowest a center pane may become from a default split, in CSS pixels:
 * about 50 terminal columns at the default font. Below it the new pane stacks
 * under the focused one instead of beside it.
 */
export const MIN_SPLIT_PANE_WIDTH = 400

/**
 * The most panes side by side once the balanced reflow places `leafCount`
 * leaves: two panes share one row, more fill two rows with the top row the
 * longer (see `splitPaneBalanced`).
 */
export function balancedColumnCount(leafCount: number): number {
  return leafCount <= 2 ? Math.max(1, leafCount) : Math.ceil(leafCount / 2)
}

/**
 * The default split, aware of the room the center has. While every pane of
 * the balanced reflow keeps at least `MIN_SPLIT_PANE_WIDTH`, the layout
 * reflows as before. When it would not (sidebars open, a small window), the
 * new pane stacks below the focused pane and the rest of the layout stays put.
 * An unknown width (0, not yet measured) keeps the balanced reflow.
 */
export function splitPaneFitting(
  state: DevLayoutState,
  targetLeafId: string,
  input: BalancedSplitPaneInput,
  centerWidth: number
): DevLayoutState {
  const columns = balancedColumnCount(countSharedLeaves(state.center) + 1)
  const fits = !(centerWidth > 0) || centerWidth / columns >= MIN_SPLIT_PANE_WIDTH
  return fits
    ? splitSharedPaneBalanced(state, targetLeafId, input)
    : splitSharedPane(state, targetLeafId, { ...input, direction: 'column' })
}

/**
 * Splits the pane a terminal was asked for from (`askedFrom`), once the terminal has opened. When
 * the person has moved to another pane by then, that pane is not split and keeps the focus. The
 * focused pane is split when the asking one is gone.
 */
export function splitPaneFrom(
  state: DevLayoutState,
  input: Readonly<{
    askedFrom: string
    leaf: PaneLeaf
    splitId: string
    /** A side asked for by name; otherwise the split picks what fits `centerWidth`. */
    direction?: 'row' | 'column' | undefined
    centerWidth: number
  }>
): DevLayoutState {
  const { leaf, splitId, direction } = input
  const asked = listSharedLeaves(state.center).some((item) => item.id === input.askedFrom)
  const target = asked ? input.askedFrom : state.focusedLeafId
  const split = direction
    ? splitSharedPane(state, target, { direction, placement: 'after', leaf, splitId })
    : splitPaneFitting(state, target, { placement: 'after', leaf, splitId }, input.centerWidth)
  return target === state.focusedLeafId ? split : focusPane(split, state.focusedLeafId)
}

/** The final pane remains an app-owned terminal placeholder, never a runtime command. */
export function closePane(
  state: DevLayoutState,
  leafId: string,
  createPlaceholderId: () => string
): DevLayoutState {
  return closeSharedPane(state, leafId, () => ({
    kind: 'leaf',
    id: createPlaceholderId(),
    pane: 'terminal',
  }))
}

/**
 * Puts `next` in a pane's place (a new terminal for an ended one, a new name). The pane keeps the
 * keyboard's focus and the name the person gave it. The layouts kept for Reopen change with it:
 * they held the pane as it was, so reopening another pane brought back an ended terminal or an old
 * name in this one, and ended the terminal it shows now.
 */
export function replacePane(state: DevLayoutState, leafId: string, next: PaneLeaf): DevLayoutState {
  const current = listSharedLeaves(state.center).find((leaf) => leaf.id === leafId)
  if (!current) return state
  const named =
    next.id !== leafId && next.title === undefined && current.title !== undefined
      ? { ...next, title: current.title }
      : next
  return {
    center: replaceLeaf(state.center, leafId, named),
    focusedLeafId: state.focusedLeafId === leafId ? named.id : state.focusedLeafId,
    closed: state.closed.map((entry) => ({
      center: replaceLeaf(entry.center, leafId, named),
      leafId: entry.leafId === leafId ? named.id : entry.leafId,
    })),
  }
}

/**
 * Brings the last closed pane back. Closing a terminal's pane ended its terminal, so where
 * `terminalGone` says so the pane comes back as the empty placeholder, for a new shell to fill:
 * bound to the ended terminal it would close again at once.
 */
export function reopenPane(
  state: DevLayoutState,
  input: Readonly<{
    terminalGone: (leaf: PaneLeaf) => boolean
    createPlaceholderId: () => string
  }>
): DevLayoutState {
  const reopened = undoClosePane(state)
  const leaf = listSharedLeaves(reopened.center).find((item) => item.id === reopened.focusedLeafId)
  if (reopened === state || leaf?.pane !== 'terminal' || !input.terminalGone(leaf)) return reopened
  return replacePane(reopened, leaf.id, {
    kind: 'leaf',
    id: input.createPlaceholderId(),
    pane: 'terminal',
  })
}

/** The panes zoomed over, or floating above, the others: a view of the layout, never saved. */
export type PaneView = Readonly<{ zoomedLeafId?: string; floatingLeafId?: string }>

export const EMPTY_PANE_VIEW: PaneView = {}

/**
 * The view after the layout changed. A pane zoomed or floating needs another pane to be over, and
 * a zoomed pane covers the rest: when the keyboard moves to another pane (a split, a reopened
 * pane, an opened file) that pane has to show, so the zoom ends.
 */
export function paneViewAfterEdit(view: PaneView, state: DevLayoutState): PaneView {
  const ids = new Set(listSharedLeaves(state.center).map((leaf) => leaf.id))
  const kept = (leafId: string | undefined) =>
    ids.size > 1 && leafId !== undefined && ids.has(leafId) ? leafId : undefined
  const zoomedLeafId =
    view.zoomedLeafId === state.focusedLeafId ? kept(view.zoomedLeafId) : undefined
  const floatingLeafId = kept(view.floatingLeafId)
  return zoomedLeafId === view.zoomedLeafId && floatingLeafId === view.floatingLeafId
    ? view
    : { zoomedLeafId, floatingLeafId }
}

/**
 * The highest number any pane, split or closed-pane id in a layout ends with. New ids are numbered
 * by a counter that starts again with each page load, while a restored layout keeps the ids it was
 * saved with (`dev-terminal-1` and so on), so the counter must start above them: otherwise the next
 * new pane reuses a live id and the split is refused as a duplicate.
 */
export function highestPaneIdNumber(state: DevLayoutState): number {
  let highest = 0
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item)
      return
    }
    if (value === null || typeof value !== 'object') return
    for (const [key, item] of Object.entries(value)) {
      if (key === 'id' && typeof item === 'string') {
        const match = /-(\d+)$/.exec(item)
        if (match) highest = Math.max(highest, Number(match[1]))
      } else {
        visit(item)
      }
    }
  }
  visit(state.center)
  visit(state.closed)
  return highest
}
