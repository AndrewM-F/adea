/**
 * Every keyboard chord Adea binds, as plain data. One entry names one chord; handlers bind to an
 * entry by id, and the Help Center and Settings > Keyboard shortcuts are both derived from these
 * entries, so a chord that is listed is a chord that is handled.
 *
 * `scope` says where the chord works: `app` everywhere, `agent` in the Agent view, `dev` in the
 * Dev view. The framework handles the `app` chords (search, settings, sidebar) at their default
 * keys; a person's own keys for one reach it through `forwardMovedAppChords`. `nativeMenu` is
 * reserved for the desktop menu routing and is not read yet.
 */
export type ShortcutScope = 'app' | 'agent' | 'dev'

export type ShortcutEntry = Readonly<{
  id: string
  label: string
  scope: ShortcutScope
  /** Cmd on a Mac, Ctrl elsewhere. */
  mod: boolean
  shift?: boolean
  alt?: boolean
  /** `KeyboardEvent.key`, lower-cased. */
  key: string
  /** Chords that read as one row (the four pane-move arrows) share a group. */
  group?: Readonly<{ id: string; label: string; keys?: string }>
  nativeMenu?: Readonly<{ menu: string; label: string }>
}>

const paneMove = { id: 'dev.pane-move', label: 'Move the focused pane' } as const
const paneFocus = { id: 'dev.pane-focus', label: 'Previous or next pane' } as const
// The tab chords act only while Appearance has the Dev tabs on.
const tabFocus = { id: 'dev.tab-focus', label: 'Previous or next tab' } as const
const tabGo = { id: 'dev.tab-go', label: 'Go to tab', keys: '1–9' } as const
const channelMove = { id: 'agent.channel-move', label: 'Move between channels' } as const

