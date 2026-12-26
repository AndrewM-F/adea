import { devSessionTabsOn } from './layout/session-layout'
import {
  isShortcutChanged,
  matchShortcut,
  matchingShortcut,
  shortcutPlatform,
  type ShortcutEntry,
} from './shortcuts'
import { routePaneKey } from './terminal/pane-keys'
import type { PaneDirection } from './layout/directional'

/**
 * Centrally registered Dev keyboard shortcuts. Every handler is registered on
 * one target and removed on dispose so a pane unmount can never leak global
 * listeners into terminal/editor keymaps. Shortcuts ignore editable targets,
 * except inside a terminal pane, where the terminal is the thing being driven:
 * there a chord works when the program in the terminal could not have meant it
 * (see `terminalYieldsChord`).
 */
export type DevShortcutActions = {
  toggleFocusMode(): void
  /** Moves the focused center leaf in the given direction (swapping geometrically when adjacent). */
  moveFocusedPane(input: { step: 1 | -1; direction: 'row' | 'column'; arrow?: PaneDirection }): void
  /**
   * Opens the sidebar's New worktree popover for the selected (or first) project, GitButler mode
   * included: a worktree is a folder of its own beside the checkout GitButler manages.
   */
  newWorktree(): void
  /**
   * Opens a new session tab with the default harness, as the tab bar's + does (⌘T, as in a
   * terminal app). A new terminal beside the focused pane is a split (⌘D).
   */
  newTerminal(): void
  /** A new session tab whose first terminal runs the default shell (⌘⌥T). */
  newAgentTerminal(): void
  /** Splits the focused pane: `row` puts the new pane to the right, `column` below. */
  splitFocusedPane(direction: 'row' | 'column'): void
  closeFocusedPane(): void
  /** Floats the focused pane over the others, or puts a floating pane back. */
  toggleFloatPane(): void
  /** Fills the center with the focused pane, or restores the layout. */
  toggleZoomPane(): void
  reopenClosedPane(): void
  /** Moves focus to the next or previous pane in reading order, wrapping at the ends. */
  focusNeighborPane(step: 1 | -1): void
  /** Opens New session for the selected project. */
  newSession(): void
  /** Selects the next or previous session tab, wrapping. False in the vertical layout or with one. */
  focusNeighborTab(step: 1 | -1): boolean
  /** Selects the session tab at `index` (0-based). False in the vertical layout or past the end. */
  focusTabAt(index: number): boolean
  /** Selects the session tab shown before this one (Hyprland's former workspace). False when none. */
  focusLastTab?(): boolean
  /** Focuses the pane that had focus before this one (Hyprland's focuscurrentorlast). */
  focusLastPane?(): void
  /** Shows the Files pane and opens its quick-open box. */
  quickOpen(): void
  /** Focuses the pane next to the focused one on that side. */
  focusPaneInDirection(direction: PaneDirection): void
  /** Moves the divider nearest the focused pane one step that way. */
  resizePane(direction: PaneDirection): void
  /** Gives every pane in the center an even share. */
  equalizePanes(): void
  /** Flips the focused pane's parent split between side-by-side and stacked (Hyprland togglesplit). */
  toggleSplitDirection?(): void
  /** Swaps the two sides of the focused pane's parent split (Hyprland swapsplit). */
  swapSplitChildren?(): void
  /** Closes the selected session (as its tab's close button does). */
  closeSession(): void
  /** Opens the rename dialog for the selected session. */
  renameSession(): void
  /** Opens the rename dialog for the focused terminal pane, as a double click on its title does. */
  renamePane?(): void
  /** Opens the sidebar's Files section, or minimizes it to its bar. */
  toggleFiles?(): void
  /** The selected worktree's repository-defined actions (adea#396). */
  projectActions?(): void
  /** Opens the sidebar's Files section on Git. */
  showGit?(): void
}

export const isMacPlatform = () => shortcutPlatform() === 'mac'

/** Whether the event came from inside a terminal pane (its grid, input line or search field). */
export function isTerminalTarget(target: EventTarget | null): boolean {
  const element = target as { closest?: unknown } | null
  if (!element || typeof element.closest !== 'function') return false
  return (element as Element).closest('.dev-terminal-pane') !== null
}

type ModifierEvent = Partial<Pick<KeyboardEvent, 'metaKey' | 'ctrlKey' | 'shiftKey' | 'altKey'>> &
  Partial<Pick<KeyboardEvent, 'key' | 'code'>>

/** Keys that a terminal program does not read with Ctrl held, so Ctrl alone may take them. */
const CTRL_SAFE_IN_TERMINAL = /^(?:pageup|pagedown|tab|f(?:[1-9]|1[0-2]))$/

/**
 * Whether a chord typed in a terminal may be taken from the program running there. Control keys
 * are that program's own (Ctrl+W deletes a word, Ctrl+D ends input, Ctrl+T transposes) and so are
 * Alt keys (Alt+B and Alt+F move by word). So on a Mac only Cmd chords are taken, and elsewhere a
 * chord that holds two modifiers among Ctrl, Alt and Shift, a Super chord, Alt with a digit or an arrow, or
 * Ctrl with a key no program reads (Page Up, Tab, F1–F12).
 */
