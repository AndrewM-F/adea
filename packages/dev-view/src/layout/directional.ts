/*
 * Pane moves by direction, the way tiling window managers and terminal multiplexers do them
 * (Hyprland's movefocus and resizeactive, tmux's select-pane -L and resize-pane -L, WezTerm's
 * ActivatePaneDirection and AdjustPaneSize): focus the pane that is on the left, move the divider
 * nearest the focused pane to the left, give every pane an even share.
 *
 * Pure functions over the binary split tree, so the keyboard controller and the tests share them.
 */
import {
  clampSplitRatio,
  swapPanes,
  type SplitLayoutNode,
  type SplitLayoutState,
} from '@adea-ai/ui/components/layout/split-layout/model'
import type { PaneLeaf } from '@adea-ai/types/dev-runtime'

export type PaneDirection = 'left' | 'right' | 'up' | 'down'

type Rect = Readonly<{ x: number; y: number; width: number; height: number }>
type Node = SplitLayoutNode<PaneLeaf>
type State = SplitLayoutState<PaneLeaf>

/** How far one resize press moves a divider, as a share of the split it divides. */
export const RESIZE_STEP = 0.05

const EPSILON = 1e-6

/** Each leaf's rectangle in a unit square, from the split ratios. */
export function leafRects(node: Node): ReadonlyMap<string, Rect> {
  const rects = new Map<string, Rect>()
  const visit = (current: Node, rect: Rect) => {
    if (current.kind === 'leaf') {
      rects.set(current.id, rect)
      return
    }
    const ratio = clampSplitRatio(current.ratio)
    const row = current.direction === 'row'
    const first = row
      ? { ...rect, width: rect.width * ratio }
      : { ...rect, height: rect.height * ratio }
    const second = row
      ? { ...rect, x: rect.x + first.width, width: rect.width - first.width }
      : { ...rect, y: rect.y + first.height, height: rect.height - first.height }
    visit(current.children[0], first)
    visit(current.children[1], second)
  }
  visit(node, { x: 0, y: 0, width: 1, height: 1 })
  return rects
}

/** The length two spans share, 0 when they only touch or do not meet. */
function overlap(startA: number, lengthA: number, startB: number, lengthB: number): number {
  return Math.max(0, Math.min(startA + lengthA, startB + lengthB) - Math.max(startA, startB))
}

/**
 * The pane next to `leafId` in `direction`: of the panes whose edge touches that side and that
 * share some of its span, the one sharing the most, then the one nearest its middle. Undefined at
 * the layout's edge.
 */
export function leafInDirection(
  state: State,
  leafId: string,
  direction: PaneDirection
): PaneLeaf | undefined {
  const rects = leafRects(state.center)
  const from = rects.get(leafId)
  if (!from) return undefined
  const horizontal = direction === 'left' || direction === 'right'
  const edge =
    direction === 'left'
      ? from.x
      : direction === 'right'
        ? from.x + from.width
        : direction === 'up'
          ? from.y
          : from.y + from.height
  const middle = horizontal ? from.y + from.height / 2 : from.x + from.width / 2
  let best: { leaf: PaneLeaf; shared: number; distance: number } | undefined
  const visit = (node: Node) => {
    if (node.kind !== 'leaf') {
      visit(node.children[0])
      visit(node.children[1])
      return
    }
    if (node.id === leafId) return
    const rect = rects.get(node.id)!
    const near =
      direction === 'left'
        ? rect.x + rect.width
        : direction === 'right'
          ? rect.x
          : direction === 'up'
            ? rect.y + rect.height
            : rect.y
    if (Math.abs(near - edge) > EPSILON) return
    const shared = horizontal
      ? overlap(from.y, from.height, rect.y, rect.height)
      : overlap(from.x, from.width, rect.x, rect.width)
    if (shared <= EPSILON) return
    const center = horizontal ? rect.y + rect.height / 2 : rect.x + rect.width / 2
    const distance = Math.abs(center - middle)
    if (
      !best ||
      shared > best.shared + EPSILON ||
      (Math.abs(shared - best.shared) <= EPSILON && distance < best.distance)
    ) {
      best = { leaf: node, shared, distance }
    }
  }
  visit(state.center)
  return best?.leaf
}

function containsLeaf(node: Node, leafId: string): boolean {
  return node.kind === 'leaf'
    ? node.id === leafId
    : containsLeaf(node.children[0], leafId) || containsLeaf(node.children[1], leafId)
}

/**
 * Moves the divider nearest the focused pane one step in `direction`: the closest split around it
 * that divides the panes along that axis (left and right move a vertical divider, up and down a
 * horizontal one). Returns the same state when no divider runs that way.
 */
