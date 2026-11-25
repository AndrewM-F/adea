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
  type BalancedSplitPaneInput as SharedBalancedSplitPaneInput,
  type SplitLayoutState,
} from '@adea-ai/ui/components/layout/split-layout/model'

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
