import type { PaneLeaf } from '@adea-ai/types/dev-runtime'
import {
  clampSplitRatio,
  countLeaves,
  MAX_LAYOUT_LEAVES,
  type SplitLayoutNode,
} from '@adea-ai/ui/components/layout/split-layout/tree'
import { MIN_SPLIT_PANE_WIDTH } from './operations'

/**
 * Where a new pane goes when Adea picks the split itself (opening a file).
 *
 * The rule is the "longest side" scheme of dynamic tiling window managers:
 * Hyprland's dwindle layout splits side by side when the target is wider than
 * tall and top-and-bottom otherwise, bspwm's `automatic_scheme=longest_side`
 * does the same and is described as making square-ish windows, and i3/sway
 * autotiling applies it to the focused window. Dwindle and bspwm pick the
 * focused window as the target; here the target is chosen too, because a file
 * open has no reason to land beside whichever pane happened to have focus.
 *
 * Every pane is scored for both directions by the new pane's area times its
 * squareness (short side / long side), and the best one wins. That keeps the
 * new pane large and away from slivers:
 * - one pane (wider than tall): split right;
 * - two side by side: split the left column downward;
 * - two stacked: split the top row rightward;
 * - three or more: the slot that gives the biggest, most even pane.
 * Ties go to the pane read first (top, then left), then to a split right.
 * A split right that would leave a pane narrower than `MIN_SPLIT_PANE_WIDTH`
 * is skipped while any other choice fits.
 */
export type SplitPlacement = Readonly<{ targetLeafId: string; direction: 'row' | 'column' }>

/** A 16:10 stand-in when the center has not been measured yet. */
const FALLBACK_CENTER = { width: 1600, height: 1000 } as const

/** Scores within this fraction of each other count as a tie. */
const TIE_TOLERANCE = 0.01

type Rect = Readonly<{ x: number; y: number; width: number; height: number }>

function leafRects<L extends PaneLeaf>(
  node: SplitLayoutNode<L>,
  rect: Rect,
  into: { leaf: L; rect: Rect }[]
): void {
  if (node.kind === 'leaf') {
    into.push({ leaf: node, rect })
    return
  }
  const ratio = clampSplitRatio(node.ratio)
  const row = node.direction === 'row'
  const first: Rect = row
    ? { ...rect, width: rect.width * ratio }
    : { ...rect, height: rect.height * ratio }
  const second: Rect = row
    ? { ...rect, x: rect.x + first.width, width: rect.width - first.width }
    : { ...rect, y: rect.y + first.height, height: rect.height - first.height }
  leafRects(node.children[0], first, into)
  leafRects(node.children[1], second, into)
}

/** The new pane's size and score when `rect` is halved along `direction`. */
function score(rect: Rect, direction: 'row' | 'column'): number {
  const width = direction === 'row' ? rect.width / 2 : rect.width
  const height = direction === 'column' ? rect.height / 2 : rect.height
  if (!(width > 0) || !(height > 0)) return 0
  return width * height * (Math.min(width, height) / Math.max(width, height))
}

/**
 * The pane to split and the direction, for a center of `size` CSS pixels.
 * `candidates` limits the panes considered (all of them when omitted).
 * Returns undefined when the layout is full or no candidate is in it.
 */
export function chooseSplitPlacement<L extends PaneLeaf>(
  center: SplitLayoutNode<L>,
  size: Readonly<{ width: number; height: number }>,
  candidates?: readonly string[]
): SplitPlacement | undefined {
  if (countLeaves(center) >= MAX_LAYOUT_LEAVES) return undefined
  const measured = size.width > 0 && size.height > 0
  const bounds = measured ? size : FALLBACK_CENTER
  const rects: { leaf: L; rect: Rect }[] = []
  leafRects(center, { x: 0, y: 0, ...bounds }, rects)
  const options = rects
    .filter(({ leaf }) => candidates === undefined || candidates.includes(leaf.id))
    .flatMap(({ leaf, rect }) =>
      (['row', 'column'] as const).map((direction) => ({
        targetLeafId: leaf.id,
        direction,
        rect,
        score: score(rect, direction),
        // Only a measured center can say a split right is too narrow.
        fits: !measured || direction === 'column' || rect.width / 2 >= MIN_SPLIT_PANE_WIDTH,
      }))
    )
  if (options.length === 0) return undefined
  const pool = options.some((option) => option.fits)
    ? options.filter((option) => option.fits)
    : options
  // Reading order first, so the scan below keeps a tie with the pane read first.
  pool.sort(
    (a, b) =>
      a.rect.y - b.rect.y ||
      a.rect.x - b.rect.x ||
      (a.direction === b.direction ? 0 : a.direction === 'row' ? -1 : 1)
  )
  let best = pool[0]
  for (const option of pool) {
    if (best === undefined || option.score > best.score * (1 + TIE_TOLERANCE)) best = option
  }
  return best && { targetLeafId: best.targetLeafId, direction: best.direction }
}
