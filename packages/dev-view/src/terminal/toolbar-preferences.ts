// Device-local terminal preferences: the view, appearance, bottom toolbar
// layout, and the shell a new terminal starts with. Preferences
// are a presentation default for this device; the host still decides which
// shells exist, and nothing here is authority over what a terminal runs.
import { createSignal } from 'solid-js'

/**
 * Adea view: command blocks in the terminal, Adea's prompt chips and input
 * editor, and the agent toolbar. Shell view: the shell's own prompt (PS1) and
 * line editor in a plain terminal.
 */
export type TerminalView = 'adea' | 'shell'
export const TERMINAL_VIEWS: readonly TerminalView[] = ['adea', 'shell']

export type TerminalCursorStyle = 'block' | 'bar' | 'underline'
export type BlockDensity = 'comfortable' | 'compact'

/**
 * How the terminal draws beyond its palette and typeface. Those two belong to Appearance: the
 * Terminal tab there holds the theme override and the Terminal font, and both reach the
 * terminal as CSS (`--terminal-*`, `--font-terminal`).
 */
export type TerminalAppearance = Readonly<{
  lineHeight: number
  cursorStyle: TerminalCursorStyle
  cursorBlink: boolean
  /** Spacing around command blocks in Adea view. */
  blockDensity: BlockDensity
}>

export const DEFAULT_APPEARANCE: TerminalAppearance = {
  lineHeight: 1.2,
  cursorStyle: 'bar',
  cursorBlink: true,
  blockDensity: 'comfortable',
}

/** Every chip the agent toolbar can show while a CLI agent runs, in catalog order. */
export const AGENT_TOOLBAR_ITEMS = [
  'agent',
  'attach',
  'voice',
  'elapsed',
  'rich-input',
  'interrupt',
  'node',
  'cwd',
  'branch',
  'settings',
] as const
export type AgentToolbarItem = (typeof AGENT_TOOLBAR_ITEMS)[number]

export type AgentToolbarSide = 'left' | 'right'

/**
 * The default layout. Left: the agent's logo, attach files, voice input. Right (reading inward
 * from the edge): settings, git branch, working directory. The other chips are opt-in.
 */
const DEFAULT_AGENT_TOOLBAR: readonly AgentToolbarItem[] = [
  'agent',
  'attach',
  'voice',
  'cwd',
  'branch',
  'settings',
]

/** Items that sit on the right of the agent toolbar unless moved. */
const DEFAULT_AGENT_TOOLBAR_RIGHT: readonly AgentToolbarItem[] = ['cwd', 'branch', 'settings']

export const AGENT_TOOLBAR_LABELS: Readonly<Record<AgentToolbarItem, string>> = {
  agent: 'Agent or shell logo',
  cwd: 'Working directory',
  branch: 'Git branch',
  elapsed: 'Elapsed time',
  voice: 'Voice input',
  attach: 'Attach files',
  'rich-input': 'Compose prompt',
  interrupt: 'Interrupt',
  node: 'Node.js version',
  settings: 'Toolbar settings',
}

export type TerminalToolbarPreferences = Readonly<{
  /** A ShellProfile id for new terminals; absent means the host default (the login shell). */
  defaultShellProfileId?: string
  view: TerminalView
  appearance: TerminalAppearance
  /** The agent toolbar's visible items, in order. */
  agentToolbar: readonly AgentToolbarItem[]
  /** Items placed in the toolbar's right group; the rest sit on the left. */
  agentToolbarRight: readonly AgentToolbarItem[]
}>

export const DEFAULT_TOOLBAR_PREFERENCES: TerminalToolbarPreferences = {
  view: 'adea',
  appearance: DEFAULT_APPEARANCE,
  agentToolbar: DEFAULT_AGENT_TOOLBAR,
  agentToolbarRight: DEFAULT_AGENT_TOOLBAR_RIGHT,
}

const CURSOR_STYLES: readonly TerminalCursorStyle[] = ['block', 'bar', 'underline']
const DENSITIES: readonly BlockDensity[] = ['comfortable', 'compact']

