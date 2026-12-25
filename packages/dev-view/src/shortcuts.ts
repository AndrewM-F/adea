/**
 * Every keyboard shortcut Adea binds, as plain data. One definition names one action; handlers bind
 * to it by id, and the Help Center and Settings > Keyboard shortcuts are both derived from these
 * definitions, so a shortcut that is listed is a shortcut that is handled, and every one of them can
 * be moved or turned off.
 *
 * Defaults follow each platform's own conventions rather than one chord with Cmd swapped for Ctrl:
 * a Mac uses ⌘, while Windows and Linux use Ctrl+Shift for the terminal and pane chords (the
 * convention of Windows Terminal, GNOME Terminal, Ghostty and VS Code's terminal), because a bare
 * Ctrl+letter belongs to the program in the terminal. Defaults also stay clear of the chords the
 * operating system or a common desktop takes first (see `./system-shortcuts`).
 *
 * `scope` says where a shortcut works: `app` everywhere, `agent` in the Agent view, `dev` in the Dev
 * view, `focus` only while one list or panel has keyboard focus (`surface` names which). The
 * framework handles search and the sidebar at their default keys; a person's own keys for one reach
 * it through `forwardMovedAppChords`.
 *
 * A person's changes are a device preference: they are kept in this device's `localStorage` only,
 * never synced to an account, and saved with the platform they were made on, so keys chosen on a
 * Mac are never applied on a Linux or Windows machine.
 */
import { systemShortcutOwner } from './system-shortcuts'

export type ShortcutScope = 'app' | 'agent' | 'dev' | 'focus'
export type ShortcutPlatform = 'mac' | 'windows' | 'linux'

/** One chord. `meta` is ⌘ on a Mac, the Windows key on Windows and Super on Linux. */
export type Chord = Readonly<{
  /** `KeyboardEvent.key`, lower-cased, as `chordKeyOf` reads it. */
  key: string
  ctrl?: boolean
  meta?: boolean
  alt?: boolean
  shift?: boolean
}>

/**
 * A chord as an edit names it. `mod` is the platform's primary modifier (⌘ on a Mac, Ctrl
 * elsewhere), so a caller that does not care which one it is can say so.
 */
export type ChordInput = Chord & Readonly<{ mod?: boolean }>

/**
 * A default written as text: `mod+shift+t`, `ctrl+alt+enter`, `alt+arrowup`, `f2`. `mod` is ⌘ on a
 * Mac and Ctrl elsewhere; `cmd`/`super`/`win` all mean the meta key. `null` means no default.
 */
type KeySpec = string | null
type PlatformKeys =
  | KeySpec
  | Readonly<{ mac?: KeySpec; windows?: KeySpec; linux?: KeySpec; other?: KeySpec }>

type Group = Readonly<{ id: string; label: string; keys?: string }>

export type ShortcutDefinition = Readonly<{
  id: string
  label: string
  scope: ShortcutScope
  /** For `focus` shortcuts: the list or panel that must have focus. Chords on different surfaces never clash. */
  surface?: string
  /** The default chord per platform. */
  keys: PlatformKeys
  /** Shortcuts that read as one row (the four pane-move arrows) share a group. */
  group?: Group
  /** A single key with no modifier is allowed (only where a list or panel has focus). */
  plain?: boolean
  /**
   * `only`: the terminal pane's own keys, acting only while a terminal has focus. `never`: keys that
   * never act from a terminal. The two can share keys, since they are never active together.
   */
  terminal?: 'only' | 'never'
}>

/** A definition resolved for this device: its default and the chord in effect (`null` when off). */
export type ShortcutEntry = ShortcutDefinition &
  Readonly<{
    chord: Chord | null
    defaultChord: Chord | null
  }>

const paneMove = { id: 'dev.pane-move', label: 'Move the focused pane' } as const
const paneFocus = { id: 'dev.pane-focus', label: 'Previous or next pane' } as const
const paneFocusDirection = {
  id: 'dev.pane-focus-direction',
  label: 'Focus the pane in a direction',
} as const
const paneResize = { id: 'dev.pane-resize', label: 'Resize the focused pane' } as const
// The tab chords act only while Appearance has the Dev tabs on.
const tabFocus = { id: 'dev.tab-focus', label: 'Previous or next tab' } as const
const tabGo = { id: 'dev.tab-go', label: 'Go to tab', keys: '1–9' } as const
const railGo = { id: 'app.rail-go', label: 'Go to a rail view', keys: '1–9' } as const
const channelMove = { id: 'agent.channel-move', label: 'Move between channels' } as const
const blockStep = { id: 'dev.terminal-block', label: 'Previous or next command block' } as const
const railMove = { id: 'focus.rail-move', label: 'Move a rail view up or down' } as const
const widgetMove = { id: 'focus.home-widget-move', label: 'Move a Home widget' } as const
const hunkStep = { id: 'focus.diff-hunk', label: 'Previous or next change' } as const
const fileStep = { id: 'focus.diff-file', label: 'Previous or next file' } as const

/**
 * Why Close Pane (its button and ⌘W) does nothing on a session's last terminal pane: a session
 * keeps at least one terminal, so ending it means closing the session.
 */
export const LAST_TERMINAL_CLOSE_HINT = 'Close the session to end its last terminal'

const mac = (macKeys: KeySpec, other: KeySpec): PlatformKeys => ({ mac: macKeys, other })