export function terminalYieldsChord(event: ModifierEvent, mac = isMacPlatform()): boolean {
  if (mac) return event.metaKey === true
  if (event.metaKey === true) return true
  const ctrl = event.ctrlKey === true
  const alt = event.altKey === true
  const shift = event.shiftKey === true
  if ((ctrl && (shift || alt)) || (alt && shift)) return true
  const key = typeof event.key === 'string' ? event.key.toLowerCase() : ''
  const digit = typeof event.code === 'string' ? /^Digit\d$/.test(event.code) : /^\d$/.test(key)
  // Alt with a digit goes to a tab and Alt with an arrow to the pane that way (Windows Terminal and
  // zellij take both from the program too).
  const arrow = /^arrow(?:up|down|left|right)$/.test(key)
  if (alt && !ctrl && (digit || arrow)) return true
  return ctrl && !alt && CTRL_SAFE_IN_TERMINAL.test(key)
}

/** A Ctrl chord with no Cmd, Shift or Alt on a Mac: the shell's own key, not a Dev view chord. */
export function isBareControlOnMac(event: ModifierEvent, mac = isMacPlatform()): boolean {
  return (
    mac &&
    event.ctrlKey === true &&
    event.metaKey !== true &&
    event.shiftKey !== true &&
    event.altKey !== true
  )
}

/**
 * Dev chords that never act from inside a terminal: the pane's own keys (search, copy, command
 * blocks), the editor's file tabs, Open a file (Ctrl+P is the shell's), and the browser chords
 * (Ctrl+Shift+C copies there).
 */
function staysOutOfTerminal(entry: ShortcutEntry): boolean {
  return entry.terminal !== undefined || (entry.id.startsWith('dev.tab-') && !devSessionTabsOn())
}

/**
 * The Dev chord a key press in a terminal stands for, or undefined when the key is the program's.
 * A chord the person set themselves is taken even on keys the program could read: they chose it.
 */
function devChordFromTerminal(
  event: Pick<KeyboardEvent, 'key'> & ModifierEvent,
  mac: boolean
): ShortcutEntry | undefined {
  const chord = matchingShortcut(event, 'dev')
  if (!chord || staysOutOfTerminal(chord)) return undefined
  return terminalYieldsChord(event, mac) || isShortcutChanged(chord.id) ? chord : undefined
}

/**
 * True for a keydown the terminal must leave alone because it is a Dev view or app-wide chord.
 * The terminal pane asks this before it encodes a key, so the chord is not also typed into the
 * program and xterm does not call `preventDefault()` before window-level handlers run.
 */
export function isDevChordInTerminal(
  event: Pick<KeyboardEvent, 'key'> & ModifierEvent,
  mac = isMacPlatform()
): boolean {
  return (
    devChordFromTerminal(event, mac) !== undefined || matchingShortcut(event, 'app') !== undefined
  )
}

export function isEditableTarget(target: EventTarget | null): boolean {
  // Duck-typed so the same module runs in Bun tests without DOM globals.
  const element = target as { tagName?: unknown; isContentEditable?: unknown } | null
  if (!element || typeof element !== 'object') return false
  const tag = typeof element.tagName === 'string' ? element.tagName.toLowerCase() : ''
  return (
    tag === 'input' || tag === 'textarea' || tag === 'select' || element.isContentEditable === true
  )
}

export type DevShortcut = Readonly<{
  id: string
  test(event: KeyboardEvent): boolean
  run(event: KeyboardEvent): void
  /** Also fires from the code editor (contenteditable), though never from a text field or the
   *  terminal's input, where Ctrl+P is the shell's own key. */
  fromEditor?: boolean
}>

function bind(id: string, action: () => void): DevShortcut {
  return {
    id,
    test: (event) => matchShortcut(event, id),
    run: (event) => {
      event.preventDefault()
      action()
    },
  }
}

/** A tab chord is taken only when it did something, so the keys stay free while tabs are off. */
function tab(id: string, action: () => boolean): DevShortcut {
  return {
    id,
    test: (event) => matchShortcut(event, id),
    run: (event) => {
      if (action()) event.preventDefault()
    },
  }
}

/** A text field: the one place a shortcut that works from the code editor still stays out of. */
function isTextField(target: EventTarget | null): boolean {
  const element = target as { tagName?: unknown } | null
  const tag = element && typeof element.tagName === 'string' ? element.tagName.toLowerCase() : ''
  return tag === 'input' || tag === 'textarea' || tag === 'select'
}

