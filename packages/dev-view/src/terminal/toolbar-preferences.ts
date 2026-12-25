// Device-local terminal preferences: the view, appearance, bottom toolbar
// layout, and the shell a new terminal starts with. Preferences
// are a presentation default for this device; the host still decides which
// shells exist, and nothing here is authority over what a terminal runs.
import { browserStorage } from '@adea-ai/state/persisted-storage'
import { createCurrentSignal } from '../current-signal'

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
  /** xterm's accessibility tree: output as text a screen reader can read, announced as it comes. */
  screenReader: boolean
}>

export const DEFAULT_APPEARANCE: TerminalAppearance = {
  lineHeight: 1.2,
  cursorStyle: 'bar',
  cursorBlink: true,
  blockDensity: 'comfortable',
  screenReader: false,
}

/**
 * Every chip the terminal toolbar can show, in catalog order. The toolbar settings button is not
 * one of them: it always sits at the bottom right.
 */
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
  'gitstatus',
  'gitdiff',
  'pr',
  'vcs',
  'venv',
  'conda',
  'k8s',
  'remote',
  'subshell',
  'user',
  'host',
  'date',
  'time12',
  'time24',
] as const
export type AgentToolbarItem = (typeof AGENT_TOOLBAR_ITEMS)[number]

/** Chips about where the shell is (prompt context); turned on, they join the top row. */
const PROMPT_CHIPS: ReadonlySet<AgentToolbarItem> = new Set([
  'cwd',
  'branch',
  'gitstatus',
  'gitdiff',
  'pr',
  'vcs',
  'venv',
  'conda',
  'k8s',
  'remote',
  'subshell',
  'user',
  'host',
  'date',
  'time12',
  'time24',
])

/** Top: the row above the command input, left-aligned. Bottom: the toolbar under it. */
export type AgentToolbarSide = 'top' | 'bottom'
export const AGENT_TOOLBAR_SIDES: readonly AgentToolbarSide[] = ['top', 'bottom']

/**
 * The default layout. Top: working directory, git branch. Bottom: the agent's logo, attach
 * files, voice input (and the settings button at the right). The other chips are opt-in.
 */
const DEFAULT_AGENT_TOOLBAR: readonly AgentToolbarItem[] = [
  'agent',
  'attach',
  'voice',
  'cwd',
  'branch',
  'gitstatus',
  'pr',
  'venv',
  'conda',
]

/** Items that sit in the top row unless moved. Each chip shows only while it has something to say. */
const DEFAULT_AGENT_TOOLBAR_TOP: readonly AgentToolbarItem[] = [
  'cwd',
  'branch',
  'gitstatus',
  'pr',
  'venv',
  'conda',
]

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
  gitstatus: 'Git status',
  gitdiff: 'Git diff stats',
  pr: 'Pull or merge request',
  vcs: 'Jujutsu, Mercurial or SVN',
  venv: 'Python virtualenv',
  conda: 'Conda environment',
  k8s: 'Kubernetes context',
  remote: 'Remote login',
  subshell: 'Subshell',
  user: 'User',
  host: 'Host',
  date: 'Date',
  time12: 'Time (12-hour)',
  time24: 'Time (24-hour)',
}

export type TerminalToolbarPreferences = Readonly<{
  /** A ShellProfile id for new terminals; absent means the host default (the login shell). */
  defaultShellProfileId?: string
  view: TerminalView
  appearance: TerminalAppearance
  /** The agent toolbar's visible items, in order. */
  agentToolbar: readonly AgentToolbarItem[]
  /** Items placed in the top row, above the command input; the rest sit in the bottom toolbar. */
  agentToolbarTop: readonly AgentToolbarItem[]
  /** Which set of default chips a saved layout has seen, so later defaults reach it once. */
  agentToolbarRevision?: number
}>

/** Bumped when chips join the default layout; each entry lists the chips that revision added. */
const AGENT_TOOLBAR_REVISIONS: readonly (readonly AgentToolbarItem[])[] = [
  [],
  ['gitstatus', 'pr', 'venv', 'conda'],
]
const AGENT_TOOLBAR_REVISION = AGENT_TOOLBAR_REVISIONS.length - 1