export const shortcutRegistry: readonly ShortcutDefinition[] = [
  // ── Everywhere ──────────────────────────────────────────────────────────────────────────────
  { id: 'app.search', label: 'Search the workspace', scope: 'app', keys: 'mod+k' },
  { id: 'app.settings', label: 'Open Settings', scope: 'app', keys: 'mod+,' },
  { id: 'app.sidebar', label: 'Toggle the sidebar', scope: 'app', keys: 'mod+b' },
  // Alt+T alone would sit next to New agent terminal (⌘⌥T); Shift keeps the two apart.
  { id: 'app.toast-focus', label: 'Focus notifications', scope: 'app', keys: 'alt+shift+t' },
  // Slack, GitHub and Linear open their shortcut list on ⌘/ (⌘⇧/ is the macOS Help menu).
  { id: 'app.help', label: 'Open the Help Center', scope: 'app', keys: 'mod+/' },
  // The rail's views in order, Home first, the way a tiling desktop goes to workspace N
  // (Hyprland Super+1–9, AeroSpace Alt+1–9). ⌘1–9 and Alt+1–9 already go to Dev tabs.
  ...Array.from({ length: 9 }, (_, index): ShortcutDefinition => ({
    id: `app.rail-${index + 1}`,
    label: `Go to rail view ${index + 1}`,
    scope: 'app',
    keys: mac(`ctrl+cmd+${index + 1}`, `ctrl+shift+${index + 1}`),
    group: railGo,
  })),

  // ── Agent view ──────────────────────────────────────────────────────────────────────────────
  {
    id: 'agent.search-conversation',
    label: 'Search the conversation',
    scope: 'agent',
    keys: 'mod+f',
  },
  {
    id: 'agent.mark-all-read',
    label: 'Mark everything as read',
    scope: 'agent',
    keys: 'mod+shift+a',
  },
  {
    id: 'agent.mark-unread',
    label: 'Mark the channel unread',
    scope: 'agent',
    // Ctrl+Shift+U is IBus's Unicode entry on Linux desktops, so it never reaches an app there.
    keys: { mac: 'cmd+shift+u', windows: 'ctrl+shift+u', linux: 'alt+shift+u' },
  },
  { id: 'agent.focus-composer', label: 'Focus the composer', scope: 'agent', keys: 'mod+shift+m' },
  {
    id: 'agent.channel-previous',
    label: 'Previous channel',
    scope: 'agent',
    keys: 'alt+arrowup',
    group: channelMove,
  },
  {
    id: 'agent.channel-next',
    label: 'Next channel',
    scope: 'agent',
    keys: 'alt+arrowdown',
    group: channelMove,
  },

  // ── Dev view ────────────────────────────────────────────────────────────────────────────────
  // A Mac follows iTerm, Ghostty and Herdr (⌘T opens a tab, ⌘D splits, ⌘W closes, ⌘[ ⌘] walk the
  // panes). A new tab runs the default harness, as the tab bar's + does; ⌘N does the same.
  // Windows and Linux follow their terminals: Ctrl+Shift with the same letters, so a bare Ctrl key
  // (Ctrl+W deletes a word, Ctrl+D ends input, Ctrl+T transposes) stays the program's.
  {
    id: 'dev.new-terminal',
    label: 'New tab',
    scope: 'dev',
    keys: mac('cmd+t', 'ctrl+shift+t'),
  },
  {
    // The id predates the swap: ⌘T became the + (default harness), this one the plain shell.
    id: 'dev.new-agent-terminal',
    label: 'New shell tab',
    scope: 'dev',
    keys: mac('cmd+alt+t', 'ctrl+shift+a'),
  },
  { id: 'dev.split-right', label: 'Split right', scope: 'dev', keys: mac('cmd+d', 'ctrl+shift+d') },
  {
    id: 'dev.split-down',
    label: 'Split down',
    scope: 'dev',
    keys: mac('cmd+shift+d', 'alt+shift+d'),
  },
  {
    id: 'dev.float-pane',
    label: 'Float the focused pane',
    scope: 'dev',
    keys: mac('cmd+alt+enter', 'ctrl+alt+enter'),
  },
  {
    id: 'dev.zoom-pane',
    label: 'Zoom the focused pane',
    scope: 'dev',
    keys: mac('cmd+shift+enter', 'ctrl+shift+enter'),
  },
  {
    id: 'dev.close-pane',
    label: 'Close the focused pane',
    scope: 'dev',
    keys: mac('cmd+w', 'ctrl+shift+w'),
  },
  {
    id: 'dev.reopen-pane',
    label: 'Reopen the last closed pane',
    scope: 'dev',
    keys: mac('cmd+shift+t', 'ctrl+shift+r'),
  },
  {
    id: 'dev.pane-previous',
    label: 'Previous pane',
    scope: 'dev',
    keys: mac('cmd+[', 'ctrl+shift+pageup'),
    group: paneFocus,
  },
  {
    id: 'dev.pane-next',
    label: 'Next pane',
    scope: 'dev',
    keys: mac('cmd+]', 'ctrl+shift+pagedown'),
    group: paneFocus,
  },
  {
    id: 'dev.tab-previous',
    label: 'Previous tab',
    scope: 'dev',
    keys: mac('cmd+shift+[', 'ctrl+pageup'),
    group: tabFocus,
  },
  {
    id: 'dev.tab-next',
    label: 'Next tab',
    scope: 'dev',
    keys: mac('cmd+shift+]', 'ctrl+pagedown'),
    group: tabFocus,
  },
  ...Array.from({ length: 9 }, (_, index): ShortcutDefinition => ({
    id: `dev.tab-${index + 1}`,
    label: `Go to tab ${index + 1}`,
    scope: 'dev',
    keys: mac(`cmd+${index + 1}`, `alt+${index + 1}`),
    group: tabGo,
  })),
  { id: 'dev.new-session', label: 'New session', scope: 'dev', keys: mac('cmd+n', 'ctrl+shift+n') },
  // Ghostty closes a tab on ⌥⌘W; ⌘W and Ctrl+Shift+W already close the pane.
  {
    id: 'dev.close-session',
    label: 'Close the session',
    scope: 'dev',
    keys: mac('cmd+alt+w', 'alt+shift+w'),
  },
  {
    id: 'dev.rename-session',
    label: 'Rename the session',
    scope: 'dev',
    keys: mac('cmd+shift+r', 'alt+shift+r'),
  },
  {
    // The keyboard's way to what a double click on the pane's title does.
    id: 'dev.rename-pane',
    label: 'Rename the focused pane',
    scope: 'dev',
    keys: mac('cmd+alt+r', 'ctrl+shift+f2'),
  },
  {
    id: 'dev.new-worktree',
    label: 'New worktree',
    scope: 'dev',
    keys: mac('cmd+shift+n', 'alt+shift+n'),
  },
  {
    id: 'dev.focus-mode',
    label: 'Toggle focus mode',
    scope: 'dev',
    keys: mac('cmd+shift+f', 'ctrl+shift+z'),
  },
  // Ctrl+P is the shell's previous-history, so Open a file never acts from a terminal.
  { id: 'dev.quick-open', label: 'Open a file', scope: 'dev', keys: 'mod+p', terminal: 'never' },
  // VS Code's Explorer and Source Control chords. Ctrl+Shift+E/G stay with a terminal there.
  {
    id: 'dev.files-toggle',
    label: 'Show or hide Files',
    scope: 'dev',
    keys: 'mod+shift+x',
    terminal: 'never',
  },
  { id: 'dev.git-show', label: 'Show Git', scope: 'dev', keys: 'ctrl+shift+g', terminal: 'never' },
  {
    id: 'dev.project-actions',
    label: 'Project actions',
    scope: 'dev',
    keys: mac('cmd+shift+j', 'alt+shift+o'),
  },
  {
    id: 'dev.terminal-search',
    label: 'Find in the terminal',
    scope: 'dev',
    keys: mac('cmd+f', 'ctrl+shift+f'),
    terminal: 'only',
  },
  {
    id: 'dev.terminal-copy',
    label: 'Copy the terminal selection',
    scope: 'dev',
    keys: mac('cmd+c', 'ctrl+shift+c'),
    terminal: 'only',
  },
  {
    // Tab, Shift+Tab and Escape belong to the program, so leaving by keyboard needs its own key.
    id: 'dev.terminal-leave',
    label: 'Leave the terminal',
    scope: 'dev',
    keys: 'ctrl+shift+m',
    terminal: 'only',
  },
  {
    id: 'dev.terminal-block-previous',
    label: 'Previous command block',
    scope: 'dev',
    keys: mac('cmd+arrowup', 'ctrl+shift+arrowup'),
    group: blockStep,
    terminal: 'only',
  },
  {
    id: 'dev.terminal-block-next',
    label: 'Next command block',
    scope: 'dev',
    keys: mac('cmd+arrowdown', 'ctrl+shift+arrowdown'),
    group: blockStep,
    terminal: 'only',
  },
  {
    id: 'dev.editor-tab-previous',
    label: 'Previous open file',
    scope: 'dev',
    keys: 'ctrl+shift+tab',
    terminal: 'never',
  },
  {
    id: 'dev.editor-tab-next',
    label: 'Next open file',
    scope: 'dev',
    keys: 'ctrl+tab',
    terminal: 'never',
  },
  // The browser chords follow Chrome's own (Cmd/Ctrl+Shift+C picks an element) and work while the
  // browser is open, from anywhere in the view but a program in a terminal.
  {
    id: 'dev.browser-pick',
    label: 'Select an element in the browser',
    scope: 'dev',
    keys: 'mod+shift+c',
    terminal: 'never',
  },
  {
    id: 'dev.browser-screenshot',
    label: 'Send a browser screenshot to chat',
    scope: 'dev',
    keys: 'mod+shift+s',
    terminal: 'never',
  },
  {
    id: 'dev.browser-full-page',
    label: 'Send the whole page to chat',
    scope: 'dev',
    keys: mac('cmd+alt+s', 'alt+shift+s'),
    terminal: 'never',
  },
  {
    id: 'dev.browser-annotate',
    label: 'Annotate the browser page',
    scope: 'dev',
    keys: mac('cmd+alt+a', 'alt+shift+a'),
    terminal: 'never',
  },
  ...(
    [
      ['left', 'Move the focused pane left'],
      ['right', 'Move the focused pane right'],
      ['up', 'Move the focused pane up'],
      ['down', 'Move the focused pane down'],
    ] as const
  ).map(([direction, label]): ShortcutDefinition => ({
    id: `dev.pane-move-${direction}`,
    label,
    scope: 'dev',
    // Ctrl+Alt+arrows switch workspaces on GNOME and KDE and rotate the screen on some Windows
    // drivers, and GNOME moves windows on Ctrl+Shift+Alt+arrows, so Windows and Linux use
    // Alt+Shift. A Mac adds ⇧ to the focus chord, as tiling desktops add Shift to move.
    keys: mac(`cmd+alt+shift+arrow${direction}`, `alt+shift+arrow${direction}`),
    group: paneMove,
  })),
  ...(['left', 'right', 'up', 'down'] as const).map((direction): ShortcutDefinition => ({
    id: `dev.pane-focus-${direction}`,
    label: `Focus the pane ${direction === 'up' ? 'above' : direction === 'down' ? 'below' : `on the ${direction}`}`,
    scope: 'dev',
    // iTerm2, Ghostty and VS Code's terminal on a Mac; Windows Terminal, zellij and VS Code's
    // terminal on Windows and Linux.
    keys: mac(`cmd+alt+arrow${direction}`, `alt+arrow${direction}`),
    group: paneFocusDirection,
  })),
  ...(
    [
      ['left', 'h'],
      ['right', 'l'],
      ['up', 'k'],
      ['down', 'j'],
    ] as const
  ).map(([direction, vim]): ShortcutDefinition => ({
    id: `dev.pane-resize-${direction}`,
    label: `Move the pane divider ${direction}`,
    scope: 'dev',
    // ⌃⌘arrows move the divider in iTerm2, Ghostty and VS Code. Windows takes WezTerm's
    // Ctrl+Shift+Alt+arrows; GNOME keeps those for moving windows, so Linux uses the vim keys.
    keys: {
      mac: `ctrl+cmd+arrow${direction}`,
      windows: `ctrl+alt+shift+arrow${direction}`,
      linux: `alt+shift+${vim}`,
      other: `alt+shift+${vim}`,
    },
    group: paneResize,
  })),
  // tmux spreads panes evenly on prefix E; Ghostty equalizes splits on ⌃⌘=.
  {
    id: 'dev.pane-equalize',
    label: 'Make every pane the same size',
    scope: 'dev',
    keys: mac('ctrl+cmd+=', 'alt+shift+e'),
  },
  // Hyprland's dwindle layout toggles split orientation on Super+J and swaps split sides.
  {
    id: 'dev.pane-toggle-split',
    label: 'Toggle split orientation',
    scope: 'dev',
    keys: mac('cmd+j', 'ctrl+shift+j'),
  },
  {
    id: 'dev.pane-swap-split',
    label: 'Swap split sides',
    scope: 'dev',
    keys: mac('cmd+alt+j', 'ctrl+shift+k'),
  },
  // Hyprland's focuscurrentorlast and Omarchy's "former workspace" (Super+Ctrl+Tab), tmux's
  // last-pane and last-window: one key flips between the two places you were working.
  {
    id: 'dev.pane-last',
    label: 'Back to the last pane',
    scope: 'dev',
    keys: mac('cmd+alt+p', 'alt+shift+p'),
  },
  // The tab chords act only while Appearance has the Dev tabs on.
  {
    id: 'dev.tab-last',
    label: 'Back to the last tab',
    scope: 'dev',
    keys: mac('cmd+alt+b', 'alt+shift+b'),
  },

  // ── Keys of a focused list or panel ─────────────────────────────────────────────────────────
  {
    id: 'focus.submit',
    label: 'Send from a multi-line box',
    scope: 'focus',
    surface: 'text box',
    keys: 'mod+enter',
  },
  {
    id: 'focus.files-rename',
    label: 'Rename the focused file',
    scope: 'focus',
    surface: 'files',
    keys: mac('f2', 'f2'),
    plain: true,
  },
  {
    id: 'focus.files-delete',
    label: 'Delete the focused file',
    scope: 'focus',
    surface: 'files',
    keys: mac('cmd+backspace', 'delete'),
    plain: true,
  },
  {
    id: 'focus.changes-stage',
    label: 'Stage or unstage the focused change',
    scope: 'focus',
    surface: 'source control',
    keys: 's',
    plain: true,
  },
  {
    id: 'focus.changes-discard',
    label: 'Discard the focused change',
    scope: 'focus',
    surface: 'source control',
    keys: 'd',
    plain: true,
  },
  {
    id: 'focus.diff-hunk-previous',
    label: 'Previous change',
    scope: 'focus',
    surface: 'diff',
    keys: 'k',
    plain: true,
    group: hunkStep,
  },
  {
    id: 'focus.diff-hunk-next',
    label: 'Next change',
    scope: 'focus',
    surface: 'diff',
    keys: 'j',
    plain: true,
    group: hunkStep,
  },
  {
    id: 'focus.diff-file-previous',
    label: 'Previous file',
    scope: 'focus',
    surface: 'diff',
    keys: 'p',
    plain: true,
    group: fileStep,
  },
  {
    id: 'focus.diff-file-next',
    label: 'Next file',
    scope: 'focus',
    surface: 'diff',
    keys: 'n',
    plain: true,
    group: fileStep,
  },
  {
    id: 'focus.annotate-region',
    label: 'Annotation: draw a region',
    scope: 'focus',
    surface: 'annotation',
    keys: 'r',
    plain: true,
  },
  {
    id: 'focus.annotate-note',
    label: 'Annotation: add a note',
    scope: 'focus',
    surface: 'annotation',
    keys: 'n',
    plain: true,
  },
  {
    id: 'focus.rail-move-up',
    label: 'Move the focused rail view up',
    scope: 'focus',
    surface: 'rail',
    keys: 'alt+arrowup',
    group: railMove,
  },
  {
    id: 'focus.rail-move-down',
    label: 'Move the focused rail view down',
    scope: 'focus',
    surface: 'rail',
    keys: 'alt+arrowdown',
    group: railMove,
  },
  ...(['up', 'down', 'left', 'right'] as const).map((direction): ShortcutDefinition => ({
    id: `focus.home-widget-move-${direction}`,
    label: `Move the focused Home widget ${direction}`,
    scope: 'focus',
    surface: 'home',
    keys: `alt+arrow${direction}`,
    group: widgetMove,
  })),
]

