import { afterAll, beforeAll, describe, expect, test } from 'bun:test'

import {
  createDevKeyboardController,
  devShortcuts,
  isDevChordInTerminal,
  isEditableTarget,
  terminalYieldsChord,
} from '../src/keyboard'
import { setShortcutPlatform } from '../src/shortcuts'
import { resetShortcuts, setShortcutChord } from '../src/shortcut-settings'
import type { DevShortcutActions } from '../src/keyboard'
import { setDevSessionLayout } from '../src/layout/session-layout'

// These cases are written against a Mac's defaults; the per-platform ones pick their own.
beforeAll(() => setShortcutPlatform('mac'))
afterAll(() => setShortcutPlatform(undefined))

function keyEvent(init: Partial<KeyboardEvent> & { key: string }): Event {
  const event = new Event('keydown', { cancelable: true })
  Object.assign(event, init)
  return event
}

function recordingActions(): DevShortcutActions & { calls: string[] } {
  const calls: string[] = []
  return {
    calls,
    toggleFocusMode: () => calls.push('focus'),
    moveFocusedPane: ({ step, direction }) => calls.push(`move:${step}:${direction}`),
    newWorktree: () => calls.push('new-worktree'),
    newTerminal: () => calls.push('terminal'),
    newAgentTerminal: () => calls.push('agent-terminal'),
    splitFocusedPane: (direction) => calls.push(`split:${direction}`),
    closeFocusedPane: () => calls.push('close'),
    toggleFloatPane: () => calls.push('float'),
    toggleZoomPane: () => calls.push('zoom'),
    reopenClosedPane: () => calls.push('reopen'),
    focusNeighborPane: (step) => calls.push(`focus:${step}`),
    newSession: () => calls.push('session'),
    quickOpen: () => calls.push('quick-open'),
    focusPaneInDirection: (direction) => calls.push(`focus-pane:${direction}`),
    resizePane: (direction) => calls.push(`resize:${direction}`),
    equalizePanes: () => calls.push('equalize'),
    toggleSplitDirection: () => calls.push('toggle-split'),
    swapSplitChildren: () => calls.push('swap-split'),
    closeSession: () => calls.push('close-session'),
    renameSession: () => calls.push('rename-session'),
    renamePane: () => calls.push('rename-pane'),
    focusNeighborTab: (step) => {
      calls.push(`tab:${step}`)
      return tabsOn
    },
    focusTabAt: (index) => {
      calls.push(`tab-at:${index}`)
      return tabsOn
    },
    focusLastTab: () => {
      calls.push('tab-last')
      return tabsOn
    },
    focusLastPane: () => calls.push('pane-last'),
  }
}

/** What the tab actions report: false while tabs are off, so the chord is left alone. */
let tabsOn = true

/** A keydown whose target sits inside a terminal pane (xterm's own textarea). */
function terminalKeyEvent(init: Partial<KeyboardEvent> & { key: string }): Event {
  const event = keyEvent(init)
  Object.defineProperty(event, 'target', {
    value: {
      tagName: 'TEXTAREA',
      closest: (selector: string) => (selector === '.dev-terminal-pane' ? {} : null),
    },
  })
  return event
}

/** A keydown whose target is a text field outside any terminal. */
function fieldKeyEvent(init: Partial<KeyboardEvent> & { key: string }): Event {
  const event = keyEvent(init)
  Object.defineProperty(event, 'target', { value: { tagName: 'INPUT' } })
  return event
}

function editableKeyEvent(inEditor: boolean): Event {
  const event = keyEvent({ key: 'p', metaKey: true })
  Object.defineProperty(event, 'target', {
    value: {
      tagName: 'DIV',
      isContentEditable: true,
      closest: (selector: string) => (inEditor && selector === '.cm-editor' ? {} : null),
    },
  })
  return event
}

