// One person's arrangement of Roam views, on the shared split-layout model. A pane holds an
// address and whether it is pinned, never a name or content: what the address shows, and whether
// the person may still see it, is asked of Roam each time.
import {
  countLeaves,
  createLayoutState,
  focusPane,
  listLeaves,
  MAX_LAYOUT_LEAVES,
  normalizeLayout,
  splitPane,
  type SplitLayoutLeaf,
  type SplitLayoutNode,
  type SplitLayoutState,
} from '@adea-ai/ui/components/layout/split-layout'
import type { RoamAddress } from '@adea-ai/types/roam/views'

import { sameAddress } from './address'

export type RoamPane = SplitLayoutLeaf &
  Readonly<{
    /** Null while the person picks a view for it. */
    address: RoamAddress | null
    /** A pinned pane keeps its view; an unpinned one is reused for the next view opened. */
    pinned: boolean
  }>
export type RoamLayout = SplitLayoutState<RoamPane>
export type SplitDirection = 'row' | 'column'

const newId = () => crypto.randomUUID()

export const emptyPane = (address: RoamAddress | null = null): RoamPane => ({
  kind: 'leaf',
  id: newId(),
  address,
  pinned: false,
})

export const newLayout = (address: RoamAddress | null = null): RoamLayout =>
  createLayoutState<RoamPane>(emptyPane(address))

export const focusedPane = (layout: RoamLayout): RoamPane =>
  listLeaves(layout.center).find(({ id }) => id === layout.focusedLeafId) ??
  listLeaves(layout.center)[0]!

export const isFull = (layout: RoamLayout) => countLeaves(layout.center) >= MAX_LAYOUT_LEAVES

function mapPane(
  node: SplitLayoutNode<RoamPane>,
  id: string,
  change: (pane: RoamPane) => RoamPane
): SplitLayoutNode<RoamPane> {
  if (node.kind === 'leaf') return node.id === id ? change(node) : node
  const [first, second] = node.children
  const next = [mapPane(first, id, change), mapPane(second, id, change)] as const
  return next[0] === first && next[1] === second ? node : { ...node, children: next }
}

export const updatePane = (
  layout: RoamLayout,
  id: string,
  change: (pane: RoamPane) => RoamPane
): RoamLayout => {
  const center = mapPane(layout.center, id, change)
  return center === layout.center ? layout : { ...layout, center }
}

/** A new pane beside `id`, or undefined when there is no room for one. */
export function splitBeside(
  layout: RoamLayout,
  id: string,
  direction: SplitDirection,
  address: RoamAddress | null = null
): RoamLayout | undefined {
  if (isFull(layout)) return undefined
  try {
    return splitPane(layout, id, {
      direction,
      placement: 'after',
      leaf: emptyPane(address),
      splitId: newId(),
    })
  } catch {
    // The branch is as deep as a layout goes.
    return undefined
  }
}

/**
 * Shows `address`: in the pane that already has it, else in a pane that is free (empty, or not
 * pinned; the focused one first), else in a new pane. Undefined when every pane is pinned and
 * there is no room.
 */
export function openAddress(layout: RoamLayout, address: RoamAddress): RoamLayout | undefined {
  const panes = listLeaves(layout.center)
  const shown = panes.find((pane) => sameAddress(pane.address, address))
  if (shown) return focusPane(layout, shown.id)
  const focused = focusedPane(layout)
  const free = [focused, ...panes].find((pane) => pane.address === null || !pane.pinned)
  if (!free) return splitBeside(layout, focused.id, 'row', address)
  return focusPane(
    updatePane(layout, free.id, (pane) => ({ ...pane, address, pinned: false })),
    free.id
  )
}

// ── Kept on this device ─────────────────────────────────────────────────────────────────────────

const VERSION = 1

/** One arrangement per person and workspace: nobody else's, and never sent to the workspace. */
export const layoutKey = (person: string, workspace: string) =>
  `adea:roam-layout:v${VERSION}:${encodeURIComponent(person)}:${encodeURIComponent(workspace)}`

export function encodeLayout({ center, focusedLeafId }: RoamLayout): string {
  return JSON.stringify({ center, focusedLeafId })
}

const record = (value: unknown): Record<string, unknown> => {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    throw new Error('invalid layout')
  return value as Record<string, unknown>
}
const text = (value: unknown): string => {
  if (typeof value !== 'string' || value === '' || value.length > 256)
    throw new Error('invalid layout')
  return value
}

function decodeNode(value: unknown, depth = 0): SplitLayoutNode<RoamPane> {
  if (depth > MAX_LAYOUT_LEAVES) throw new Error('invalid layout')
  const node = record(value)
  const id = text(node['id'])
  if (node['kind'] === 'leaf') {
    const raw = node['address'] === null ? null : record(node['address'])
    return {
      kind: 'leaf',
      id,
      pinned: node['pinned'] === true,
      address: raw && {
        workspace: text(raw['workspace']),
        ...(raw['thing'] === undefined ? {} : { thing: text(raw['thing']) }),
      },
    }
  }
  const { children, direction, ratio } = node
  if (
    !Array.isArray(children) ||
    children.length !== 2 ||
    (direction !== 'row' && direction !== 'column')
  )
    throw new Error('invalid layout')
  return {
    kind: 'split',
    id,
    direction,
    ratio: typeof ratio === 'number' ? ratio : 0.5,
    children: [decodeNode(children[0], depth + 1), decodeNode(children[1], depth + 1)],
  }
}

/** The saved arrangement, or undefined when there is none that can be read. */
export function decodeLayout(saved: string | null): RoamLayout | undefined {
  if (!saved) return undefined
  try {
    const value = record(JSON.parse(saved))
    const layout = normalizeLayout(createLayoutState(decodeNode(value['center'])))
    return typeof value['focusedLeafId'] === 'string'
      ? focusPane(layout, value['focusedLeafId'])
      : layout
  } catch {
    return undefined
  }
}