export const shortcutRegistry: readonly ShortcutEntry[] = [
  { id: 'app.search', label: 'Search the workspace', scope: 'app', mod: true, key: 'k' },
  { id: 'app.settings', label: 'Open Settings', scope: 'app', mod: true, key: ',' },
  { id: 'app.sidebar', label: 'Toggle the sidebar', scope: 'app', mod: true, key: 'b' },
  {
    id: 'agent.search-conversation',
    label: 'Search the conversation',
    scope: 'agent',
    mod: true,
    key: 'f',
  },
  {
    id: 'agent.mark-all-read',
    label: 'Mark everything as read',
    scope: 'agent',
    mod: true,
    shift: true,
    key: 'a',
  },
  {
    id: 'agent.mark-unread',
    label: 'Mark the channel unread',
    scope: 'agent',
    mod: true,
    shift: true,
    key: 'u',
  },
  {
    id: 'agent.focus-composer',
    label: 'Focus the composer',
    scope: 'agent',
    mod: true,
    shift: true,
    key: 'm',
  },
  {
    id: 'agent.channel-previous',
    label: 'Previous channel',
    scope: 'agent',
    mod: false,
    alt: true,
    key: 'arrowup',
    group: channelMove,
  },
  {
    id: 'agent.channel-next',
    label: 'Next channel',
    scope: 'agent',
    mod: false,
    alt: true,
    key: 'arrowdown',
    group: channelMove,
  },
  // The terminal chords follow the terminals and multiplexers people already know (iTerm, Ghostty,
  // tmux, Zellij, Herdr): T opens, D splits, W closes, the brackets walk the panes.
  { id: 'dev.new-terminal', label: 'New terminal', scope: 'dev', mod: true, key: 't' },
  {
    id: 'dev.new-agent-terminal',
    label: 'New agent terminal',
    scope: 'dev',
    mod: true,
    alt: true,
    key: 't',
  },
  { id: 'dev.split-right', label: 'Split right', scope: 'dev', mod: true, key: 'd' },
  {
    id: 'dev.split-down',
    label: 'Split down',
    scope: 'dev',
    mod: true,
    shift: true,
    key: 'd',
  },
  {
    id: 'dev.float-pane',
    label: 'Float the focused pane',
    scope: 'dev',
    mod: true,
    alt: true,
    key: 'enter',
  },
  {
    id: 'dev.zoom-pane',
    label: 'Zoom the focused pane',
    scope: 'dev',
    mod: true,
    shift: true,
    key: 'enter',
  },
  { id: 'dev.close-pane', label: 'Close the focused pane', scope: 'dev', mod: true, key: 'w' },
  {
    id: 'dev.reopen-pane',
    label: 'Reopen the last closed pane',
    scope: 'dev',
    mod: true,
    shift: true,
    key: 't',
  },
  {
    id: 'dev.pane-previous',
    label: 'Previous pane',
    scope: 'dev',
    mod: true,
    key: '[',
    group: paneFocus,
  },
  {
    id: 'dev.pane-next',
    label: 'Next pane',
    scope: 'dev',
    mod: true,
    key: ']',
    group: paneFocus,
  },
  {
    id: 'dev.tab-previous',
    label: 'Previous tab',
    scope: 'dev',
    mod: true,
    shift: true,
    key: '{',
    group: tabFocus,
  },
  {
    id: 'dev.tab-next',
    label: 'Next tab',
    scope: 'dev',
    mod: true,
    shift: true,
    key: '}',
    group: tabFocus,
  },
  ...Array.from({ length: 9 }, (_, index): ShortcutEntry => ({
    id: `dev.tab-${index + 1}`,
    label: `Go to tab ${index + 1}`,
    scope: 'dev',
    mod: true,
    key: String(index + 1),
    group: tabGo,
  })),
  { id: 'dev.new-session', label: 'New session', scope: 'dev', mod: true, key: 'n' },
  {
    id: 'dev.focus-mode',
    label: 'Toggle focus mode',
    scope: 'dev',
    mod: true,
    shift: true,
    key: 'f',
  },
  { id: 'dev.quick-open', label: 'Open a file', scope: 'dev', mod: true, key: 'p' },
  {
    id: 'dev.new-worktree',
    label: 'New worktree',
    scope: 'dev',
    mod: true,
    shift: true,
    key: 'n',
  },
  // The browser chords follow Chrome's own (Cmd/Ctrl+Shift+C picks an element) and work while
  // the browser is open, from anywhere in the view but a program in a terminal.
  {
    id: 'dev.browser-pick',
    label: 'Select an element in the browser',
    scope: 'dev',
    mod: true,
    shift: true,
    key: 'c',
  },
  {
    id: 'dev.browser-screenshot',
    label: 'Send a browser screenshot to chat',
    scope: 'dev',
    mod: true,
    shift: true,
    key: 's',
  },
  {
    id: 'dev.browser-full-page',
    label: 'Send the whole page to chat',
    scope: 'dev',
    mod: true,
    alt: true,
    key: 's',
  },
  {
    id: 'dev.browser-annotate',
    label: 'Annotate the browser page',
    scope: 'dev',
    mod: true,
    alt: true,
    key: 'a',
  },
  {
    id: 'dev.pane-move-left',
    label: 'Move the focused pane left',
    scope: 'dev',
    mod: true,
    alt: true,
    key: 'arrowleft',
    group: paneMove,
  },
  {
    id: 'dev.pane-move-right',
    label: 'Move the focused pane right',
    scope: 'dev',
    mod: true,
    alt: true,
    key: 'arrowright',
    group: paneMove,
  },
  {
    id: 'dev.pane-move-up',
    label: 'Move the focused pane up',
    scope: 'dev',
    mod: true,
    alt: true,
    key: 'arrowup',
    group: paneMove,
  },
  {
    id: 'dev.pane-move-down',
    label: 'Move the focused pane down',
    scope: 'dev',
    mod: true,
    alt: true,
    key: 'arrowdown',
    group: paneMove,
  },
]

