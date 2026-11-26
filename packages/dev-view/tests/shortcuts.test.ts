import { describe, expect, test } from 'bun:test'

import {
  chordCaps,
  TOAST_REGION_HOTKEY,
  matchShortcut,
  matchingShortcut,
  shortcutConflicts,
  shortcutRegistry,
  shortcutRows,
  shortcutsForView,
} from '../src/shortcuts'

describe('shortcut registry', () => {
  test('every chord has a unique id and no two chords in one view share keys', () => {
    const ids = shortcutRegistry.map((entry) => entry.id)
    expect(new Set(ids).size).toBe(ids.length)
    expect([...shortcutConflicts()]).toEqual([])
  })

  test('a chord matches only its exact modifiers', () => {
    expect(matchShortcut({ key: 'K', metaKey: true }, 'app.search')).toBe(true)
    expect(matchShortcut({ key: 'k', ctrlKey: true }, 'app.search')).toBe(true)
    expect(matchShortcut({ key: 'k', metaKey: true, shiftKey: true }, 'app.search')).toBe(false)
    expect(matchShortcut({ key: 'k' }, 'app.search')).toBe(false)
    expect(matchShortcut({ key: 'ArrowUp', altKey: true }, 'agent.channel-previous')).toBe(true)
    // Alt+Up with Cmd held is the Dev pane move, not a channel move.
    expect(
      matchShortcut({ key: 'ArrowUp', altKey: true, metaKey: true }, 'agent.channel-previous')
    ).toBe(false)
    expect(matchingShortcut({ key: 'ArrowUp', altKey: true, metaKey: true }, 'dev')?.id).toBe(
      'dev.pane-move-up'
    )
  })

  test('with Alt held, a letter is read from the physical key (macOS types a symbol)', () => {
    const optionT = { key: '†', code: 'KeyT', altKey: true, metaKey: true }
    expect(matchShortcut(optionT, 'dev.new-agent-terminal')).toBe(true)
    expect(matchShortcut(optionT, 'dev.new-terminal')).toBe(false)
    expect(matchShortcut({ key: 't', code: 'KeyT', metaKey: true }, 'dev.new-terminal')).toBe(true)
    // Without Alt the layout's own character decides, so a remapped layout keeps its letters.
    expect(matchShortcut({ key: 'k', code: 'KeyT', metaKey: true }, 'dev.new-terminal')).toBe(false)
  })

  test('a view lists its own chords, and the app-wide ones only when asked', () => {
    expect(shortcutsForView('dev').every((entry) => entry.scope === 'dev')).toBe(true)
    expect(shortcutsForView('agent', true).some((entry) => entry.id === 'app.settings')).toBe(true)
    expect(shortcutsForView('agent').some((entry) => entry.id === 'app.settings')).toBe(false)
  })

  test('the Help Center rows read as before: arrow chords collapse to one row', () => {
    expect(shortcutRows(shortcutsForView('dev'), '⌘')).toEqual([
      { id: 'dev.new-terminal', label: 'New terminal', keys: ['⌘', 'T'], conflicts: [] },
      {
        id: 'dev.new-agent-terminal',
        label: 'New agent terminal',
        keys: ['⌘', 'Alt', 'T'],
        conflicts: [],
      },
      { id: 'dev.split-right', label: 'Split right', keys: ['⌘', 'D'], conflicts: [] },
      { id: 'dev.split-down', label: 'Split down', keys: ['⌘', '⇧', 'D'], conflicts: [] },
      {
        id: 'dev.float-pane',
        label: 'Float the focused pane',
        keys: ['⌘', 'Alt', '↩'],
        conflicts: [],
      },
      { id: 'dev.zoom-pane', label: 'Zoom the focused pane', keys: ['⌘', '⇧', '↩'], conflicts: [] },
      { id: 'dev.close-pane', label: 'Close the focused pane', keys: ['⌘', 'W'], conflicts: [] },
      {
        id: 'dev.reopen-pane',
        label: 'Reopen the last closed pane',
        keys: ['⌘', '⇧', 'T'],
        conflicts: [],
      },
      { id: 'dev.pane-focus', label: 'Previous or next pane', keys: ['⌘', '[/]'], conflicts: [] },
      {
        id: 'dev.tab-focus',
        label: 'Previous or next tab',
        keys: ['⌘', '⇧', '[/]'],
        conflicts: [],
      },
      { id: 'dev.tab-go', label: 'Go to tab', keys: ['⌘', '1–9'], conflicts: [] },
      { id: 'dev.new-session', label: 'New session', keys: ['⌘', 'N'], conflicts: [] },
      { id: 'dev.focus-mode', label: 'Toggle focus mode', keys: ['⌘', '⇧', 'F'], conflicts: [] },
      { id: 'dev.quick-open', label: 'Open a file', keys: ['⌘', 'P'], conflicts: [] },
      { id: 'dev.new-worktree', label: 'New worktree', keys: ['⌘', '⇧', 'N'], conflicts: [] },
      {
        id: 'dev.browser-pick',
        label: 'Select an element in the browser',
        keys: ['⌘', '⇧', 'C'],
        conflicts: [],
      },
      {
        id: 'dev.browser-screenshot',
        label: 'Send a browser screenshot to chat',
        keys: ['⌘', '⇧', 'S'],
        conflicts: [],
      },
      {
        id: 'dev.browser-full-page',
        label: 'Send the whole page to chat',
        keys: ['⌘', 'Alt', 'S'],
        conflicts: [],
      },
      {
        id: 'dev.browser-annotate',
        label: 'Annotate the browser page',
        keys: ['⌘', 'Alt', 'A'],
        conflicts: [],
      },
      {
        id: 'dev.pane-move',
        label: 'Move the focused pane',
        keys: ['⌘', 'Alt', '←/→/↑/↓'],
        conflicts: [],
      },
    ])
    const agent = shortcutRows(shortcutsForView('agent'), 'Ctrl')
    expect(agent.map((row) => row.label)).toEqual([
      'Search the conversation',
      'Mark everything as read',
      'Mark the channel unread',
      'Focus the composer',
      'Move between channels',
    ])
    expect(agent.at(-1)?.keys).toEqual(['Alt', '↑/↓'])
  })

  test('New worktree is Cmd/Ctrl+Shift+N in the Dev view', () => {
    const entry = shortcutRegistry.find((candidate) => candidate.id === 'dev.new-worktree')
    expect(entry).toMatchObject({
      label: 'New worktree',
      scope: 'dev',
      mod: true,
      shift: true,
      key: 'n',
    })
    expect(entry?.alt).toBeUndefined()
    expect(matchShortcut({ key: 'N', metaKey: true, shiftKey: true }, 'dev.new-worktree')).toBe(
      true
    )
    expect(matchShortcut({ key: 'n', ctrlKey: true, shiftKey: true }, 'dev.new-worktree')).toBe(
      true
    )
    expect(matchShortcut({ key: 'n', metaKey: true }, 'dev.new-worktree')).toBe(false)
    expect(matchingShortcut({ key: 'n', metaKey: true, shiftKey: true }, 'dev')?.id).toBe(
      'dev.new-worktree'
    )
  })

  test('a duplicated chord is reported on both entries', () => {
    const duplicated = [
      shortcutRegistry.find((entry) => entry.id === 'agent.focus-composer')!,
      { ...shortcutRegistry.find((entry) => entry.id === 'agent.mark-unread')!, key: 'm' },
    ]
    expect([...shortcutConflicts(duplicated)]).toEqual([
      ['agent.focus-composer', ['agent.mark-unread']],
      ['agent.mark-unread', ['agent.focus-composer']],
    ])
  })
})