// ── Platform ────────────────────────────────────────────────────────────────────────────────────

type RebindState = {
  overrides: Map<string, Chord | null>
  listeners: Set<() => void>
  loaded: boolean
  platform: ShortcutPlatform | undefined
  effective: readonly ShortcutEntry[] | undefined
  /** Saved keys this version cannot use (a newer version's shortcut): every save writes them back. */
  unread: Record<string, string | null>
  /** The last change was not saved, so this window's copy is the only one that has it. */
  unsaved?: boolean
  /** Presses marked handled only so the framework skips a default chord the person moved away. */
  freed: WeakSet<Event>
  /** Settings is reading a new chord: no shortcut acts until it has one. */
  recording: boolean
  /** Whether this window follows changes made in another one. */
  following: boolean
}
// The state lives on `globalThis` because the registry reaches the page more than once (the
// handlers load it with the Dev view, Settings with the workspace UI); one shared copy means a
// change made in Settings is the chord every handler sees at once.
const STATE_KEY = Symbol.for('adea.dev-view.shortcut-rebinding')
const state: RebindState = ((globalThis as Record<symbol, unknown>)[STATE_KEY] ??= {
  overrides: new Map<string, Chord | null>(),
  listeners: new Set<() => void>(),
  loaded: false,
  platform: undefined,
  effective: undefined,
  unread: {},
  freed: new WeakSet<Event>(),
  recording: false,
  following: false,
}) as RebindState
// A state left by an older copy of this module lacks the newer fields.
state.platform ??= undefined
state.unread ??= {}
state.freed ??= new WeakSet<Event>()