describe('Dev keyboard controller', () => {
  test('quick open works in the editor but leaves terminal and other editable input alone', () => {
    const target = new EventTarget()
    const actions = recordingActions()
    const controller = createDevKeyboardController({ target, actions, mac: true })
    target.dispatchEvent(terminalKeyEvent({ key: 'p', metaKey: true }))
    target.dispatchEvent(editableKeyEvent(false))
    target.dispatchEvent(editableKeyEvent(true))
    expect(actions.calls).toEqual(['quick-open'])
    controller.dispose()
  })
  test('a Ctrl chord a person chose on a Mac runs outside a terminal too', () => {
    const target = new EventTarget()
    const actions = recordingActions()
    const controller = createDevKeyboardController({ target, actions, mac: true })
    const press = () => target.dispatchEvent(keyEvent({ key: 'g', ctrlKey: true }))
    press()
    expect(actions.calls).toEqual([])
    expect(setShortcutChord('dev.focus-mode', { ctrl: true, key: 'g' })).toEqual({ ok: true })
    press()
    resetShortcuts()
    expect(actions.calls).toEqual(['focus'])
    controller.dispose()
  })

  test('Ctrl+Shift+F in a terminal is its search off a Mac; focus mode has its own keys there', () => {
    // The terminal pane opens its search on Ctrl+Shift+F (pane-keys.ts), so off a Mac focus mode
    // is Ctrl+Shift+Z, which works from a terminal too. On a Mac, Cmd+Shift+F stays focus mode.
    setShortcutPlatform('linux')
    const target = new EventTarget()
    const actions = recordingActions()
    const linux = createDevKeyboardController({ target, actions, mac: false })
    target.dispatchEvent(terminalKeyEvent({ key: 'F', ctrlKey: true, shiftKey: true }))
    expect(actions.calls).toEqual([])
    target.dispatchEvent(terminalKeyEvent({ key: 'Z', ctrlKey: true, shiftKey: true }))
    expect(actions.calls).toEqual(['focus'])
    linux.dispose()
    setShortcutPlatform('mac')
    const mac = createDevKeyboardController({ target, actions, mac: true })
    target.dispatchEvent(terminalKeyEvent({ key: 'f', metaKey: true, shiftKey: true }))
    expect(actions.calls).toEqual(['focus', 'focus'])
    mac.dispose()
  })

  test('registers focus and move shortcuts centrally and removes them on dispose', () => {
    const target = new EventTarget()
    const actions = recordingActions()
    const controller = createDevKeyboardController({ target, actions })

    target.dispatchEvent(keyEvent({ key: 'f', metaKey: true, shiftKey: true }))
    expect(actions.calls).toEqual(['focus'])

    target.dispatchEvent(
      keyEvent({ key: 'ArrowRight', metaKey: true, altKey: true, shiftKey: true })
    )
    expect(actions.calls).toEqual(['focus', 'move:1:row'])

    controller.dispose()
    target.dispatchEvent(keyEvent({ key: 'f', metaKey: true, shiftKey: true }))
    expect(actions.calls).toEqual(['focus', 'move:1:row'])
  })

  test('ignores editable targets and held repeats', () => {
    const target = new EventTarget()
    const actions = recordingActions()
    const controller = createDevKeyboardController({ target, actions })

    const inputLike = { tagName: 'INPUT' }
    const editableEvent = new Event('keydown', { cancelable: true })
    Object.assign(editableEvent, { key: 'f', metaKey: true, shiftKey: true })
    Object.defineProperty(editableEvent, 'target', { value: inputLike })
    target.dispatchEvent(editableEvent)
    expect(actions.calls).toEqual([])

    const repeat = new Event('keydown', { cancelable: true })
    Object.assign(repeat, { key: 'f', metaKey: true, shiftKey: true, repeat: true })
    target.dispatchEvent(repeat)
    expect(actions.calls).toEqual([])

    controller.dispose()
  })

  test('on a Mac the two new-terminal chords also run from a text field; nothing else does', () => {
    const target = new EventTarget()
    const actions = recordingActions()
    const controller = createDevKeyboardController({ target, actions, mac: true })
    target.dispatchEvent(fieldKeyEvent({ key: 't', metaKey: true }))
    // Option+T reports a symbol on a Mac; the physical key names the chord.
    const agent = fieldKeyEvent({ key: '†', code: 'KeyT', metaKey: true, altKey: true })
    target.dispatchEvent(agent)
    expect(actions.calls).toEqual(['terminal', 'agent-terminal'])
    expect((agent as KeyboardEvent).defaultPrevented).toBe(true)
    // The field's own Cmd keys, and the pane chords, stay with the field.
    for (const init of [
      { key: 'd', metaKey: true },
      { key: 'w', metaKey: true },
      { key: 'f', metaKey: true, shiftKey: true },
      { key: 't', ctrlKey: true },
    ]) {
      const event = fieldKeyEvent(init)
      target.dispatchEvent(event)
      expect((event as KeyboardEvent).defaultPrevented).toBe(false)
    }
    expect(actions.calls).toEqual(['terminal', 'agent-terminal'])
    controller.dispose()

    // Elsewhere Ctrl+T in a field is the field's own key.
    const other = createDevKeyboardController({ target, actions, mac: false })
    target.dispatchEvent(fieldKeyEvent({ key: 't', ctrlKey: true }))
    target.dispatchEvent(fieldKeyEvent({ key: 't', metaKey: true }))
    expect(actions.calls).toEqual(['terminal', 'agent-terminal'])
    other.dispose()
  })

  test('maps arrow move shortcuts to reading-order directions', () => {
    const actions = recordingActions()
    const shortcuts = devShortcuts(actions)
    const run = (key: string) => {
      const event = keyEvent({ key, metaKey: true, altKey: true, shiftKey: true })
      const shortcut = shortcuts.find((candidate) => candidate.test(event as KeyboardEvent))
      shortcut?.run(event as KeyboardEvent)
    }
    run('ArrowLeft')
    run('ArrowRight')
    run('ArrowUp')
    run('ArrowDown')
    expect(actions.calls).toEqual(['move:-1:row', 'move:1:row', 'move:-1:column', 'move:1:column'])
  })

  test('focus, resize and equalize follow each platform default, from a terminal too', () => {
    const target = new EventTarget()
    const actions = recordingActions()
    setShortcutPlatform('mac')
    const mac = createDevKeyboardController({ target, actions, mac: true })
    target.dispatchEvent(terminalKeyEvent({ key: 'ArrowLeft', metaKey: true, altKey: true }))
    target.dispatchEvent(keyEvent({ key: 'ArrowUp', metaKey: true, ctrlKey: true }))
    target.dispatchEvent(keyEvent({ key: '=', metaKey: true, ctrlKey: true }))
    target.dispatchEvent(terminalKeyEvent({ key: 'j', metaKey: true }))
    target.dispatchEvent(terminalKeyEvent({ key: '∆', code: 'KeyJ', metaKey: true, altKey: true }))
    target.dispatchEvent(keyEvent({ key: 'w', metaKey: true, altKey: true, code: 'KeyW' }))
    target.dispatchEvent(keyEvent({ key: 'r', metaKey: true, shiftKey: true }))
    // A pane's name was a double click on its title only.
    target.dispatchEvent(terminalKeyEvent({ key: '®', code: 'KeyR', metaKey: true, altKey: true }))
    mac.dispose()
    expect(actions.calls).toEqual([
      'focus-pane:left',
      'resize:up',
      'equalize',
      'toggle-split',
      'swap-split',
      'close-session',
      'rename-session',
      'rename-pane',
    ])
    actions.calls.length = 0
    setShortcutPlatform('linux')
    const linux = createDevKeyboardController({ target, actions, mac: false })
    // Alt+arrow is taken from the program in a terminal, as Windows Terminal and zellij do.
    target.dispatchEvent(terminalKeyEvent({ key: 'ArrowRight', altKey: true }))
    target.dispatchEvent(terminalKeyEvent({ key: 'L', altKey: true, shiftKey: true, code: 'KeyL' }))
    target.dispatchEvent(terminalKeyEvent({ key: 'E', altKey: true, shiftKey: true, code: 'KeyE' }))
    target.dispatchEvent(
      terminalKeyEvent({ key: 'J', ctrlKey: true, shiftKey: true, code: 'KeyJ' })
    )
    target.dispatchEvent(
      terminalKeyEvent({ key: 'K', ctrlKey: true, shiftKey: true, code: 'KeyK' })
    )
    // Alt+Shift+W closes the session, from the terminal and from the page (#336 Q32).
    target.dispatchEvent(terminalKeyEvent({ key: 'W', altKey: true, shiftKey: true, code: 'KeyW' }))
    target.dispatchEvent(keyEvent({ key: 'W', altKey: true, shiftKey: true, code: 'KeyW' }))
    target.dispatchEvent(terminalKeyEvent({ key: 'F2', code: 'F2', ctrlKey: true, shiftKey: true }))
    // Plain Alt+B is still the shell's word motion.
    target.dispatchEvent(terminalKeyEvent({ key: 'b', altKey: true, code: 'KeyB' }))
    linux.dispose()
    setShortcutPlatform('mac')
    expect(actions.calls).toEqual([
      'focus-pane:right',
      'resize:right',
      'equalize',
      'toggle-split',
      'swap-split',
      'close-session',
      'close-session',
      'rename-pane',
    ])
  })

  test('Cmd/Ctrl+Shift+N opens New worktree; unshifted N is New session; plain N is typing', () => {
    const target = new EventTarget()
    const actions = recordingActions()
    const controller = createDevKeyboardController({ target, actions })
    const chord = keyEvent({ key: 'N', metaKey: true, shiftKey: true })
    target.dispatchEvent(chord)
    expect(actions.calls).toEqual(['new-worktree'])
    expect((chord as KeyboardEvent).defaultPrevented).toBe(true)
    // On a Mac, Ctrl is not ⌘: Ctrl+Shift+N is not the chord.
    target.dispatchEvent(keyEvent({ key: 'n', ctrlKey: true, shiftKey: true }))
    target.dispatchEvent(keyEvent({ key: 'n', metaKey: true }))
    target.dispatchEvent(keyEvent({ key: 'n' }))
    expect(actions.calls).toEqual(['new-worktree', 'session'])
    controller.dispose()
  })

  test('does not treat plain keys or wrong modifiers as shortcuts', () => {
    const actions = recordingActions()
    const shortcuts = devShortcuts(actions)
    const plain = keyEvent({ key: 'f' }) as KeyboardEvent
    const altShiftF = keyEvent({ key: 'f', altKey: true, shiftKey: true }) as KeyboardEvent
    expect(shortcuts.some((shortcut) => shortcut.test(plain))).toBe(false)
    expect(shortcuts.some((shortcut) => shortcut.test(altShiftF))).toBe(false)
    expect(actions.calls).toEqual([])
  })

  test('duck-typed editable detection works without DOM globals', () => {
    expect(isEditableTarget({ tagName: 'INPUT' })).toBe(true)
    expect(isEditableTarget({ tagName: 'textarea' })).toBe(true)
    expect(isEditableTarget({ tagName: 'DIV', isContentEditable: true })).toBe(true)
    expect(isEditableTarget({ tagName: 'DIV' })).toBe(false)
    expect(isEditableTarget(null)).toBe(false)
  })

  test('the terminal chords open, split, close and walk the panes', () => {
    const target = new EventTarget()
    const actions = recordingActions()
    const controller = createDevKeyboardController({ target, actions, mac: true })
    const press = (init: Partial<KeyboardEvent> & { key: string }) =>
      target.dispatchEvent(keyEvent({ metaKey: true, ...init }))

    press({ key: 't' })
    press({ key: '†', code: 'KeyT', altKey: true })
    press({ key: 'd' })
    press({ key: 'D', shiftKey: true })
    press({ key: 'w' })
    press({ key: 'T', shiftKey: true })
    press({ key: ']' })
    press({ key: '[' })
    press({ key: 'n' })
    expect(actions.calls).toEqual([
      'terminal',
      'agent-terminal',
      'split:row',
      'split:column',
      'close',
      'reopen',
      'focus:1',
      'focus:-1',
      'session',
    ])
    controller.dispose()
  })

  test('inside a terminal on a Mac, Cmd chords work and Ctrl keys stay with the program', () => {
    const target = new EventTarget()
    const actions = recordingActions()
    const controller = createDevKeyboardController({ target, actions, mac: true })

    target.dispatchEvent(terminalKeyEvent({ key: 't', metaKey: true }))
    target.dispatchEvent(terminalKeyEvent({ key: 'w', metaKey: true }))
    expect(actions.calls).toEqual(['terminal', 'close'])

    // Ctrl+W deletes a word, Ctrl+D ends input, Ctrl+T transposes: none of them is ours.
    for (const key of ['w', 'd', 't', 'n', ']'])
      target.dispatchEvent(terminalKeyEvent({ key, ctrlKey: true }))
    expect(actions.calls).toEqual(['terminal', 'close'])
    expect(isDevChordInTerminal({ key: 'w', ctrlKey: true }, true)).toBe(false)
    expect(isDevChordInTerminal({ key: 'w', metaKey: true }, true)).toBe(true)
    // A Cmd chord nothing is bound to still reaches the terminal (Cmd+V, Cmd+C).
    expect(isDevChordInTerminal({ key: 'v', metaKey: true }, true)).toBe(false)
    controller.dispose()
  })

  test('on a Mac a bare Ctrl key outside a terminal is not the Cmd chord', () => {
    const target = new EventTarget()
    const actions = recordingActions()
    const controller = createDevKeyboardController({ target, actions, mac: true })

    // Focus on a pane whose terminal has no input: Ctrl+W must not close it.
    for (const key of ['w', 'd', 't']) target.dispatchEvent(keyEvent({ key, ctrlKey: true }))
    expect(actions.calls).toEqual([])
    target.dispatchEvent(keyEvent({ key: 'w', metaKey: true }))
    expect(actions.calls).toEqual(['close'])
    controller.dispose()
  })

  test('inside a terminal elsewhere, plain Ctrl keys stay with the program', () => {
    setShortcutPlatform('linux')
    const target = new EventTarget()
    const actions = recordingActions()
    const controller = createDevKeyboardController({ target, actions, mac: false })

    for (const key of ['w', 'd', 't', 'n'])
      target.dispatchEvent(terminalKeyEvent({ key, ctrlKey: true }))
    expect(actions.calls).toEqual([])

    // Linux's own defaults: Ctrl+Shift with the Mac's letters.
    target.dispatchEvent(terminalKeyEvent({ key: 'T', ctrlKey: true, shiftKey: true }))
    target.dispatchEvent(terminalKeyEvent({ key: 'D', ctrlKey: true, shiftKey: true }))
    target.dispatchEvent(terminalKeyEvent({ key: 'D', code: 'KeyD', altKey: true, shiftKey: true }))
    target.dispatchEvent(terminalKeyEvent({ key: 'W', ctrlKey: true, shiftKey: true }))
    target.dispatchEvent(terminalKeyEvent({ key: 'A', ctrlKey: true, shiftKey: true }))
    expect(actions.calls).toEqual([
      'terminal',
      'split:row',
      'split:column',
      'close',
      'agent-terminal',
    ])
    expect(terminalYieldsChord({ ctrlKey: true }, false)).toBe(false)
    expect(terminalYieldsChord({ altKey: true, key: 'b' }, false)).toBe(false)
    expect(terminalYieldsChord({ ctrlKey: true, shiftKey: true }, false)).toBe(true)
    expect(terminalYieldsChord({ altKey: true, key: '3', code: 'Digit3' }, false)).toBe(true)
    expect(terminalYieldsChord({ ctrlKey: true, key: 'PageDown' }, false)).toBe(true)
    controller.dispose()
    setShortcutPlatform('mac')
  })

  test('an editor or a form field outside a terminal still keeps every key', () => {
    const target = new EventTarget()
    const actions = recordingActions()
    const controller = createDevKeyboardController({ target, actions, mac: true })
    const event = keyEvent({ key: 'd', metaKey: true })
    Object.defineProperty(event, 'target', {
      value: { tagName: 'DIV', isContentEditable: true, closest: () => null },
    })
    target.dispatchEvent(event)
    expect(actions.calls).toEqual([])
    controller.dispose()
  })
})

