import type { HomeWidgetId, HomeWidgetPlacement } from '@adea-ai/workspace-ui/home-settings'
import { storeHome } from '@adea-ai/workspace-ui/home-storage'

/**
 * Octy Home's layout (adea#424): which widgets show, in what order and how wide. A phone and a wide
 * window each keep their own, on this device only, as the desktop app keeps its own Home settings.
 * A widget the desktop Home also has goes by the same id. The layout holds widget ids and sizes,
 * never what a widget shows.
 */
export type RemoteHomeForm = 'phone' | 'wide'

/** `half`: one column. `full`: a phone's whole width, two columns of a wide window. */
export type RemoteWidgetSize = 'half' | 'full'

export type RemoteWidgetId =
  | 'briefing'
  | 'tasks'
  | 'needs-you'
  | 'agents'
  | 'machines'
  | 'schedules'
  | 'usage'
  | 'recent'

export type RemoteWidget = HomeWidgetPlacement &
  Readonly<{
    id: RemoteWidgetId & HomeWidgetId
    title: string
    /** What it shows, for the Add widget list. */
    about: string
    /** The sizes it can take, its first one first. */
    sizes: readonly [RemoteWidgetSize, ...RemoteWidgetSize[]]
  }>

/** Every widget, in the order a new Home shows them. */
export const REMOTE_WIDGETS: readonly RemoteWidget[] = [
  {
    id: 'briefing',
    title: 'Octy briefing',
    about: 'What Octy wrote for you last',
    sizes: ['full'],
    defaultShown: true,
  },
  {
    id: 'tasks',
    title: 'Task activity',
    about: 'Working, waiting on you and resolved today',
    sizes: ['full'],
    defaultShown: true,
  },
  {
    id: 'needs-you',
    title: 'Needs you',
    about: 'Approvals and tasks that wait on you',
    sizes: ['full', 'half'],
    defaultShown: true,
  },
  {
    id: 'agents',
    title: 'Agents',
    about: 'Who is ready and who is working',
    sizes: ['half', 'full'],
    defaultShown: true,
  },
  {
    id: 'machines',
    title: 'Machines',
    about: 'Which machines are online',
    sizes: ['half', 'full'],
    defaultShown: true,
  },
  {
    id: 'schedules',
    title: 'Next scheduled',
    about: 'The next checks your tasks planned',
    sizes: ['half', 'full'],
    defaultShown: true,
  },
  {
    id: 'usage',
    title: 'Usage',
    about: 'What is left of your limits and credits',
    sizes: ['half', 'full'],
    defaultShown: true,
  },
  {
    id: 'recent',
    title: 'Recent conversations',
    about: 'The last ones you were in',
    sizes: ['full', 'half'],
  },
]

type PlacedWidget = Readonly<{ id: RemoteWidgetId; size: RemoteWidgetSize }>
/** The widgets shown, first to last. */
export type RemoteHomeLayout = readonly PlacedWidget[]

export function remoteWidget(id: RemoteWidgetId): RemoteWidget {
  return REMOTE_WIDGETS.find((widget) => widget.id === id)!
}

export const DEFAULT_REMOTE_HOME_LAYOUT: RemoteHomeLayout = REMOTE_WIDGETS.filter(
  (widget) => widget.defaultShown
).map(({ id, sizes }) => ({ id, size: sizes[0] }))

/** Widgets that are not on this Home. */
export function hiddenWidgets(layout: RemoteHomeLayout): readonly RemoteWidget[] {
  return REMOTE_WIDGETS.filter((widget) => !layout.some(({ id }) => id === widget.id))
}

export function addWidget(layout: RemoteHomeLayout, id: RemoteWidgetId): RemoteHomeLayout {
  if (layout.some((placed) => placed.id === id)) return layout
  return [...layout, { id, size: remoteWidget(id).sizes[0] }]
}

export function removeWidget(layout: RemoteHomeLayout, id: RemoteWidgetId): RemoteHomeLayout {
  return layout.filter((placed) => placed.id !== id)
}

/** Moves a widget to the place another one holds; that one and those after it make room. */
export function moveWidgetTo(
  layout: RemoteHomeLayout,
  id: RemoteWidgetId,
  target: RemoteWidgetId
): RemoteHomeLayout {
  const from = layout.findIndex((placed) => placed.id === id)
  const to = layout.findIndex((placed) => placed.id === target)
  if (from < 0 || to < 0 || from === to) return layout
  const next = layout.filter((placed) => placed.id !== id)
  next.splice(to, 0, layout[from]!)
  return next
}

/** Moves a widget one place earlier (-1) or later (1); the ends stay where they are. */
export function stepWidget(
  layout: RemoteHomeLayout,
  id: RemoteWidgetId,
  step: -1 | 1
): RemoteHomeLayout {
  const target = layout[layout.findIndex((placed) => placed.id === id) + step]
  return target ? moveWidgetTo(layout, id, target.id) : layout
}

/** Gives a widget its next size; one that has a single size keeps it. */
export function resizeWidget(layout: RemoteHomeLayout, id: RemoteWidgetId): RemoteHomeLayout {
  const { sizes } = remoteWidget(id)
  if (sizes.length < 2) return layout
  return layout.map((placed) =>
    placed.id === id ? { id, size: placed.size === 'full' ? 'half' : 'full' } : placed
  )
}

/** A stored layout with what this version knows: no unknown or repeated widget, no size it lacks. */
export function parseRemoteHomeLayout(value: unknown): RemoteHomeLayout | undefined {
  if (!Array.isArray(value)) return undefined
  const layout: PlacedWidget[] = []
  for (const entry of value as readonly unknown[]) {
    if (typeof entry !== 'object' || entry === null) continue
    const { id, size } = entry as { id?: unknown; size?: unknown }
    const widget = REMOTE_WIDGETS.find((candidate) => candidate.id === id)
    if (!widget || layout.some((placed) => placed.id === widget.id)) continue
    layout.push({
      id: widget.id,
      size: widget.sizes.find((candidate) => candidate === size) ?? widget.sizes[0],
    })
  }
  return layout
}

export const REMOTE_HOME_LAYOUT_KEY = 'octy:home-layout:v1'

function readStored(): Record<string, unknown> {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(REMOTE_HOME_LAYOUT_KEY) ?? 'null')
    return typeof stored === 'object' && stored !== null && !Array.isArray(stored)
      ? (stored as Record<string, unknown>)
      : {}
  } catch {
    // Blocked storage or a value this version cannot read: Home starts from its first layout.
    return {}
  }
}

export function readRemoteHomeLayout(form: RemoteHomeForm): RemoteHomeLayout {
  return parseRemoteHomeLayout(readStored()[form]) ?? DEFAULT_REMOTE_HOME_LAYOUT
}

/** Keeps one form's layout and leaves the other's alone. */
export function writeRemoteHomeLayout(form: RemoteHomeForm, layout: RemoteHomeLayout): void {
  storeHome(() =>
    localStorage.setItem(
      REMOTE_HOME_LAYOUT_KEY,
      JSON.stringify({ ...readStored(), [form]: layout })
    )
  )
}