/** The platform the browser reports: `mac`, `windows`, or `linux` for everything else. */
export function detectShortcutPlatform(): ShortcutPlatform {
  const nav = (globalThis as { navigator?: Navigator & { userAgentData?: { platform?: string } } })
    .navigator
  const reported = nav?.userAgentData?.platform || nav?.platform || ''
  if (/mac|iphone|ipad|ipod/i.test(reported)) return 'mac'
  if (/win/i.test(reported)) return 'windows'
  return 'linux'
}

/** The platform whose defaults apply on this device. */
export function shortcutPlatform(): ShortcutPlatform {
  return state.platform ?? detectShortcutPlatform()
}

/**
 * Pins the platform (the desktop shell knows the real OS; tests pick one). `undefined` goes back
 * to what the browser reports. The person's saved keys are read again for the new platform.
 */
export function setShortcutPlatform(platform: ShortcutPlatform | undefined): void {
  if (state.platform === platform) return
  state.platform = platform
  state.loaded = false
  state.overrides = new Map()
  state.effective = undefined
  for (const listener of state.listeners) listener()
}

// ── Chords as text ──────────────────────────────────────────────────────────────────────────────

const KEY_ALIASES: Readonly<Record<string, string>> = {
  up: 'arrowup',
  down: 'arrowdown',
  left: 'arrowleft',
  right: 'arrowright',
  return: 'enter',
  esc: 'escape',
  space: ' ',
  pgup: 'pageup',
  pgdn: 'pagedown',
  del: 'delete',
}

/** Reads `mod+shift+t` for `platform`. Throws on a modifier it does not know. */
export function parseChord(text: string, platform: ShortcutPlatform = shortcutPlatform()): Chord {
  const parts = text.toLowerCase().split('+')
  let keyPart = parts.pop() ?? ''
  // `mod++` names the plus key itself.
  if (keyPart === '' && parts.at(-1) === '') {
    parts.pop()
    keyPart = '+'
  }
  if (keyPart === '') throw new Error(`No key in shortcut "${text}"`)
  const chord: { key: string; ctrl?: boolean; meta?: boolean; alt?: boolean; shift?: boolean } = {
    key: KEY_ALIASES[keyPart] ?? keyPart,
  }
  for (const part of parts) {
    if (part === 'mod') {
      if (platform === 'mac') chord.meta = true
      else chord.ctrl = true
    } else if (part === 'ctrl' || part === 'control') chord.ctrl = true
    else if (part === 'cmd' || part === 'meta' || part === 'super' || part === 'win')
      chord.meta = true
    else if (part === 'alt' || part === 'opt' || part === 'option') chord.alt = true
    else if (part === 'shift') chord.shift = true
    else throw new Error(`Unknown modifier "${part}" in shortcut "${text}"`)
  }
  return normalizeChord(chord)
}

/** The chord as text, in a fixed order: `ctrl+alt+shift+cmd+t`. */
export function formatChord(chord: Chord): string {
  return [
    chord.ctrl ? 'ctrl' : '',
    chord.alt ? 'alt' : '',
    chord.shift ? 'shift' : '',
    chord.meta ? 'cmd' : '',
    chord.key,
  ]
    .filter(Boolean)
    .join('+')
}

function normalizeChord(chord: ChordInput, platform: ShortcutPlatform = shortcutPlatform()): Chord {
  const ctrl = Boolean(chord.ctrl) || (chord.mod === true && platform !== 'mac')
  const meta = Boolean(chord.meta) || (chord.mod === true && platform === 'mac')
  return {
    key: chord.key.toLowerCase(),
    ...(ctrl ? { ctrl: true } : {}),
    ...(meta ? { meta: true } : {}),
    ...(chord.alt ? { alt: true } : {}),
    ...(chord.shift ? { shift: true } : {}),
  }
}

function defaultFor(definition: ShortcutDefinition, platform: ShortcutPlatform): Chord | null {
  const keys = definition.keys
  let spec: KeySpec | undefined
  if (keys === null || typeof keys === 'string') spec = keys
  else spec = keys[platform] !== undefined ? keys[platform] : keys.other
  return spec === null || spec === undefined ? null : parseChord(spec, platform)
}

/** Every definition's default chord on `platform`. */
export function defaultShortcuts(
  platform: ShortcutPlatform = shortcutPlatform()
): readonly ShortcutEntry[] {
  return shortcutRegistry.map((definition) => {
    const chord = defaultFor(definition, platform)
    return { ...definition, chord, defaultChord: chord }
  })
}

// ── Saved choices ───────────────────────────────────────────────────────────────────────────────

const OVERRIDES_KEY = 'adea:shortcut-overrides:v2'
/** The first format: one chord per id, `mod` meaning ⌘ or Ctrl, no platform recorded. */
const LEGACY_OVERRIDES_KEY = 'adea:shortcut-overrides:v1'

/**
 * What this computer last agreed on with the person's other computers (kept by the shortcut sync).
 * It goes when the choices here are lost: a key missing here must not read as one the person put
 * back, which would take it from every computer.
 */
export const SHORTCUT_SYNC_KEY = 'adea:shortcut-sync:v1'

type SavedOverrides = Readonly<{
  version: 2
  platform: ShortcutPlatform
  /** Each moved shortcut's keys as text, or `null` when it was turned off. */
  bindings: Readonly<Record<string, string | null>>
}>

