/**
 * Every keyboard chord Adea binds, as plain data. One entry names one chord; handlers bind to an
 * entry by id, and the Help Center and Settings > Keyboard shortcuts are both derived from these
 * entries, so a chord that is listed is a chord that is handled.
 *
 * `scope` says where the chord works: `app` everywhere, `agent` in the Agent view, `dev` in the
 * Dev view. The framework owns the `app` chords (search, settings, sidebar) and keeps their
 * binding; they are listed here so the page shows the whole keyboard. `nativeMenu` is reserved for
 * the desktop menu routing and is not read yet.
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
  group?: Readonly<{ id: string; label: string }>
  nativeMenu?: Readonly<{ menu: string; label: string }>
}>

const paneMove = { id: 'dev.pane-move', label: 'Move the focused pane' } as const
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
  {
    id: 'dev.focus-mode',
    label: 'Toggle focus mode',
    scope: 'dev',
    mod: true,
    shift: true,
    key: 'f',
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
  Partial<Pick<KeyboardEvent, 'metaKey' | 'ctrlKey' | 'shiftKey' | 'altKey'>>

/** The one test for a chord: the key and every modifier must match exactly. */
export function matchShortcut(event: ChordEvent, entry: ShortcutEntry | string): boolean {
  const chord = typeof entry === 'string' ? shortcutEntry(entry) : entry
  if (typeof event.key !== 'string') return false
  return (
    event.key.toLowerCase() === chord.key &&
    Boolean(event.metaKey || event.ctrlKey) === chord.mod &&
    Boolean(event.shiftKey) === Boolean(chord.shift) &&
    Boolean(event.altKey) === Boolean(chord.alt)
  )
}

/** The first chord of `scope` the event matches, or undefined. */
export function matchingShortcut(
  event: ChordEvent,
  scope: ShortcutScope
): ShortcutEntry | undefined {
  return shortcutRegistry.find((entry) => entry.scope === scope && matchShortcut(event, entry))
}

/** The chords a view shows and handles: the view's own, plus the app-wide ones when asked. */
export function shortcutsForView(view: 'agent' | 'dev', includeApp = false): ShortcutEntry[] {
  return shortcutRegistry.filter(
    (entry) => entry.scope === view || (includeApp && entry.scope === 'app')
  )
}

const keyLabels: Readonly<Record<string, string>> = {
  arrowup: '↑',
  arrowdown: '↓',
  arrowleft: '←',
  arrowright: '→',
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
    return group ? { ...row, keys: chordKeys(group.entry, modLabel, group.keys.join('/')) } : row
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
  entries: readonly ShortcutEntry[] = shortcutRegistry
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