export const DEFAULT_TOOLBAR_PREFERENCES: TerminalToolbarPreferences = {
  view: 'adea',
  appearance: DEFAULT_APPEARANCE,
  agentToolbar: DEFAULT_AGENT_TOOLBAR,
  agentToolbarTop: DEFAULT_AGENT_TOOLBAR_TOP,
  agentToolbarRevision: AGENT_TOOLBAR_REVISION,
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
    screenReader: record.screenReader === true,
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
  let agentToolbar = parseAgentToolbar(record.agentToolbar, DEFAULT_AGENT_TOOLBAR)
  // Earlier builds kept a right group; its chips (the folder and branch by default) move to the
  // top row, which took over that role.
  let agentToolbarTop = parseAgentToolbar(
    record.agentToolbarTop ?? record.agentToolbarRight,
    DEFAULT_AGENT_TOOLBAR_TOP
  )
  // Chips that joined the defaults after this layout was saved show up once, in the top row.
  const revision = typeof record.agentToolbarRevision === 'number' ? record.agentToolbarRevision : 0
  for (const added of AGENT_TOOLBAR_REVISIONS.slice(revision + 1).flat()) {
    if (!agentToolbar.includes(added)) agentToolbar = [...agentToolbar, added]
    if (!agentToolbarTop.includes(added)) agentToolbarTop = [...agentToolbarTop, added]
  }
  return {
    ...(defaultShellProfileId !== undefined ? { defaultShellProfileId } : {}),
    view: TERMINAL_VIEWS.includes(record.view as TerminalView)
      ? (record.view as TerminalView)
      : DEFAULT_TOOLBAR_PREFERENCES.view,
    appearance: parseAppearance(record.appearance),
    agentToolbar,
    agentToolbarTop,
    agentToolbarRevision: AGENT_TOOLBAR_REVISION,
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
  // A prompt chip turned on for the first time joins the top row with the folder and branch.
  const top =
    PROMPT_CHIPS.has(item) && !preferences.agentToolbarTop.includes(item)
      ? [...preferences.agentToolbarTop, item]
      : preferences.agentToolbarTop
  return { ...preferences, agentToolbar: next, agentToolbarTop: top }
}

/** Restores the agent toolbar's default chips, order and sides. */
export function resetAgentToolbar(
  preferences: TerminalToolbarPreferences
): TerminalToolbarPreferences {
  return {
    ...preferences,
    agentToolbar: DEFAULT_AGENT_TOOLBAR,
    agentToolbarTop: DEFAULT_AGENT_TOOLBAR_TOP,
  }
}

/** Whether the agent toolbar is laid out as it ships. */
export function isDefaultAgentToolbar(preferences: TerminalToolbarPreferences): boolean {
  // Compared as drawn, row by row: a chip moved away and back leaves the same rows even though
  // the saved list interleaves them differently.
  return AGENT_TOOLBAR_SIDES.every(
    (side) =>
      agentToolbarSide(preferences, side).join() ===
      agentToolbarSide(DEFAULT_TOOLBAR_PREFERENCES, side).join()
  )
}

/** Puts a toolbar item in the top row or the bottom toolbar. */
export function setAgentToolbarSide(
  preferences: TerminalToolbarPreferences,
  item: AgentToolbarItem,
  side: AgentToolbarSide
): TerminalToolbarPreferences {
  const top = preferences.agentToolbarTop.filter((entry) => entry !== item)
  return { ...preferences, agentToolbarTop: side === 'top' ? [...top, item] : top }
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
  const top = agentToolbarSide(preferences, 'top').filter((entry) => entry !== item)
  const bottom = agentToolbarSide(preferences, 'bottom').filter((entry) => entry !== item)
  const target = side === 'top' ? top : bottom
  target.splice(Math.max(0, Math.min(index, target.length)), 0, item)
  return { ...preferences, agentToolbar: [...top, ...bottom], agentToolbarTop: top }
}

/** The visible items of one side, in order. */
export function agentToolbarSide(
  preferences: TerminalToolbarPreferences,
  side: AgentToolbarSide
): readonly AgentToolbarItem[] {
  return preferences.agentToolbar.filter(
    (item) => preferences.agentToolbarTop.includes(item) === (side === 'top')
  )
}

/** Moves a visible agent toolbar item one place earlier (-1) or later (+1) within its side. */
export function moveAgentToolbarItem(
  preferences: TerminalToolbarPreferences,
  item: AgentToolbarItem,
  direction: -1 | 1
): TerminalToolbarPreferences {
  const side: AgentToolbarSide = preferences.agentToolbarTop.includes(item) ? 'top' : 'bottom'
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

const [preferences, setPreferences] = createCurrentSignal<TerminalToolbarPreferences | undefined>()
let savedPreferences: TerminalToolbarPreferences | undefined

// Another window (a pop-out has its own copy) saved them: follow it, or the next change here would
// write this window's old copy back.
let listening = false
function listen(): void {
  if (listening || typeof window === 'undefined') return
  listening = true
  window.addEventListener?.('storage', (event) => {
    if (event.key === null || event.key === STORAGE_KEY) setPreferences(readToolbarPreferences())
  })
}

/**
 * The shared device preferences. Every terminal pane reads the same signal, so
 * changing the toolbar in one pane updates the others without a reload.
 */
export function toolbarPreferences(): TerminalToolbarPreferences {
  listen()
  // Before the first change the saved record is read once and kept here, not written into the
  // signal: a read can happen during render, where Solid 2 forbids writes.
  return preferences() ?? (savedPreferences ??= readToolbarPreferences())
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