function parseAppearance(value: unknown): TerminalAppearance {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return DEFAULT_APPEARANCE
  const record = value as Record<string, unknown>
  return {
    lineHeight:
      typeof record.lineHeight === 'number' && record.lineHeight >= 1 && record.lineHeight <= 2
        ? Math.round(record.lineHeight * 100) / 100
        : DEFAULT_APPEARANCE.lineHeight,
    cursorStyle: CURSOR_STYLES.includes(record.cursorStyle as TerminalCursorStyle)
      ? (record.cursorStyle as TerminalCursorStyle)
      : DEFAULT_APPEARANCE.cursorStyle,
    cursorBlink:
      typeof record.cursorBlink === 'boolean' ? record.cursorBlink : DEFAULT_APPEARANCE.cursorBlink,
    blockDensity: DENSITIES.includes(record.blockDensity as BlockDensity)
      ? (record.blockDensity as BlockDensity)
      : DEFAULT_APPEARANCE.blockDensity,
  }
}

function parseAgentToolbar(
  value: unknown,
  fallback: readonly AgentToolbarItem[]
): readonly AgentToolbarItem[] {
  if (!Array.isArray(value)) return fallback
  const items: AgentToolbarItem[] = []
  for (const item of value)
    if (
      (AGENT_TOOLBAR_ITEMS as readonly string[]).includes(item) &&
      !items.includes(item as AgentToolbarItem)
    )
      items.push(item as AgentToolbarItem)
  return items
}

const STORAGE_KEY = 'adea.dev.terminal.toolbar.v1'
const PROFILE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

/** Tolerant parse: a damaged or hand-edited value never breaks the terminal. */
export function parseToolbarPreferences(
  raw: string | null | undefined
): TerminalToolbarPreferences {
  if (!raw) return DEFAULT_TOOLBAR_PREFERENCES
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    return DEFAULT_TOOLBAR_PREFERENCES
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    return DEFAULT_TOOLBAR_PREFERENCES
  const record = value as Record<string, unknown>
  const defaultShellProfileId =
    typeof record.defaultShellProfileId === 'string' &&
    PROFILE_ID.test(record.defaultShellProfileId)
      ? record.defaultShellProfileId
      : undefined
  return {
    ...(defaultShellProfileId !== undefined ? { defaultShellProfileId } : {}),
    view: TERMINAL_VIEWS.includes(record.view as TerminalView)
      ? (record.view as TerminalView)
      : DEFAULT_TOOLBAR_PREFERENCES.view,
    appearance: parseAppearance(record.appearance),
    agentToolbar: parseAgentToolbar(record.agentToolbar, DEFAULT_AGENT_TOOLBAR),
    agentToolbarRight: parseAgentToolbar(record.agentToolbarRight, DEFAULT_AGENT_TOOLBAR_RIGHT),
  }
}

export function setTerminalView(
  preferences: TerminalToolbarPreferences,
  view: TerminalView
): TerminalToolbarPreferences {
  return { ...preferences, view }
}

/** Merges an appearance change, keeping only values the terminal accepts. */
export function setTerminalAppearance(
  preferences: TerminalToolbarPreferences,
  change: Partial<Record<keyof TerminalAppearance, unknown>>
): TerminalToolbarPreferences {
  const merged: Record<string, unknown> = { ...preferences.appearance, ...change }
  return { ...preferences, appearance: parseAppearance(merged) }
}

export function setAgentToolbarItem(
  preferences: TerminalToolbarPreferences,
  item: AgentToolbarItem,
  visible: boolean
): TerminalToolbarPreferences {
  const current = preferences.agentToolbar.filter((entry) => entry !== item)
  if (!visible) return { ...preferences, agentToolbar: current }
  // A re-shown item goes back to its default place among the visible ones.
  const order = AGENT_TOOLBAR_ITEMS.indexOf(item)
  const index = current.findIndex((entry) => AGENT_TOOLBAR_ITEMS.indexOf(entry) > order)
  const next = [...current]
  next.splice(index < 0 ? next.length : index, 0, item)
  return { ...preferences, agentToolbar: next }
}

/** Restores the agent toolbar's default chips, order and sides. */
export function resetAgentToolbar(
  preferences: TerminalToolbarPreferences
): TerminalToolbarPreferences {
  return {
    ...preferences,
    agentToolbar: DEFAULT_AGENT_TOOLBAR,
    agentToolbarRight: DEFAULT_AGENT_TOOLBAR_RIGHT,
  }
}

/** Whether the agent toolbar is laid out as it ships. */
export function isDefaultAgentToolbar(preferences: TerminalToolbarPreferences): boolean {
  return (
    preferences.agentToolbar.join() === DEFAULT_AGENT_TOOLBAR.join() &&
    [...preferences.agentToolbarRight].toSorted().join() ===
      [...DEFAULT_AGENT_TOOLBAR_RIGHT].toSorted().join()
  )
}