describe('Dev tab chords', () => {
  test('the brace pair walks the tabs and a digit goes to one', () => {
    const target = new EventTarget()
    const actions = recordingActions()
    const controller = createDevKeyboardController({ target, actions })
    target.dispatchEvent(keyEvent({ key: '}', metaKey: true, shiftKey: true }))
    target.dispatchEvent(keyEvent({ key: '{', metaKey: true, shiftKey: true }))
    target.dispatchEvent(keyEvent({ key: '3', metaKey: true }))
    expect(actions.calls).toEqual(['tab:1', 'tab:-1', 'tab-at:2'])
    controller.dispose()
  })

  test('a tab chord is not taken while tabs are off', () => {
    const target = new EventTarget()
    const actions = recordingActions()
    const controller = createDevKeyboardController({ target, actions })
    tabsOn = false
    const off = keyEvent({ key: '2', metaKey: true })
    target.dispatchEvent(off)
    expect(off.defaultPrevented).toBe(false)
    tabsOn = true
    const on = keyEvent({ key: '2', metaKey: true })
    target.dispatchEvent(on)
    expect(on.defaultPrevented).toBe(true)
    controller.dispose()
  })

  test('the terminal keeps the tab keys while tabs are off', () => {
    // Tabs are on by default (the horizontal layout); the vertical layout turns them off.
    setDevSessionLayout('vertical')
    try {
      expect(isDevChordInTerminal({ key: '2', metaKey: true }, true)).toBe(false)
      expect(isDevChordInTerminal({ key: 't', metaKey: true }, true)).toBe(true)
    } finally {
      setDevSessionLayout('horizontal')
    }
  })
})