function storage(): Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | undefined {
  try {
    return typeof localStorage === 'undefined' ? undefined : localStorage
  } catch {
    return undefined
  }
}

const definitionOf = (id: string) => shortcutRegistry.find((candidate) => candidate.id === id)

/** The definitions one row of the Keyboard page stands for: one, or every member of a group. */
function membersOf(id: string): readonly ShortcutDefinition[] {
  return shortcutRegistry.filter((entry) => entry.id === id || entry.group?.id === id)
}

function readLegacy(raw: unknown, platform: ShortcutPlatform): Map<string, Chord> {
  const found = new Map<string, Chord>()
  if (!raw || typeof raw !== 'object') return found
  for (const [id, value] of Object.entries(raw)) {
    if (!definitionOf(id) || !value || typeof value !== 'object') continue
    const { mod, shift, alt, key } = value as Record<string, unknown>
    if (typeof key !== 'string' || key.length === 0 || key.length > 16) continue
    if (typeof mod !== 'boolean') continue
    // The first format saved the brace a bracket reports with Shift held.
    const unbraced = ({ '{': '[', '}': ']' } as Record<string, string>)[key] ?? key
    found.set(
      id,
      normalizeChord({ key: unbraced, mod, shift: shift === true, alt: alt === true }, platform)
    )
  }
  return found
}

/**
 * Another window (or browser tab) saved the shortcuts: they are read again, so both use the same
 * keys and a later change here does not write the older ones back.
 */
function followOtherWindows(): void {
  if (state.following || typeof window === 'undefined') return
  state.following = true
  window.addEventListener('storage', (event) => {
    if (event.key !== OVERRIDES_KEY && event.key !== null) return
    state.loaded = false
    state.unsaved = false
    state.overrides = new Map()
    state.effective = undefined
    for (const listener of state.listeners) listener()
  })
}

function load(): void {
  if (state.loaded) return
  followOtherWindows()
  state.loaded = true
  state.effective = undefined
  state.unread = {}
  const platform = shortcutPlatform()
  const store = storage()
  try {
    const raw: unknown = JSON.parse(store?.getItem(OVERRIDES_KEY) ?? 'null')
    if (raw && typeof raw === 'object') {
      const saved = raw as Partial<SavedOverrides>
      // Keys chosen for another platform are not this device's: a Mac's ⌘ chords mean nothing on Linux.
      if (
        saved.version !== 2 ||
        saved.platform !== platform ||
        typeof saved.bindings !== 'object'
      ) {
        if (saved.version !== 2) store?.removeItem(SHORTCUT_SYNC_KEY)
        return
      }
      for (const [id, text] of Object.entries(saved.bindings ?? {})) {
        if (text !== null && typeof text !== 'string') continue
        const definition = definitionOf(id)
        if (definition && text === null) {
          state.overrides.set(id, null)
          continue
        }
        // Until these keys read, the default applies.
        state.unread[id] = text
        if (!definition || text === null) continue
        try {
          const chord = parseChord(text, platform)
          if (chordProblem(chord, definition) !== undefined) continue
          state.overrides.set(id, chord)
          delete state.unread[id]
        } catch {
          // An unreadable chord means the default.
        }
      }
      return
    }
    const legacy = readLegacy(JSON.parse(store?.getItem(LEGACY_OVERRIDES_KEY) ?? 'null'), platform)
    if (legacy.size === 0) return
    for (const [id, chord] of legacy) {
      if (chordProblem(chord, definitionOf(id)!) === undefined) state.overrides.set(id, chord)
    }
    persist(false)
    store?.removeItem(LEGACY_OVERRIDES_KEY)
  } catch {
    // Unreadable saved choices mean the defaults.
    try {
      store?.removeItem(SHORTCUT_SYNC_KEY)
    } catch {
      // Storage that does not answer: the sync cannot read its copy either.
    }
  }
}

/** Before a change: takes up what another window of the app saved since, so it stays. */
function loadLatest(): void {
  try {
    if (state.loaded && !state.unsaved && storage()?.getItem(OVERRIDES_KEY) !== undefined) {
      state.overrides = new Map()
      state.loaded = false
    }
  } catch {
    // Storage that does not answer: what this window holds stands.
  }
  load()
}

/** Saved choices that do not read are kept beside the ones that replace them. */
function keepDamagedOverrides(): void {
  const raw = storage()?.getItem(OVERRIDES_KEY)
  if (!raw) return
  let saved: Partial<SavedOverrides> | null = null
  try {
    saved = JSON.parse(raw) as Partial<SavedOverrides> | null
  } catch {
    // Kept below.
  }
  if (saved?.version !== 2 || saved.platform !== shortcutPlatform())
    storage()?.setItem(`${OVERRIDES_KEY}:quarantine:v1`, raw)
}

function persist(notify = true): void {
  state.unsaved = true
  try {
    keepDamagedOverrides()
    if (state.overrides.size === 0 && Object.keys(state.unread).length === 0)
      storage()?.removeItem(OVERRIDES_KEY)
    else {
      const saved: SavedOverrides = {
        version: 2,
        platform: shortcutPlatform(),
        bindings: {
          ...state.unread,
          ...Object.fromEntries(
            [...state.overrides].map(([id, chord]) => [id, chord ? formatChord(chord) : null])
          ),
        },
      }
      storage()?.setItem(OVERRIDES_KEY, JSON.stringify(saved))
    }
    state.unsaved = false
  } catch {
    // The choice still applies for this session.
  }
  state.effective = undefined
  if (notify) for (const listener of state.listeners) listener()
}

/** Keys that never make a chord: they edit, move focus or end a gesture rather than trigger it. */
const RESERVED_KEYS = new Set([
  'escape',
  'shift',
  'control',
  'alt',
  'altgraph',
  'meta',
  'os',
  'capslock',
  'numlock',
  'fn',
  'dead',
  'process',
  'unidentified',
])
/** Keys that edit or move focus when pressed alone. With a modifier they are fair game. */
const PLAIN_EDITING_KEYS = new Set(['tab', 'enter', 'backspace', ' ', 'arrowup', 'arrowdown'])
/**
 * Keys that still write, select or move the focus with only Shift held. A shortcut that also works
 * while a text field has the focus (Dev's do not) would take them from it.
 */
const TYPING_KEYS = new Set([
  ...PLAIN_EDITING_KEYS,
  'delete',
  'insert',
  'arrowleft',
  'arrowright',
  'home',
  'end',
  'pageup',
  'pagedown',
])
const isFunctionKey = (key: string) => /^f(?:[1-9]|1[0-9]|2[0-4])$/.test(key)

const hasModifier = (chord: Chord) =>
  Boolean(chord.ctrl || chord.meta || chord.alt || (chord.shift && chord.key.length > 1))

/** Why a chord cannot be used for `definition`, or undefined when it can. */
function chordProblem(chord: Chord, definition: ShortcutDefinition): string | undefined {
  if (chord.key.length === 0 || chord.key.length > 16 || RESERVED_KEYS.has(chord.key))
    return 'That key cannot be used in a shortcut.'
  if (
    (definition.scope === 'app' || definition.scope === 'agent') &&
    TYPING_KEYS.has(chord.key) &&
    !(chord.ctrl || chord.meta || chord.alt)
  )
    return 'Hold Ctrl, Alt or ⌘ with this key, so typing is not affected.'
  if (hasModifier(chord) || isFunctionKey(chord.key)) return undefined
  if (!definition.plain)
    return 'Hold a modifier (Ctrl, Alt, Shift or ⌘) with the key, so typing is not affected.'
  if (PLAIN_EDITING_KEYS.has(chord.key)) return 'That key cannot be used alone.'
  return undefined
}