/**
 * The toast library's own test (ui-sdk's `matchesShortcut`): the key matches by its code when the
 * typed character is not a plain letter, and each modifier is down exactly when the chord names it.
 */
const toastHotkeyFires = (event: {
  key: string
  code: string
  metaKey: boolean
  altKey: boolean
  shiftKey: boolean
  ctrlKey?: boolean
}) => {
  const keys = TOAST_REGION_HOTKEY.split('+')
  const key = keys.at(-1)!.toUpperCase()
  const typed = event.key.toLowerCase()
  const keyMatches =
    typed === key.toLowerCase() || (!/^[a-z0-9]$/.test(typed) && event.code === `Key${key}`)
  return (
    keyMatches &&
    event.metaKey === keys.includes('meta') &&
    (event.ctrlKey ?? false) === keys.includes('ctrl') &&
    event.altKey === keys.includes('alt') &&
    event.shiftKey === keys.includes('shift')
  )
}

describe('toast region hotkey', () => {
  test('New agent terminal does not also focus the toast stack', () => {
    const chord = { key: '†', code: 'KeyT', metaKey: true, altKey: true, shiftKey: false }
    expect(matchShortcut(chord, 'dev.new-agent-terminal')).toBe(true)
    expect(toastHotkeyFires(chord)).toBe(false)
    expect(toastHotkeyFires({ ...chord, metaKey: false, shiftKey: true })).toBe(true)
  })
})

test('a pane action tooltip draws its chord in the platform order', () => {
  expect(chordCaps('dev.split-down', '⌘')).toEqual(['⇧', '⌘', 'D'])
  expect(chordCaps('dev.float-pane', '⌘')).toEqual(['⌥', '⌘', '↩'])
  expect(chordCaps('dev.zoom-pane', '⌘')).toEqual(['⇧', '⌘', '↩'])
  expect(chordCaps('dev.close-pane', 'Ctrl')).toEqual(['Ctrl', 'W'])
})