// ── Rebinding ───────────────────────────────────────────────────────────────────────────────────
// A person can move any chord to other keys. The choice is a device preference kept in
// `localStorage`; the defaults above never change. A group that reads as one row (the four
// pane-move arrows, Go to tab 1–9) moves as one: its modifiers change and each chord keeps its key.

const OVERRIDES_KEY = 'adea:shortcut-overrides:v1'

type Chord = Readonly<Pick<ShortcutEntry, 'mod' | 'shift' | 'alt' | 'key'>>

// The state lives on `globalThis` because the registry reaches the page more than once (the
// handlers load it with the Dev view, Settings with the workspace UI); one shared copy means a
// change made in Settings is the chord every handler sees at once.
type RebindState = {
  overrides: Map<string, Chord>
  listeners: Set<() => void>
  loaded: boolean
  effective: readonly ShortcutEntry[] | undefined
}
const STATE_KEY = Symbol.for('adea.dev-view.shortcut-rebinding')
const state: RebindState = ((globalThis as Record<symbol, unknown>)[STATE_KEY] ??= {
  overrides: new Map<string, Chord>(),
  listeners: new Set<() => void>(),
  loaded: false,
  effective: undefined,
}) as RebindState

function storage(): Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | undefined {
  try {
    return typeof localStorage === 'undefined' ? undefined : localStorage
  } catch {
    return undefined
  }
}

/** The chords one row of the Keyboard page stands for: one chord, or every chord of a group. */
function membersOf(id: string): readonly ShortcutEntry[] {
  return shortcutRegistry.filter((entry) => entry.id === id || entry.group?.id === id)
}

// With Shift held the bracket keys report their braces, so a group member that gains or loses
// Shift is matched by the key the keyboard then reports.
const shiftedKeys: Readonly<Record<string, string>> = { '[': '{', ']': '}' }
const unshiftedKeys: Readonly<Record<string, string>> = { '{': '[', '}': ']' }
const keyWithShift = (key: string, shift: boolean) =>
  (shift ? shiftedKeys[key] : unshiftedKeys[key]) ?? key

/** Keys that never make a chord: they edit, move focus or end a gesture rather than trigger it. */
const RESERVED_KEYS = new Set([
  'escape',
  'tab',
  'enter',
  'backspace',
  'delete',
  ' ',
  'shift',
  'control',
  'alt',
  'meta',
  'capslock',
  'dead',
  'unidentified',
])

function readChord(value: unknown): Chord | undefined {
  if (!value || typeof value !== 'object') return undefined
  const { mod, shift, alt, key } = value as Record<string, unknown>
  if (typeof key !== 'string' || key.length === 0 || key.length > 16) return undefined
  if (typeof mod !== 'boolean') return undefined
  return {
    mod,
    key: key.toLowerCase(),
    ...(shift === true ? { shift: true } : {}),
    ...(alt === true ? { alt: true } : {}),
  }
}

function load(): void {
  if (state.loaded) return
  state.loaded = true
  try {
    const raw: unknown = JSON.parse(storage()?.getItem(OVERRIDES_KEY) ?? 'null')
    if (!raw || typeof raw !== 'object') return
    for (const [id, value] of Object.entries(raw)) {
      const entry = shortcutRegistry.find((candidate) => candidate.id === id)
      const chord = readChord(value)
      if (entry && chord && chordProblem(chord) === undefined) state.overrides.set(id, chord)
    }
  } catch {
    // Unreadable saved choices mean the defaults.
  }
}

function persist(): void {
  try {
    if (state.overrides.size === 0) storage()?.removeItem(OVERRIDES_KEY)
    else storage()?.setItem(OVERRIDES_KEY, JSON.stringify(Object.fromEntries(state.overrides)))
  } catch {
    // The choice still applies for this session.
  }
  state.effective = undefined
  for (const listener of state.listeners) listener()
}