export const sameChord = (a: Chord | null, b: Chord | null): boolean =>
  a === b ||
  (a !== null &&
    b !== null &&
    a.key === b.key &&
    Boolean(a.ctrl) === Boolean(b.ctrl) &&
    Boolean(a.meta) === Boolean(b.meta) &&
    Boolean(a.alt) === Boolean(b.alt) &&
    Boolean(a.shift) === Boolean(b.shift))

/** Whether two shortcuts can be active at the same moment, so they must not share keys. */
function overlap(a: ShortcutDefinition, b: ShortcutDefinition): boolean {
  if (
    (a.terminal === 'only' && b.terminal === 'never') ||
    (a.terminal === 'never' && b.terminal === 'only')
  )
    return false
  if (a.scope === 'focus' || b.scope === 'focus')
    return a.scope === b.scope && (a.surface === b.surface || !a.surface || !b.surface)
  return a.scope === b.scope || a.scope === 'app' || b.scope === 'app'
}

/** The registry resolved for this device, with the person's choices applied. */
export function effectiveShortcuts(): readonly ShortcutEntry[] {
  load()
  state.effective ??= defaultShortcuts().map((entry) =>
    state.overrides.has(entry.id) ? { ...entry, chord: state.overrides.get(entry.id)! } : entry
  )
  return state.effective
}

/** Whether a shortcut (or any member of a group) was moved or turned off. */
export function isShortcutChanged(id: string): boolean {
  load()
  return membersOf(id).some((entry) => state.overrides.has(entry.id))
}

/** Whether a shortcut (or every member of a group) is turned off. */
export function isShortcutOff(id: string): boolean {
  const members = membersOf(id)
  return (
    members.length > 0 &&
    members.every((member) => effectiveShortcuts().find((e) => e.id === member.id)?.chord === null)
  )
}

export type RebindResult = Readonly<{ ok: true }> | Readonly<{ ok: false; reason: string }>

// With Shift held a digit reports its symbol; a group member keeps its own key either way.
const isDigit = (key: string) => /^\d$/.test(key)

/**
 * Moves one shortcut, or a group's shortcuts, to new keys; `null` turns it off. Refused when the
 * keys are unusable, the id names no shortcut, or another shortcut that can be active in the same
 * place already uses them; the refusal names what to do. A group takes the chord's modifiers and
 * each member keeps its own key.
 */
export function setShortcutChord(id: string, input: ChordInput | null): RebindResult {
  loadLatest()
  const members = membersOf(id)
  if (members.length === 0) return { ok: false, reason: 'That shortcut cannot be changed.' }
  if (input === null) {
    for (const member of members) {
      delete state.unread[member.id]
      if (defaultFor(member, shortcutPlatform()) === null) state.overrides.delete(member.id)
      else state.overrides.set(member.id, null)
    }
    persist()
    return { ok: true }
  }
  if (typeof input.key !== 'string' || input.key.length === 0)
    return { ok: false, reason: 'That key cannot be used in a shortcut.' }
  const chord = normalizeChord(input)
  const group = members.length > 1 || members[0]!.id !== id
  const next = members.map((definition) => {
    const own = defaultFor(definition, shortcutPlatform())
    const key = group ? (own?.key ?? chord.key) : chord.key
    return { definition, chord: { ...chord, key } as Chord }
  })
  const ids = new Set(members.map((entry) => entry.id))
  for (const { definition, chord: moved } of next) {
    const problem = chordProblem(moved, definition)
    if (problem) return { ok: false, reason: problem }
    if (group && isDigit(moved.key) && !hasModifier({ ...moved, shift: false }))
      return { ok: false, reason: 'Hold Ctrl, Alt or ⌘ with the numbers.' }
    const clash = effectiveShortcuts().find(
      (other) => !ids.has(other.id) && sameChord(other.chord, moved) && overlap(other, definition)
    )
    if (clash) return { ok: false, reason: `Already used by “${clash.label}”.` }
  }
  for (const { definition, chord: moved } of next) {
    delete state.unread[definition.id]
    if (sameChord(defaultFor(definition, shortcutPlatform()), moved))
      state.overrides.delete(definition.id)
    else state.overrides.set(definition.id, moved)
  }
  persist()
  return { ok: true }
}

/** Puts one shortcut (or a group's) back to its default, or every shortcut when no id is given. */
export function resetShortcuts(id?: string): void {
  loadLatest()
  if (id === undefined) {
    state.overrides = new Map()
    state.unread = {}
  } else
    for (const entry of membersOf(id)) {
      state.overrides.delete(entry.id)
      delete state.unread[entry.id]
    }
  persist()
}

/** The person's changes on this device as text: a chord, or `null` for a shortcut turned off. */
export type ShortcutBindings = Readonly<Record<string, string | null>>

export function shortcutBindings(): ShortcutBindings {
  load()
  return Object.fromEntries(
    [...state.overrides].map(([id, chord]) => [id, chord ? formatChord(chord) : null])
  )
}

/** The saved shortcuts this version cannot use; they are kept, and say nothing about a change here. */
export function unreadShortcutIds(): readonly string[] {
  load()
  return Object.keys(state.unread)
}

/** Whether the last change was saved, so it is still here after a restart. */
export function shortcutsSaved(): boolean {
  return !state.unsaved
}

/**
 * Replaces every change with `bindings`, chosen on another of the person's devices. An id this
 * version does not have, or keys it cannot use, are left out. So is the later of two shortcuts
 * that were given the same keys on two devices. Listeners hear only a real change.
 */
export function replaceShortcutBindings(bindings: ShortcutBindings): void {
  load()
  const next = new Map<string, Chord | null>()
  for (const [id, text] of Object.entries(bindings)) {
    const definition = definitionOf(id)
    if (!definition) continue
    if (text === null) {
      next.set(id, null)
      continue
    }
    try {
      const chord = parseChord(text)
      if (chordProblem(chord, definition) === undefined) next.set(id, chord)
    } catch {
      // Unreadable keys mean the default.
    }
  }
  const kept: ShortcutDefinition[] = []
  for (const definition of shortcutRegistry) {
    const chord = next.get(definition.id)
    if (!chord) continue
    if (kept.some((other) => sameChord(next.get(other.id)!, chord) && overlap(other, definition)))
      next.delete(definition.id)
    else kept.push(definition)
  }
  const same =
    next.size === state.overrides.size &&
    [...next].every(
      ([id, chord]) => state.overrides.has(id) && sameChord(state.overrides.get(id)!, chord)
    )
  if (same) return
  state.overrides = next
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
  focus: 'Lists and panels',
}

/** One shortcut as it applies on this device. Throws for an id the registry does not have. */
export function shortcutEntry(id: string): ShortcutEntry {
  const entry = effectiveShortcuts().find((candidate) => candidate.id === id)
  if (!entry) throw new Error(`Unknown shortcut ${id}`)
  return entry
}

