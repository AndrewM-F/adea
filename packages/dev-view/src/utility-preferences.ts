import { SIDEBAR_DEFAULT_WIDTH } from '@adea-ai/workspace-nav/sidebar-width'
import type {
  DevLayoutPreferencesV2,
  DevUtilityPane,
  DevUtilityPreference,
} from '@adea-ai/types/dev-runtime'

export const utilityPaneDefinitions = [
  { pane: 'files', side: 'left', label: 'Files', title: 'Files' },
  {
    pane: 'source_control',
    side: 'left',
    label: 'Source control',
    title: 'Source control',
  },
  { pane: 'browser', side: 'right', label: 'Browser', title: 'Browser' },
  {
    pane: 'devices',
    side: 'right',
    label: 'Devices',
    title: 'Devices',
  },
  { pane: 'agents', side: 'right', label: 'Agents', title: 'Agents' },
  { pane: 'history', side: 'right', label: 'History', title: 'History' },
] as const satisfies readonly Readonly<{
  pane: DevUtilityPane
  side: 'left' | 'right'
  label: string
  title: string
}>[]

export const utilityPaneById = new Map(utilityPaneDefinitions.map((item) => [item.pane, item]))

export const utilitySizeSteps = {
  left: [240, 288, 336, 384],
  // 486 is the right default (twice the sidebar's 243), so keyboard resizing passes through it.
  right: [240, 288, 336, 384, 448, 486, 512, 600],
} as const
// The files sidebar opens at its narrowest step so the center keeps the most
// room for panes beside the projects sidebar; decode resolves the stored old
// 336 and 288 defaults too (see layout/persistence.ts).
export const defaultLeftUtilitySize = 240
// The right host (Browser/Devices/Agents/History) opens at twice the projects sidebar's default
// width (SIDEBAR_DEFAULT_WIDTH in workspace-nav). A 600 default left the centre panes about 350px
// wide at a 1280px window, so the pane does not open wider than that; the layout also clamps it
// (see `.dev-utility--right` in dev-view.css) so a sliver of the centre stays on screen. Stored
// widths always win (decode keeps any stored size >= 0), so this moves only first-run and reset
// layouts — except the tolerant migrations: builds wrote their defaults into stored documents on
// first run, so decode resolves a stored right-side 512, 480 or 336 and a stored left-side 336 or
// 288 to today's defaults (see layout/persistence.ts).
export const defaultRightUtilitySize = SIDEBAR_DEFAULT_WIDTH * 2

export const defaultUtilityPreferences = (): DevUtilityPreference[] =>
  utilityPaneDefinitions.map((item, order) => ({
    pane: item.pane,
    side: item.side,
    order,
    // Every utility slot starts collapsed so the first run opens on the
    // center panes; the toolbar toggle opens a slot on demand. Stored
    // DevLayoutPreferencesV2 documents decode visibility verbatim, so this
    // moves first-run and reset layouts only.
    visible: false,
    size: item.side === 'left' ? defaultLeftUtilitySize : defaultRightUtilitySize,
    lastNonzeroSize: item.side === 'left' ? defaultLeftUtilitySize : defaultRightUtilitySize,
    fullWidth: false,
  }))

/**
 * The right pane's narrowest width. It has no widest one: it resizes freely to any width, and the
 * layout only keeps a sliver of the centre on screen (see `.dev-utility--right` in dev-view.css).
 */
export const rightUtilityMinimum = 240

/** The left pane snaps to its steps; the right pane takes any whole width from its minimum up. */
export function snapUtilitySize(size: number, side: 'left' | 'right'): number {
  const steps = utilitySizeSteps[side]
  const fallback = side === 'left' ? defaultLeftUtilitySize : defaultRightUtilitySize
  if (!Number.isFinite(size)) return fallback
  if (side === 'right') return Math.max(rightUtilityMinimum, Math.round(size))
  return steps.reduce(
    (best, step) => (Math.abs(step - size) < Math.abs(best - size) ? step : best),
    steps[0]
  )
}

/** Check the fixed document cardinality before publishing utility preferences. */
export function layoutUtilityTuple(
  items: readonly DevUtilityPreference[]
): DevLayoutPreferencesV2['utility'] {
  const [first, second, third, fourth, fifth, sixth] = items
  if (items.length !== 6 || !first || !second || !third || !fourth || !fifth || !sixth)
    throw new TypeError('corrupt_state: utility preferences require six panes')
  return [first, second, third, fourth, fifth, sixth]
}