/** A chord needs the modifier key or Alt, so plain typing is never taken. */
function chordProblem(chord: Chord): string | undefined {
  if (RESERVED_KEYS.has(chord.key)) return 'That key cannot be used in a shortcut.'
  if (!chord.mod && !chord.alt) return 'Use ⌘/Ctrl or Alt with the key, so typing is not affected.'
  return undefined
}

const sameChord = (a: Chord, b: Chord) =>
  a.key === b.key &&
  a.mod === b.mod &&
  Boolean(a.shift) === Boolean(b.shift) &&
  Boolean(a.alt) === Boolean(b.alt)

/** The registry with the person's choices applied. */
export function effectiveShortcuts(): readonly ShortcutEntry[] {
  load()
  state.effective ??= shortcutRegistry.map((entry) => {
    const chord = state.overrides.get(entry.id)
    return chord ? { ...entry, ...chord, shift: chord.shift, alt: chord.alt } : entry
  })
  return state.effective
}

/** Whether a chord (or any chord of a group) was moved from its default. */
export function isShortcutChanged(id: string): boolean {
  load()
  return membersOf(id).some((entry) => state.overrides.has(entry.id))
}

export type RebindResult = Readonly<{ ok: true }> | Readonly<{ ok: false; reason: string }>

/**
 * Moves one chord, or a group's chords. Refused when the keys are unusable, the id names no chord,
 * or another chord that can be active in the same place already uses them; the refusal names what
 * to do. A group takes the chord's modifiers and each of its chords keeps its own key.
 */
export function setShortcutChord(id: string, chord: Chord): RebindResult {
  load()
  const members = membersOf(id)
  if (members.length === 0) return { ok: false, reason: 'That shortcut cannot be changed.' }
  const normalized = readChord(chord)
  if (!normalized) return { ok: false, reason: 'That key cannot be used in a shortcut.' }
  const group = members.length > 1 || members[0]!.id !== id
  const next = members.map((entry) => {
    const key = group ? keyWithShift(entry.key, Boolean(normalized.shift)) : normalized.key
    const moved: Chord = {
      mod: normalized.mod,
      key,
      ...(normalized.shift ? { shift: true } : {}),
      ...(normalized.alt ? { alt: true } : {}),
    }
    return { entry, chord: moved }
  })
  const ids = new Set(members.map((entry) => entry.id))
  for (const { entry, chord: moved } of next) {
    const problem = chordProblem(moved)
    if (problem) return { ok: false, reason: problem }
    const clash = effectiveShortcuts().find(
      (other) =>
        !ids.has(other.id) &&
        sameChord(other, moved) &&
        (other.scope === entry.scope || other.scope === 'app' || entry.scope === 'app')
    )
    if (clash) return { ok: false, reason: `Already used by “${clash.label}”.` }
  }
  for (const { entry, chord: moved } of next) {
    if (sameChord(entry, moved)) state.overrides.delete(entry.id)
    else state.overrides.set(entry.id, moved)
  }
  persist()
  return { ok: true }
}

/** Puts one chord (or a group's chords) back to its default, or every chord when no id is given. */
export function resetShortcuts(id?: string): void {
  load()
  if (id === undefined) state.overrides = new Map()
  else for (const entry of membersOf(id)) state.overrides.delete(entry.id)
  persist()
}

/** Calls `listener` after any change; returns the way to stop. */
export function subscribeShortcuts(listener: () => void): () => void {
  state.listeners.add(listener)
  return () => state.listeners.delete(listener)
}

export const shortcutScopeLabels: Readonly<Record<ShortcutScope, string>> = {
  app: 'Everywhere',
  agent: 'Agent view',
  dev: 'Dev view',
}

export function shortcutEntry(id: string): ShortcutEntry {
  const entry = shortcutRegistry.find((candidate) => candidate.id === id)
  if (!entry) throw new Error(`Unknown shortcut ${id}`)
  return entry
}

type ChordEvent = Pick<KeyboardEvent, 'key'> &
  Partial<Pick<KeyboardEvent, 'metaKey' | 'ctrlKey' | 'shiftKey' | 'altKey' | 'code'>>