export function resizeInDirection(
  state: State,
  leafId: string,
  direction: PaneDirection,
  step = RESIZE_STEP
): State {
  const axis = direction === 'left' || direction === 'right' ? 'row' : 'column'
  const delta = direction === 'right' || direction === 'down' ? step : -step
  // The path from the root to the leaf; the deepest split on the axis is the nearest divider.
  let target: string | undefined
  const walk = (node: Node) => {
    if (node.kind === 'leaf') return
    const child = containsLeaf(node.children[0], leafId) ? node.children[0] : node.children[1]
    if (!containsLeaf(child, leafId)) return
    if (node.direction === axis) target = node.id
    walk(child)
  }
  walk(state.center)
  if (!target) return state
  let changed = false
  const visit = (node: Node): Node => {
    if (node.kind === 'leaf') return node
    if (node.id === target) {
      const ratio = clampSplitRatio(clampSplitRatio(node.ratio) + delta)
      if (Math.abs(ratio - node.ratio) <= EPSILON) return node
      changed = true
      return { ...node, ratio }
    }
    const first = visit(node.children[0])
    const second = visit(node.children[1])
    return first === node.children[0] && second === node.children[1]
      ? node
      : { ...node, children: [first, second] }
  }
  const center = visit(state.center)
  return changed ? { ...state, center } : state
}

/** How many panes sit side by side along `axis` in `node` (its share of that axis). */
function span(node: Node, axis: 'row' | 'column'): number {
  if (node.kind === 'leaf') return 1
  const first = span(node.children[0], axis)
  const second = span(node.children[1], axis)
  return node.direction === axis ? first + second : Math.max(first, second)
}

/**
 * Gives every pane an even share (tmux's even layouts, Ghostty's equalize splits): each split's
 * ratio becomes its first side's share of the panes laid along its axis.
 */
export function equalizeLayout(state: State): State {
  let changed = false
  const visit = (node: Node): Node => {
    if (node.kind === 'leaf') return node
    const first = visit(node.children[0])
    const second = visit(node.children[1])
    const a = span(first, node.direction)
    const b = span(second, node.direction)
    const ratio = clampSplitRatio(a / (a + b))
    const same = first === node.children[0] && second === node.children[1]
    if (same && Math.abs(ratio - node.ratio) <= EPSILON) return node
    changed = true
    return { ...node, ratio, children: [first, second] }
  }
  const center = visit(state.center)
  return changed ? { ...state, center } : state
}

/**
 * Flips the orientation of the split directly containing `leafId` between side-by-side (`row`)
 * and stacked (`column`), matching Hyprland's `togglesplit` dispatcher.
 */
export function toggleSplitDirection(state: State, leafId: string): State {
  let changed = false
  const visit = (node: Node): Node => {
    if (node.kind === 'leaf') return node
    if (
      (node.children[0].kind === 'leaf' && node.children[0].id === leafId) ||
      (node.children[1].kind === 'leaf' && node.children[1].id === leafId)
    ) {
      changed = true
      return { ...node, direction: node.direction === 'row' ? 'column' : 'row' }
    }
    const first = visit(node.children[0])
    const second = visit(node.children[1])
    return first === node.children[0] && second === node.children[1]
      ? node
      : { ...node, children: [first, second] }
  }
  const center = visit(state.center)
  return changed ? { ...state, center } : state
}

/**
 * Swaps the two sides of the split directly containing `leafId` (and mirrors its ratio), matching
 * Hyprland's `swapsplit` dispatcher.
 */
export function swapSplitChildren(state: State, leafId: string): State {
  let changed = false
  const visit = (node: Node): Node => {
    if (node.kind === 'leaf') return node
    if (
      (node.children[0].kind === 'leaf' && node.children[0].id === leafId) ||
      (node.children[1].kind === 'leaf' && node.children[1].id === leafId)
    ) {
      changed = true
      return {
        ...node,
        ratio: clampSplitRatio(1 - clampSplitRatio(node.ratio)),
        children: [node.children[1], node.children[0]],
      }
    }
    const first = visit(node.children[0])
    const second = visit(node.children[1])
    return first === node.children[0] && second === node.children[1]
      ? node
      : { ...node, children: [first, second] }
  }
  const center = visit(state.center)
  return changed ? { ...state, center } : state
}

/**
 * Swaps `leafId` with the touching pane in `direction`, keeping focus on `leafId`, matching
 * Hyprland's `swapwindow` / directional `movewindow` dispatchers.
 */
export function swapInDirection(state: State, leafId: string, direction: PaneDirection): State {
  const target = leafInDirection(state, leafId, direction)
  if (!target) return state
  return swapPanes(state, leafId, target.id)
}