// ── Matching ────────────────────────────────────────────────────────────────────────────────────

type ChordEvent = Pick<KeyboardEvent, 'key'> &
  Partial<Pick<KeyboardEvent, 'metaKey' | 'ctrlKey' | 'shiftKey' | 'altKey' | 'code'>>

const PHYSICAL_PUNCTUATION: Readonly<Record<string, string>> = {
  BracketLeft: '[',
  BracketRight: ']',
}

/**
 * The key a chord is matched and saved by, lower-cased. With Alt held, macOS reports the character
 * the layout types (Alt+T is `†`), so a letter or digit is read from the physical key instead; with
 * Shift held a digit reports its symbol (Shift+1 is `!`) and a bracket its brace, so those are read
 * the same way. A layout that is not Latin (Russian, Greek) reports its own letter with any
 * modifier, so its keys are read by position too. A Latin letter is always the one the layout has
 * there: A is not where a US keyboard has it on a French one.
 */
export function chordKeyOf(event: ChordEvent): string {
  if (typeof event.code === 'string') {
    const letter = /^[a-z]$/i.test(event.key)
    if (!letter && (event.altKey || !/[\p{ASCII}\p{Script=Latin}]/u.test(event.key))) {
      const physical = /^(?:Key([A-Z])|Digit(\d))$/.exec(event.code)
      if (physical) return (physical[1] ?? physical[2] ?? '').toLowerCase()
    }
    if (event.shiftKey) {
      const digit = /^Digit(\d)$/.exec(event.code)
      if (digit) return digit[1]!
      const bracket = PHYSICAL_PUNCTUATION[event.code]
      if (bracket && (event.key === '{' || event.key === '}')) return bracket
    }
  }
  if (event.key === '{') return '['
  if (event.key === '}') return ']'
  return event.key.toLowerCase()
}

/** The chord a key press makes, as Settings records it. */
export function chordOfEvent(event: ChordEvent): Chord {
  return normalizeChord({
    key: chordKeyOf(event),
    ctrl: event.ctrlKey === true,
    meta: event.metaKey === true,
    alt: event.altKey === true,
    shift: event.shiftKey === true,
  })
}

/**
 * Tells every handler that Settings is reading a new chord, so the keys pressed for it run nothing
 * of their own (the keys may be another shortcut's, whose listener comes first).
 */
export function setShortcutRecording(recording: boolean): void {
  state.recording = recording
}

/** Whether a key press is exactly `chord`: the key and every modifier. */
export function eventMatchesChord(event: ChordEvent, chord: Chord | null): boolean {
  return (
    chord !== null &&
    !state.recording &&
    typeof event.key === 'string' &&
    chordKeyOf(event) === chord.key &&
    Boolean(event.ctrlKey) === Boolean(chord.ctrl) &&
    Boolean(event.metaKey) === Boolean(chord.meta) &&
    Boolean(event.shiftKey) === Boolean(chord.shift) &&
    Boolean(event.altKey) === Boolean(chord.alt)
  )
}

/** The one test for a shortcut: its keys on this device, with every modifier matching exactly. */
export function matchShortcut(event: ChordEvent, entry: ShortcutEntry | string): boolean {
  const id = typeof entry === 'string' ? entry : entry.id
  return eventMatchesChord(event, shortcutEntry(id).chord)
}

/** The first shortcut of `scope` the event matches, or undefined. */
export function matchingShortcut(
  event: ChordEvent,
  scope: ShortcutScope
): ShortcutEntry | undefined {
  return effectiveShortcuts().find(
    (entry) => entry.scope === scope && eventMatchesChord(event, entry.chord)
  )
}

/** The shortcuts a view shows and handles: the view's own, plus the app-wide ones when asked. */
export function shortcutsForView(view: 'agent' | 'dev', includeApp = false): ShortcutEntry[] {
  return effectiveShortcuts().filter(
    (entry) => entry.scope === view || (includeApp && entry.scope === 'app')
  )
}

// ── Drawing ─────────────────────────────────────────────────────────────────────────────────────

const keyLabels: Readonly<Record<string, string>> = {
  arrowup: '↑',
  arrowdown: '↓',
  arrowleft: '←',
  arrowright: '→',
  enter: '↩',
  backspace: '⌫',
  delete: 'Del',
  tab: 'Tab',
  pageup: 'PgUp',
  pagedown: 'PgDn',
  ' ': 'Space',
}

function keyLabel(key: string): string {
  return keyLabels[key] ?? (key.length === 1 ? key.toUpperCase() : key.replace(/^f(\d+)$/, 'F$1'))
}

const isMacLabel = (modLabel: string) => modLabel === '⌘'

/**
 * A chord as the keys a tooltip draws, in the platform's order: ⌃⌥⇧⌘D on a Mac (`modLabel` ⌘),
 * Ctrl Shift Alt D elsewhere. Reads the person's own keys when they changed them; empty when the
 * shortcut is off.
 */
export function chordCaps(id: string, modLabel: string): string[] {
  const chord = shortcutEntry(id).chord
  return chord ? chordKeys(chord, modLabel, keyLabel(chord.key), true) : []
}

/** The keys of a chord in drawing order. `tooltip` draws a Mac's glyphs in ⌃⌥⇧⌘ order. */
function chordKeys(chord: Chord, modLabel: string, key: string, tooltip = false): string[] {
  if (isMacLabel(modLabel)) {
    if (tooltip)
      return [
        ...(chord.ctrl ? ['⌃'] : []),
        ...(chord.alt ? ['⌥'] : []),
        ...(chord.shift ? ['⇧'] : []),
        ...(chord.meta ? ['⌘'] : []),
        key,
      ]
    return [
      ...(chord.ctrl ? ['⌃'] : []),
      ...(chord.meta ? ['⌘'] : []),
      ...(chord.shift ? ['⇧'] : []),
      ...(chord.alt ? ['⌥'] : []),
      key,
    ]
  }
  return [
    ...(chord.ctrl ? ['Ctrl'] : []),
    ...(chord.meta ? [shortcutPlatform() === 'windows' ? 'Win' : 'Super'] : []),
    ...(chord.shift ? ['⇧'] : []),
    ...(chord.alt ? ['Alt'] : []),
    key,
  ]
}

/** The chord in `aria-keyshortcuts` form (`Control+Shift+T`), or undefined when the shortcut is off. */
export function ariaKeyshortcuts(id: string): string | undefined {
  const chord = shortcutEntry(id).chord
  if (!chord) return undefined
  const key = chord.key.length === 1 ? chord.key.toUpperCase() : keyLabel(chord.key)
  const named: Readonly<Record<string, string>> = {
    arrowup: 'ArrowUp',
    arrowdown: 'ArrowDown',
    arrowleft: 'ArrowLeft',
    arrowright: 'ArrowRight',
    enter: 'Enter',
    backspace: 'Backspace',
    delete: 'Delete',
    pageup: 'PageUp',
    pagedown: 'PageDown',
    ' ': 'Space',
    '+': 'Plus',
  }
  return [
    ...(chord.ctrl ? ['Control'] : []),
    ...(chord.meta ? ['Meta'] : []),
    ...(chord.alt ? ['Alt'] : []),
    ...(chord.shift ? ['Shift'] : []),
    named[chord.key] ?? key,
  ].join('+')
}