/**
 * The key a chord is matched and saved by, lower-cased. With Alt held, macOS reports the character
 * the layout types (Alt+T is `†`), so a letter or digit is read from the physical key instead; with
 * Shift held a digit reports its symbol (Shift+1 is `!`), so a digit is read the same way.
 */
export function chordKeyOf(event: ChordEvent): string {
  if (typeof event.code === 'string') {
    if (event.altKey) {
      const physical = /^(?:Key([A-Z])|Digit(\d))$/.exec(event.code)
      if (physical) return (physical[1] ?? physical[2] ?? '').toLowerCase()
    }
    if (event.shiftKey) {
      const digit = /^Digit(\d)$/.exec(event.code)
      if (digit) return digit[1]!
    }
  }
  return event.key.toLowerCase()
}

/** The one test for a chord: the key and every modifier must match exactly. */
export function matchShortcut(event: ChordEvent, entry: ShortcutEntry | string): boolean {
  const id = typeof entry === 'string' ? entry : entry.id
  const chord = effectiveShortcuts().find((candidate) => candidate.id === id) ?? shortcutEntry(id)
  return matchesChord(event, chord)
}

const matchesChord = (event: ChordEvent, chord: Chord) =>
  typeof event.key === 'string' &&
  chordKeyOf(event) === chord.key &&
  Boolean(event.metaKey || event.ctrlKey) === chord.mod &&
  Boolean(event.shiftKey) === Boolean(chord.shift) &&
  Boolean(event.altKey) === Boolean(chord.alt)

/** The first chord of `scope` the event matches, or undefined. */
export function matchingShortcut(
  event: ChordEvent,
  scope: ShortcutScope
): ShortcutEntry | undefined {
  return effectiveShortcuts().find((entry) => entry.scope === scope && matchShortcut(event, entry))
}

/** The chords a view shows and handles: the view's own, plus the app-wide ones when asked. */
export function shortcutsForView(view: 'agent' | 'dev', includeApp = false): ShortcutEntry[] {
  return effectiveShortcuts().filter(
    (entry) => entry.scope === view || (includeApp && entry.scope === 'app')
  )
}

const keyLabels: Readonly<Record<string, string>> = {
  arrowup: '↑',
  arrowdown: '↓',
  arrowleft: '←',
  arrowright: '→',
  enter: '↩',
  // With Shift held the bracket keys report their braces; the row names the key.
  '{': '[',
  '}': ']',
}

/**
 * A chord as the keys a tooltip draws, in the platform's order: ⌥⇧⌘D on a Mac (`modLabel` ⌘),
 * Ctrl Shift Alt D elsewhere. Reads the person's own binding when they changed it.
 */
export function chordCaps(id: string, modLabel: string): string[] {
  const entry = effectiveShortcuts().find((candidate) => candidate.id === id) ?? shortcutEntry(id)
  const key = keyLabel(entry)
  if (modLabel === '⌘')
    return [
      ...(entry.alt ? ['⌥'] : []),
      ...(entry.shift ? ['⇧'] : []),
      ...(entry.mod ? ['⌘'] : []),
      key,
    ]
  return chordKeys(entry, modLabel, key)
}

function keyLabel(entry: ShortcutEntry): string {
  return keyLabels[entry.key] ?? entry.key.toUpperCase()
}

export type ShortcutRow = Readonly<{
  id: string
  label: string
  keys: readonly string[]
  /** Other chords in the same view that use the same keys. */
  conflicts: readonly string[]
}>

/**
 * One row per chord, or per group of chords that read as one (the four pane-move arrows show as
 * `←/→/↑/↓`). `modLabel` is the platform's name for the modifier key (⌘ or Ctrl).
 */