/** Puts an agent toolbar item in the left or right group. */
export function setAgentToolbarSide(
  preferences: TerminalToolbarPreferences,
  item: AgentToolbarItem,
  side: AgentToolbarSide
): TerminalToolbarPreferences {
  const right = preferences.agentToolbarRight.filter((entry) => entry !== item)
  return { ...preferences, agentToolbarRight: side === 'right' ? [...right, item] : right }
}

/**
 * Drops an item at `index` within one side: it becomes visible, joins that side and takes that
 * place among the side's other items. The move a dragged chip makes.
 */
export function placeAgentToolbarItem(
  preferences: TerminalToolbarPreferences,
  item: AgentToolbarItem,
  side: AgentToolbarSide,
  index: number
): TerminalToolbarPreferences {
  const left = agentToolbarSide(preferences, 'left').filter((entry) => entry !== item)
  const right = agentToolbarSide(preferences, 'right').filter((entry) => entry !== item)
  const target = side === 'right' ? right : left
  target.splice(Math.max(0, Math.min(index, target.length)), 0, item)
  return { ...preferences, agentToolbar: [...left, ...right], agentToolbarRight: right }
}

/** The visible items of one side, in order. */
export function agentToolbarSide(
  preferences: TerminalToolbarPreferences,
  side: AgentToolbarSide
): readonly AgentToolbarItem[] {
  return preferences.agentToolbar.filter(
    (item) => preferences.agentToolbarRight.includes(item) === (side === 'right')
  )
}

/** Moves a visible agent toolbar item one place earlier (-1) or later (+1) within its side. */
export function moveAgentToolbarItem(
  preferences: TerminalToolbarPreferences,
  item: AgentToolbarItem,
  direction: -1 | 1
): TerminalToolbarPreferences {
  const side: AgentToolbarSide = preferences.agentToolbarRight.includes(item) ? 'right' : 'left'
  const peers = agentToolbarSide(preferences, side)
  const at = peers.indexOf(item)
  const neighbour = peers[at + direction]
  if (at < 0 || neighbour === undefined) return preferences
  const items = [...preferences.agentToolbar]
  const from = items.indexOf(item)
  const to = items.indexOf(neighbour)
  items[from] = neighbour
  items[to] = item
  return { ...preferences, agentToolbar: items }
}

export function setDefaultShellProfile(
  preferences: TerminalToolbarPreferences,
  profileId: string | undefined
): TerminalToolbarPreferences {
  const { defaultShellProfileId: _previous, ...rest } = preferences
  return profileId !== undefined && PROFILE_ID.test(profileId)
    ? { ...rest, defaultShellProfileId: profileId }
    : rest
}

type PreferenceStorage = Pick<Storage, 'getItem' | 'setItem'>

function browserStorage(): PreferenceStorage | undefined {
  try {
    return typeof window === 'undefined' ? undefined : window.localStorage
  } catch {
    return undefined
  }
}

export function readToolbarPreferences(
  storage: PreferenceStorage | undefined = browserStorage()
): TerminalToolbarPreferences {
  try {
    return parseToolbarPreferences(storage?.getItem(STORAGE_KEY))
  } catch {
    return DEFAULT_TOOLBAR_PREFERENCES
  }
}

export function writeToolbarPreferences(
  preferences: TerminalToolbarPreferences,
  storage: PreferenceStorage | undefined = browserStorage()
): void {
  try {
    storage?.setItem(STORAGE_KEY, JSON.stringify(preferences))
  } catch {
    // Storage may be blocked or full: the preference holds for this page load.
  }
}

const [preferences, setPreferences] = createSignal<TerminalToolbarPreferences | undefined>()

/**
 * The shared device preferences. Every terminal pane reads the same signal, so
 * changing the toolbar in one pane updates the others without a reload.
 */
export function toolbarPreferences(): TerminalToolbarPreferences {
  const current = preferences()
  if (current) return current
  const loaded = readToolbarPreferences()
  setPreferences(loaded)
  return loaded
}

export function updateToolbarPreferences(
  change: (current: TerminalToolbarPreferences) => TerminalToolbarPreferences
): void {
  const next = change(toolbarPreferences())
  setPreferences(next)
  writeToolbarPreferences(next)
}

/** The saved default if the host still advertises it, else the host default. */
export function resolveDefaultShellProfileId(
  profiles: readonly { id: string }[],
  savedId: string | undefined
): string | undefined {
  return savedId !== undefined && profiles.some((profile) => profile.id === savedId)
    ? savedId
    : undefined
}