describe('Back to the last pane or tab (Hyprland focuscurrentorlast, former workspace)', () => {
  test('a Mac takes ⌘⌥P and ⌘⌥B from a terminal, read by the physical key', () => {
    setDevSessionLayout('horizontal')
    const target = new EventTarget()
    const actions = recordingActions()
    const controller = createDevKeyboardController({ target, actions, mac: true })
    target.dispatchEvent(terminalKeyEvent({ key: 'π', code: 'KeyP', metaKey: true, altKey: true }))
    target.dispatchEvent(terminalKeyEvent({ key: '∫', code: 'KeyB', metaKey: true, altKey: true }))
    expect(actions.calls).toEqual(['pane-last', 'tab-last'])
    controller.dispose()
  })
  test('Linux takes Alt+Shift+P and Alt+Shift+B from a terminal', () => {
    setShortcutPlatform('linux')
    setDevSessionLayout('horizontal')
    const target = new EventTarget()
    const actions = recordingActions()
    const controller = createDevKeyboardController({ target, actions, mac: false })
    target.dispatchEvent(terminalKeyEvent({ key: 'P', code: 'KeyP', altKey: true, shiftKey: true }))
    target.dispatchEvent(terminalKeyEvent({ key: 'B', code: 'KeyB', altKey: true, shiftKey: true }))
    expect(actions.calls).toEqual(['pane-last', 'tab-last'])
    controller.dispose()
    setShortcutPlatform('mac')
  })
})