export function shortcutRows(entries: readonly ShortcutEntry[], modLabel: string): ShortcutRow[] {
  const rows: ShortcutRow[] = []
  const grouped = new Map<string, { entry: ShortcutEntry; keys: string[] }>()
  for (const entry of entries) {
    const groupId = entry.group?.id
    if (groupId === undefined) {
      rows.push({
        id: entry.id,
        label: entry.label,
        keys: chordKeys(entry, modLabel, keyLabel(entry)),
        conflicts: [],
      })
      continue
    }
    const existing = grouped.get(groupId)
    if (existing) existing.keys.push(keyLabel(entry))
    else {
      grouped.set(groupId, { entry, keys: [keyLabel(entry)] })
      rows.push({ id: groupId, label: entry.group!.label, keys: [], conflicts: [] })
    }
  }
  return rows.map((row) => {
    const group = grouped.get(row.id)
    return group
      ? {
          ...row,
          keys: chordKeys(group.entry, modLabel, group.entry.group?.keys ?? group.keys.join('/')),
        }
      : row
  })
}

function chordKeys(entry: ShortcutEntry, modLabel: string, key: string): string[] {
  return [
    ...(entry.mod ? [modLabel] : []),
    ...(entry.shift ? ['⇧'] : []),
    ...(entry.alt ? ['Alt'] : []),
    key,
  ]
}

/** Pairs of chords that share keys and can both be active in one view (the app chords always are). */
export function shortcutConflicts(
  entries: readonly ShortcutEntry[] = effectiveShortcuts()
): ReadonlyMap<string, readonly string[]> {
  const found = new Map<string, string[]>()
  for (const a of entries) {
    for (const b of entries) {
      if (a.id === b.id) continue
      const sameKeys =
        a.key === b.key &&
        a.mod === b.mod &&
        Boolean(a.shift) === Boolean(b.shift) &&
        Boolean(a.alt) === Boolean(b.alt)
      const overlap = a.scope === b.scope || a.scope === 'app' || b.scope === 'app'
      if (sameKeys && overlap) found.set(a.id, [...(found.get(a.id) ?? []), b.id])
    }
  }
  return found
}

/**
 * The framework handles the app-wide chords (search, settings, sidebar) at their default keys.
 * Once a person moves one, this listens first: their keys are passed on to the framework as the
 * default chord, and the default keys themselves are marked handled so the framework skips them.
 * Returns the way to stop.
 */
export function forwardMovedAppChords(target: Window = window): () => void {
  const forwarded = new WeakSet<Event>()
  const onKeyDown = (event: KeyboardEvent) => {
    if (forwarded.has(event) || event.defaultPrevented) return
    for (const entry of shortcutRegistry) {
      if (entry.scope !== 'app' || !isShortcutChanged(entry.id)) continue
      const moved = effectiveShortcuts().find((candidate) => candidate.id === entry.id) ?? entry
      if (matchesChord(event, moved)) {
        event.preventDefault()
        const mac = event.metaKey
        const replay = new KeyboardEvent('keydown', {
          key: entry.key,
          metaKey: entry.mod && mac,
          ctrlKey: entry.mod && !mac,
          shiftKey: Boolean(entry.shift),
          altKey: Boolean(entry.alt),
          repeat: event.repeat,
          bubbles: true,
          cancelable: true,
          composed: true,
        })
        forwarded.add(replay)
        ;(event.target ?? target).dispatchEvent(replay)
        return
      }
      if (matchesChord(event, entry)) {
        event.preventDefault()
        return
      }
    }
  }
  target.addEventListener('keydown', onKeyDown, { capture: true })
  return () => target.removeEventListener('keydown', onKeyDown, { capture: true })
}

/**
 * The toast stack's focus hotkey, in ui-sdk's `shortcut` form. A chord that holds only Alt and T
 * would sit next to New agent terminal (⌘⌥T); Shift keeps the two apart. ui-sdk matches the
 * modifiers exactly, so ⌘⌥T never also pulls focus out of the pane.
 */
export const TOAST_REGION_HOTKEY = 'alt+shift+t'
