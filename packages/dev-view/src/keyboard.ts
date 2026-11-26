import { devSessionTabsOn } from './layout/session-layout'
import { matchShortcut, matchingShortcut } from './shortcuts'
import { routePaneKey } from './terminal/pane-keys'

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
  /** Moves the focused center leaf relative to its reading-order neighbor. */
  moveFocusedPane(input: { step: 1 | -1; direction: 'row' | 'column' }): void
  /**
   * Opens the sidebar's New worktree popover for the selected (or first) project. Does nothing
   * while the Worktrees switch is off (GitButler mode).
   */
  newWorktree(): void
  /** Opens a terminal running the default shell, in the empty pane or beside the focused one. */
  newTerminal(): void
  /** The same, running the person's default agent harness. */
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
  /** Shows the Files pane and opens its quick-open box. */
  quickOpen(): void
}

export const isMacPlatform = () =>
  typeof navigator !== 'undefined' && /mac/i.test(navigator.platform)

/** Whether the event came from inside a terminal pane (its grid, input line or search field). */
export function isTerminalTarget(target: EventTarget | null): boolean {
  const element = target as { closest?: unknown } | null
  if (!element || typeof element.closest !== 'function') return false
  return (element as Element).closest('.dev-terminal-pane') !== null
}

type ModifierEvent = Partial<Pick<KeyboardEvent, 'metaKey' | 'ctrlKey' | 'shiftKey' | 'altKey'>>

/**
 * Whether a chord typed in a terminal may be taken from the program running there. Control keys
 * are that program's own (Ctrl+W deletes a word, Ctrl+D ends input, Ctrl+T transposes), so on a
 * Mac only Cmd chords are taken, and elsewhere only Ctrl chords that also hold Shift or Alt.
 */
export function terminalYieldsChord(event: ModifierEvent, mac = isMacPlatform()): boolean {
  if (mac) return event.metaKey === true
  return event.ctrlKey === true && (event.shiftKey === true || event.altKey === true)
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
 * True for a keydown the terminal must leave alone because it is a Dev view chord. The terminal
 * pane asks this before it encodes a key, so the chord is not also typed into the program.
 */
export function isDevChordInTerminal(
  event: Pick<KeyboardEvent, 'key'> & ModifierEvent & Partial<Pick<KeyboardEvent, 'code'>>,
  mac = isMacPlatform()
): boolean {
  if (!terminalYieldsChord(event, mac)) return false
  const chord = matchingShortcut(event, 'dev')
  // The tab chords are the program's own keys again in the vertical layout, which has no tabs.
  // The browser chords never reach into a terminal (Ctrl+Shift+C copies there).
  return (
    chord !== undefined &&
    chord.id !== 'dev.quick-open' &&
    !chord.id.startsWith('dev.browser-') &&
    (!chord.id.startsWith('dev.tab-') || devSessionTabsOn())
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
      actions.moveFocusedPane({ step, direction })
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
    bind('dev.new-session', () => actions.newSession()),
    tab('dev.tab-next', () => actions.focusNeighborTab(1)),
    tab('dev.tab-previous', () => actions.focusNeighborTab(-1)),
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
      if (!terminalYieldsChord(keyEvent, options.mac)) return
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
    } else if (isBareControlOnMac(keyEvent, options.mac)) return
    const shortcut = shortcuts.find((candidate) => candidate.test(keyEvent))
    if (
      shortcut &&
      (!fromTerminal || shortcut.id !== 'dev.quick-open') &&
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