describe('App-wide chords in a terminal', () => {
  test('Linux yields app-wide shortcuts from a terminal and respects rebinds and off', () => {
    setShortcutPlatform('linux')
    try {
      expect(isDevChordInTerminal({ key: 'k', ctrlKey: true }, false)).toBe(true)
      expect(isDevChordInTerminal({ key: ',', ctrlKey: true }, false)).toBe(true)
      expect(isDevChordInTerminal({ key: 'b', ctrlKey: true }, false)).toBe(true)
      expect(isDevChordInTerminal({ key: '/', ctrlKey: true }, false)).toBe(true)
      expect(
        isDevChordInTerminal({ key: '!', code: 'Digit1', ctrlKey: true, shiftKey: true }, false)
      ).toBe(true)
      expect(
        isDevChordInTerminal({ key: 'T', code: 'KeyT', altKey: true, shiftKey: true }, false)
      ).toBe(true)
      // Turning off or rebinding an app chord gives the old keys back to the terminal.
      expect(setShortcutChord('app.sidebar', null)).toEqual({ ok: true })
      expect(isDevChordInTerminal({ key: 'b', ctrlKey: true }, false)).toBe(false)
      expect(setShortcutChord('app.search', { key: 'o', ctrl: true, shift: true })).toEqual({
        ok: true,
      })
      expect(isDevChordInTerminal({ key: 'k', ctrlKey: true }, false)).toBe(false)
      expect(isDevChordInTerminal({ key: 'O', ctrlKey: true, shiftKey: true }, false)).toBe(true)
    } finally {
      resetShortcuts()
      setShortcutPlatform('mac')
    }
  })

  test('macOS yields Cmd app-wide chords from a terminal while keeping bare Ctrl with the program', () => {
    setShortcutPlatform('mac')
    expect(isDevChordInTerminal({ key: 'k', metaKey: true }, true)).toBe(true)
    expect(isDevChordInTerminal({ key: ',', metaKey: true }, true)).toBe(true)
    expect(isDevChordInTerminal({ key: 'b', metaKey: true }, true)).toBe(true)
    expect(isDevChordInTerminal({ key: '/', metaKey: true }, true)).toBe(true)
    expect(
      isDevChordInTerminal({ key: '1', code: 'Digit1', ctrlKey: true, metaKey: true }, true)
    ).toBe(true)
    // Bare Ctrl+K / Ctrl+B / Ctrl+/ stay with readline/tmux on a Mac.
    expect(isDevChordInTerminal({ key: 'k', ctrlKey: true }, true)).toBe(false)
    expect(isDevChordInTerminal({ key: 'b', ctrlKey: true }, true)).toBe(false)
    expect(isDevChordInTerminal({ key: '/', ctrlKey: true }, true)).toBe(false)
  })
})