export function devShortcuts(actions: DevShortcutActions): readonly DevShortcut[] {
  const move = (id: string, step: 1 | -1, direction: 'row' | 'column'): DevShortcut => ({
    id,
    test: (event) => matchShortcut(event, id),
    run: (event) => {
      event.preventDefault()
      const arrow: PaneDirection =
        direction === 'row' ? (step === 1 ? 'right' : 'left') : step === 1 ? 'down' : 'up'
      actions.moveFocusedPane({ step, direction, arrow })
    },
  })
  return [
    bind('dev.new-terminal', () => actions.newTerminal()),
    bind('dev.new-agent-terminal', () => actions.newAgentTerminal()),
    bind('dev.split-right', () => actions.splitFocusedPane('row')),
    bind('dev.split-down', () => actions.splitFocusedPane('column')),
    bind('dev.float-pane', () => actions.toggleFloatPane()),
    bind('dev.zoom-pane', () => actions.toggleZoomPane()),
    bind('dev.close-pane', () => actions.closeFocusedPane()),
    bind('dev.reopen-pane', () => actions.reopenClosedPane()),
    bind('dev.pane-next', () => actions.focusNeighborPane(1)),
    bind('dev.pane-previous', () => actions.focusNeighborPane(-1)),
    bind('dev.pane-last', () => actions.focusLastPane?.()),
    bind('dev.new-session', () => actions.newSession()),
    tab('dev.tab-next', () => actions.focusNeighborTab(1)),
    tab('dev.tab-previous', () => actions.focusNeighborTab(-1)),
    tab('dev.tab-last', () => actions.focusLastTab?.() ?? false),
    ...Array.from({ length: 9 }, (_, index) =>
      tab(`dev.tab-${index + 1}`, () => actions.focusTabAt(index))
    ),
    {
      id: 'dev.focus-mode',
      test: (event) => matchShortcut(event, 'dev.focus-mode'),
      run: (event) => {
        event.preventDefault()
        actions.toggleFocusMode()
      },
    },
    {
      id: 'dev.new-worktree',
      test: (event) => matchShortcut(event, 'dev.new-worktree'),
      run: (event) => {
        event.preventDefault()
        actions.newWorktree()
      },
    },
    {
      id: 'dev.quick-open',
      test: (event) => matchShortcut(event, 'dev.quick-open'),
      run: (event) => {
        event.preventDefault()
        actions.quickOpen()
      },
      fromEditor: true,
    },
    bind('dev.close-session', () => actions.closeSession()),
    bind('dev.rename-session', () => actions.renameSession()),
    bind('dev.rename-pane', () => actions.renamePane?.()),
    bind('dev.pane-equalize', () => actions.equalizePanes()),
    bind('dev.pane-toggle-split', () => actions.toggleSplitDirection?.()),
    bind('dev.pane-swap-split', () => actions.swapSplitChildren?.()),
    ...(['left', 'right', 'up', 'down'] as const).flatMap((direction) => [
      bind(`dev.pane-focus-${direction}`, () => actions.focusPaneInDirection(direction)),
      bind(`dev.pane-resize-${direction}`, () => actions.resizePane(direction)),
    ]),
    bind('dev.files-toggle', () => actions.toggleFiles?.()),
    bind('dev.git-show', () => actions.showGit?.()),
    bind('dev.project-actions', () => actions.projectActions?.()),
    move('dev.pane-move-right', 1, 'row'),
    move('dev.pane-move-left', -1, 'row'),
    move('dev.pane-move-down', 1, 'column'),
    move('dev.pane-move-up', -1, 'column'),
  ]
}

/** The chords that also run while a text field outside a terminal has focus (Mac, Cmd held). */
const FIELD_CHORDS: ReadonlySet<string> = new Set(['dev.new-terminal', 'dev.new-agent-terminal'])

export function createDevKeyboardController(options: {
  target: EventTarget
  actions: DevShortcutActions
  /** The platform, when the caller knows it; read from the browser otherwise. */
  mac?: boolean
}): { dispose(): void } {
  const shortcuts = devShortcuts(options.actions)
  const handler = (event: Event) => {
    const keyEvent = event as KeyboardEvent
    if (keyEvent.repeat) return
    let fromField = false
    let fromEditor = false
    const fromTerminal = isTerminalTarget(keyEvent.target)
    if (fromTerminal) {
      if (!devChordFromTerminal(keyEvent, options.mac ?? isMacPlatform())) return
      // The terminal pane's own keys (search, copy) belong to the pane, which handles them first.
      if (routePaneKey(keyEvent, 'raw') !== 'none') return
    } else if (isEditableTarget(keyEvent.target)) {
      const element = keyEvent.target as { closest?: (selector: string) => unknown } | null
      if (!isTextField(keyEvent.target) && element?.closest?.('.cm-editor')) {
        fromEditor = true
      } else {
        if (!(options.mac ?? isMacPlatform()) || keyEvent.metaKey !== true) return
        fromField = true
      }
    } else if (isBareControlOnMac(keyEvent, options.mac)) {
      // Unless the person gave the shortcut those keys themselves.
      const chosen = matchingShortcut(keyEvent, 'dev')
      if (!chosen || !isShortcutChanged(chosen.id)) return
    }
    const shortcut = shortcuts.find((candidate) => candidate.test(keyEvent))
    if (
      shortcut &&
      (!fromField || FIELD_CHORDS.has(shortcut.id)) &&
      (!fromEditor || shortcut.fromEditor === true)
    ) {
      shortcut.run(keyEvent)
    }
  }
  options.target.addEventListener('keydown', handler)
  return {
    dispose() {
      options.target.removeEventListener('keydown', handler)
    },
  }
}