/**
 * A shortcut spelled out for running text, as `Ctrl+Shift+M` or `⌘+Shift+M`. Undefined when it is
 * off.
 */
export function shortcutText(id: string): string | undefined {
  const chord = shortcutEntry(id).chord
  if (!chord) return undefined
  const onMac = shortcutPlatform() === 'mac'
  return [
    ...(chord.ctrl ? ['Ctrl'] : []),
    ...(chord.meta ? [onMac ? '⌘' : shortcutPlatform() === 'windows' ? 'Win' : 'Super'] : []),
    ...(chord.alt ? [onMac ? 'Option' : 'Alt'] : []),
    ...(chord.shift ? ['Shift'] : []),
    keyLabel(chord.key),
  ].join('+')
}

export type ShortcutRow = Readonly<{
  id: string
  label: string
  /** Empty when the shortcut is off. */
  keys: readonly string[]
  /** Other shortcuts that can be active at the same time and use the same keys. */
  conflicts: readonly string[]
}>

/**
 * One row per shortcut, or per group of shortcuts that read as one (the four pane-move arrows show
 * as `←/→/↑/↓`). `modLabel` is the platform's name for the primary modifier (⌘ or Ctrl).
 */
export function shortcutRows(entries: readonly ShortcutEntry[], modLabel: string): ShortcutRow[] {
  const rows: ShortcutRow[] = []
  const grouped = new Map<string, { entry: ShortcutEntry; keys: string[]; off: boolean }>()
  for (const entry of entries) {
    const groupId = entry.group?.id
    if (groupId === undefined) {
      rows.push({
        id: entry.id,
        label: entry.label,
        keys: entry.chord ? chordKeys(entry.chord, modLabel, keyLabel(entry.chord.key)) : [],
        conflicts: [],
      })
      continue
    }
    const existing = grouped.get(groupId)
    const label = entry.chord ? keyLabel(entry.chord.key) : ''
    if (existing) {
      if (entry.chord) existing.keys.push(label)
      existing.off &&= entry.chord === null
      if (!existing.entry.chord && entry.chord) existing.entry = entry
    } else {
      grouped.set(groupId, { entry, keys: entry.chord ? [label] : [], off: entry.chord === null })
      rows.push({ id: groupId, label: entry.group!.label, keys: [], conflicts: [] })
    }
  }
  return rows.map((row) => {
    const group = grouped.get(row.id)
    if (!group) return row
    if (group.off || !group.entry.chord) return { ...row, keys: [] }
    return {
      ...row,
      keys: chordKeys(group.entry.chord, modLabel, group.entry.group?.keys ?? group.keys.join('/')),
    }
  })
}

/** Pairs of shortcuts that share keys and can both be active at once. */
export function shortcutConflicts(
  entries: readonly ShortcutEntry[] = effectiveShortcuts()
): ReadonlyMap<string, readonly string[]> {
  const found = new Map<string, string[]>()
  for (const a of entries) {
    for (const b of entries) {
      if (a.id === b.id || a.chord === null) continue
      if (sameChord(a.chord, b.chord) && overlap(a, b))
        found.set(a.id, [...(found.get(a.id) ?? []), b.id])
    }
  }
  return found
}

/**
 * What on this platform takes a shortcut's keys before Adea can see them (the OS or a common
 * desktop), as a sentence, or undefined. For a row that stands for a group, the first member that
 * collides is named.
 */
export function shortcutSystemConflict(id: string): string | undefined {
  for (const member of membersOf(id)) {
    const chord = effectiveShortcuts().find((entry) => entry.id === member.id)?.chord
    if (!chord) continue
    const owner = systemShortcutOwner(chord, shortcutPlatform())
    if (owner) return owner
  }
  return undefined
}

// The framework accepts ⌘ or Ctrl for its chords, so both spellings of a default are its.
const frameworkDefault = (event: ChordEvent, chord: Chord) =>
  eventMatchesChord(event, chord) ||
  eventMatchesChord(event, { ...chord, ctrl: chord.meta, meta: chord.ctrl })

/**
 * The app-wide chords the framework binds to fixed keys. It takes the keys for settings from the app
 * (`settingsKeyshortcuts`), and Adea handles the rest by `matchShortcut`.
 */
const FRAMEWORK_CHORDS: ReadonlySet<string> = new Set(['app.search', 'app.sidebar'])

/**
 * Whether something else already took a key press. A default chord that a person moved away is only
 * marked handled for the framework: another shortcut may have those keys now.
 */
export function shortcutTaken(event: KeyboardEvent): boolean {
  return event.defaultPrevented && !state.freed.has(event)
}

/**
 * The framework handles search and the sidebar at their default keys. Once a person moves one, this
 * listens first: their keys are passed on to the framework as the default chord, and the default
 * keys themselves are marked handled so the framework skips them (see `shortcutTaken`). A chord that
 * is turned off has its default keys marked handled the same way. Returns the way to stop.
 */
export function forwardMovedAppChords(target: Window = window): () => void {
  const forwarded = new WeakSet<Event>()
  const onKeyDown = (event: KeyboardEvent) => {
    if (forwarded.has(event) || event.defaultPrevented) return
    const chords = effectiveShortcuts().filter((entry) => FRAMEWORK_CHORDS.has(entry.id))
    const moved = chords.filter((entry) => isShortcutChanged(entry.id))
    // Every new chord first: one may have taken another's default keys. A layout that is not Latin
    // reports its own letter for K and B, which the framework does not know.
    const original = chords.find(
      (entry) =>
        eventMatchesChord(event, entry.chord) &&
        (moved.includes(entry) || event.key.toLowerCase() !== entry.defaultChord?.key)
    )?.defaultChord
    if (original) {
      event.preventDefault()
      const replay = new KeyboardEvent('keydown', {
        key: original.key,
        metaKey: Boolean(original.meta),
        ctrlKey: Boolean(original.ctrl),
        shiftKey: Boolean(original.shift),
        altKey: Boolean(original.alt),
        repeat: event.repeat,
        bubbles: true,
        cancelable: true,
        composed: true,
      })
      forwarded.add(replay)
      ;(event.target ?? target).dispatchEvent(replay)
    } else if (
      moved.some((entry) => entry.defaultChord && frameworkDefault(event, entry.defaultChord))
    ) {
      event.preventDefault()
      state.freed.add(event)
    }
  }
  target.addEventListener('keydown', onKeyDown, { capture: true })
  return () => target.removeEventListener('keydown', onKeyDown, { capture: true })
}

/**
 * The toast stack's focus hotkey, in ui-sdk's `shortcut` form (`alt+shift+t`), following the
 * person's keys. Empty when the shortcut is off, which ui-sdk reads as no hotkey.
 */
export function toastRegionHotkey(): string {
  const chord = shortcutEntry('app.toast-focus').chord
  if (!chord) return ''
  return [
    chord.ctrl ? 'ctrl' : '',
    chord.meta ? 'meta' : '',
    chord.alt ? 'alt' : '',
    chord.shift ? 'shift' : '',
    // A space separates two hotkeys there.
    chord.key === ' ' ? 'space' : chord.key,
  ]
    .filter(Boolean)
    .join('+')
}

/** The toast hotkey's default, for code that cannot wait for the registry. */
export const TOAST_REGION_HOTKEY = 'alt+shift+t'
