// Issue #396 pane experience models: permissioned clipboard copy with typed
// denial degradation, in-pane search state with match counts, shell kinds, and
// the TUI/IME-safe surface key routing.
import { describe, expect, test } from 'bun:test'

import {
  applyCopyOutcome,
  classifyClipboardFailure,
  clipboardPresentation,
  createClipboardState,
  OSC52_MAX_BYTES,
  osc52ClipboardText,
} from '../src/terminal/clipboard'
import { shellKindOf } from '../src/terminal/shell-fallback'
import { isImeComposing, isSurfacePasteKey, routePaneKey } from '../src/terminal/pane-keys'
import { terminalConnectionErrorMessage } from '../src/terminal/connection-errors'
import {
  createSearchState,
  searchClose,
  searchConsumeStep,
  searchOpen,
  searchPresentation,
  searchSetQuery,
  searchSetResults,
  searchSetUnavailable,
  searchStep,
  searchToggleCaseSensitive,
} from '../src/terminal/search-model'
import { setShortcutPlatform } from '../src/shortcuts'

describe('terminal connection error feedback', () => {
  test('explains generation drops and ambiguous input without exposing host messages', () => {
    expect(terminalConnectionErrorMessage('stale_generation')).toContain('Queued input was dropped')
    expect(terminalConnectionErrorMessage('delivery_ambiguous')).toContain(
      'Input may have been sent'
    )
    expect(terminalConnectionErrorMessage('runtime_node_unavailable')).toBe(
      'The terminal runtime is unavailable.'
    )
  })
})

describe('permissioned clipboard copy', () => {
  test('a denial degrades the affordance typed, with a repair hint', () => {
    let state = createClipboardState()
    expect(clipboardPresentation(state)).toMatchObject({ label: 'Copy', degraded: false })
    state = applyCopyOutcome(state, 'denied')
    const presentation = clipboardPresentation(state)
    expect(presentation.degraded).toBe(true)
    expect(presentation.label).toBe('Copy blocked')
    expect(presentation.hint).toContain('copy shortcut')
    expect(presentation.announcement).toContain('denied')
  })

  test('an unavailable clipboard API is distinct from a denial', () => {
    const state = applyCopyOutcome(createClipboardState(), 'unavailable')
    expect(clipboardPresentation(state).label).toBe('Copy unavailable')
    expect(clipboardPresentation(state).degraded).toBe(true)
  })

  test('granted copy reports success without degrading', () => {
    const state = applyCopyOutcome(createClipboardState(), 'granted')
    const presentation = clipboardPresentation(state)
    expect(presentation.label).toBe('Copied')
    expect(presentation.degraded).toBe(false)
  })

  test('failures classify: permission refusal is denied, everything else unavailable', () => {
    expect(classifyClipboardFailure(new DOMException('nope', 'NotAllowedError'))).toBe('denied')
    expect(classifyClipboardFailure(new DOMException('secure', 'SecurityError'))).toBe('denied')
    expect(classifyClipboardFailure(new Error('weird'))).toBe('unavailable')
    expect(classifyClipboardFailure(undefined)).toBe('unavailable')
  })
})

describe('in-pane search state', () => {
  test('query, stepping, and results drive the live count', () => {
    let state = searchOpen(createSearchState())
    expect(searchPresentation(state).count).toBe('')
    state = searchSetQuery(state, 'bun test')
    expect(searchPresentation(state)).toMatchObject({
      count: '',
      searching: true,
      steppable: false,
    })
    state = searchSetResults(state, { resultCount: 12, resultIndex: 2 })
    expect(searchPresentation(state)).toEqual({ count: '3 of 12 matches', steppable: true })
    // An out-of-range index never fabricates an ordinal.
    state = searchSetResults(state, { resultCount: 3, resultIndex: 99 })
    expect(searchPresentation(state).count).toBe('3 of 3 matches')
  })

  test('zero matches and empty queries disable stepping honestly', () => {
    let state = searchSetQuery(searchOpen(createSearchState()), 'zzz')
    state = searchSetResults(state, { resultCount: 0, resultIndex: -1 })
    expect(searchPresentation(state)).toEqual({ count: 'No matches', steppable: false })
    // Stepping without a query is a no-op request.
    expect(searchStep(createSearchState(), 'next').requested).toBeUndefined()
  })

  test('close clears results and pending steps; case toggle invalidates results', () => {
    let state = searchSetResults(searchSetQuery(searchOpen(createSearchState()), 'x'), {
      resultCount: 2,
      resultIndex: 0,
    })
    state = searchStep(state, 'next')
    expect(state.requested).toBe('next')
    state = searchClose(state)
    expect(state).toMatchObject({ open: false, results: undefined, requested: undefined })
    state = searchToggleCaseSensitive(searchSetQuery(searchOpen(state), 'x'))
    expect(state.caseSensitive).toBe(true)
    expect(state.results).toBeUndefined()
  })

  test('a failed addon load reports unavailable until the next query or reopen retries (lazy search)', () => {
    let state = searchSetQuery(searchOpen(createSearchState()), 'needle')
    state = searchSetUnavailable(state)
    expect(searchPresentation(state)).toEqual({ count: 'Search unavailable', steppable: false })
    // A closed search stays quiet: nothing is reported for a bar nobody sees.
    expect(searchSetUnavailable(searchClose(state)).unavailable).toBeUndefined()
    // Re-pressing the shortcut while open does not pretend a retry happened.
    expect(searchOpen(state).unavailable).toBe(true)
    // Typing, toggling case, reopening and real results all clear the notice.
    expect(searchSetQuery(state, 'needle2').unavailable).toBeUndefined()
    expect(searchToggleCaseSensitive(state).unavailable).toBeUndefined()
    expect(searchOpen(searchClose(state)).unavailable).toBeUndefined()
    expect(searchSetResults(state, { resultCount: 2, resultIndex: 0 }).unavailable).toBeUndefined()
  })

  test('the ordinal is pane-owned, wraps, and survives a -1 addon index (#594)', () => {
    let state = searchSetQuery(searchOpen(createSearchState()), 'needle')
    state = searchSetResults(state, { resultCount: 3, resultIndex: 0 })
    expect(searchPresentation(state).count).toBe('1 of 3 matches')

    state = searchStep(state, 'next')
    expect(searchPresentation(state).count).toBe('2 of 3 matches')
    // The addon's decoration bookkeeping misses and reports -1; the ordinal
    // the pane already moved to must hold instead of snapping back to "1 of 3".
    state = searchSetResults(state, { resultCount: 3, resultIndex: -1 })
    expect(searchPresentation(state).count).toBe('2 of 3 matches')

    state = searchStep(searchConsumeStep(state), 'next')
    expect(searchPresentation(state).count).toBe('3 of 3 matches')
    // Wrapping forward returns to the first match...
    state = searchStep(searchConsumeStep(state), 'next')
    expect(searchPresentation(state).count).toBe('1 of 3 matches')
    // ...and wrapping backwards returns to the last.
    state = searchStep(searchConsumeStep(state), 'previous')
    expect(searchPresentation(state).count).toBe('3 of 3 matches')

    // A shrinking result set clamps the ordinal instead of reporting a match
    // that no longer exists.
    state = searchSetResults(state, { resultCount: 2, resultIndex: -1 })
    expect(searchPresentation(state).count).toBe('2 of 2 matches')
    // A fresh query resets to the first match the addon reports.
    state = searchSetResults(searchSetQuery(state, 'other'), {
      resultCount: 4,
      resultIndex: 1,
    })
    expect(searchPresentation(state).count).toBe('2 of 4 matches')
  })
})

describe('shell kinds', () => {
  test('a path names its shell, on Windows too', () => {
    expect(shellKindOf('/usr/local/bin/elvish')).toBe('unknown')
    expect(shellKindOf('/bin/bash')).toBe('bash')
    expect(shellKindOf('C:\\Program Files\\PowerShell\\7\\pwsh.exe')).toBe('pwsh')
    expect(shellKindOf('C:\\WINDOWS\\system32\\cmd.exe')).toBe('unknown')
  })
})

const key = (overrides: Partial<Parameters<typeof routePaneKey>[0]> = {}) => ({
  key: 'x',
  metaKey: false,
  ctrlKey: false,
  shiftKey: false,
  altKey: false,
  ...overrides,
})

describe('surface key routing (TUI pass-through, IME-safe)', () => {
  test('plain Ctrl+F and Ctrl+C reach the terminal untouched (readline regression)', () => {
    expect(routePaneKey(key({ key: 'f', ctrlKey: true }), 'raw')).toBe('none')
    expect(routePaneKey(key({ key: 'c', ctrlKey: true }), 'raw')).toBe('none')
  })

  test('Cmd+Shift+F is left to the Dev view (focus mode on a Mac), not taken for search', () => {
    expect(routePaneKey(key({ key: 'f', metaKey: true, shiftKey: true }), 'raw')).toBe('none')
  })

  test('search opens via Cmd+F and Ctrl+Shift+F; copy mirrors the convention', () => {
    setShortcutPlatform('mac')
    expect(routePaneKey(key({ key: 'f', metaKey: true }), 'raw')).toBe('search')
    expect(routePaneKey(key({ key: 'c', metaKey: true }), 'raw')).toBe('copy-selection')
    setShortcutPlatform('linux')
    expect(routePaneKey(key({ key: 'F', ctrlKey: true, shiftKey: true }), 'raw')).toBe('search')
    expect(routePaneKey(key({ key: 'C', ctrlKey: true, shiftKey: true }), 'raw')).toBe(
      'copy-selection'
    )
    // Omarchy's Super+C sends Ctrl+Insert, the old universal copy.
    expect(routePaneKey(key({ key: 'Insert', ctrlKey: true }), 'raw')).toBe('copy-selection')
    setShortcutPlatform(undefined)
  })

  test('shifted Ctrl+C with alt and unmodified keys stay terminal-bound', () => {
    expect(
      routePaneKey(key({ key: 'C', ctrlKey: true, shiftKey: true, altKey: true }), 'raw')
    ).toBe('none')
    expect(routePaneKey(key({ key: 'f' }), 'raw')).toBe('none')
  })

  test('IME composition keys are never intercepted', () => {
    expect(routePaneKey(key({ key: 'f', metaKey: true, isComposing: true }), 'raw')).toBe('none')
    expect(routePaneKey(key({ key: 'f', metaKey: true, keyCode: 229 }), 'raw')).toBe('none')
    expect(isImeComposing(key({ isComposing: true }))).toBe(true)
    expect(isImeComposing(key({ keyCode: 229 }))).toBe(true)
    expect(isImeComposing(key({}))).toBe(false)
  })

  test('routing is identical in both editor modes (raw mode is pass-through)', () => {
    setShortcutPlatform('mac')
    for (const mode of ['compose', 'raw'] as const) {
      expect(routePaneKey(key({ key: 'a' }), mode)).toBe('none')
      expect(routePaneKey(key({ key: 'f', metaKey: true }), mode)).toBe('search')
    }
    setShortcutPlatform(undefined)
  })

  test('plain Ctrl+V yields to native paste off macOS and stays raw on macOS', () => {
    try {
      setShortcutPlatform('linux')
      expect(isSurfacePasteKey(key({ key: 'v', ctrlKey: true }))).toBe(true)
      expect(isSurfacePasteKey(key({ key: 'V', ctrlKey: true }))).toBe(true)
      const paste = key({ key: 'v', ctrlKey: true })
      expect(isSurfacePasteKey(paste, 'raw')).toBe(false)
      expect(isSurfacePasteKey(paste, 'compose', true)).toBe(false)
      expect(isSurfacePasteKey(key({ key: 'v', ctrlKey: true, shiftKey: true }))).toBe(false)
      expect(isSurfacePasteKey(key({ key: 'v', ctrlKey: true, altKey: true }))).toBe(false)
      expect(isSurfacePasteKey(key({ key: 'v', ctrlKey: true, metaKey: true }))).toBe(false)
      expect(isSurfacePasteKey(key({ key: 'v', ctrlKey: true, isComposing: true }))).toBe(false)
      expect(isSurfacePasteKey(key({ key: 'v', ctrlKey: true, keyCode: 229 }))).toBe(false)

      setShortcutPlatform('windows')
      expect(isSurfacePasteKey(key({ key: 'v', ctrlKey: true }))).toBe(true)

      setShortcutPlatform('mac')
      expect(isSurfacePasteKey(key({ key: 'v', ctrlKey: true }))).toBe(false)
      expect(isSurfacePasteKey(key({ key: 'v', metaKey: true }))).toBe(false)
    } finally {
      setShortcutPlatform(undefined)
    }
  })
})

const encode = (text: string) => btoa(String.fromCharCode(...new TextEncoder().encode(text)))

describe('OSC 52: agent TUIs copy through the terminal', () => {
  test('a write carries its UTF-8 text, whatever selection it names', () => {
    expect(osc52ClipboardText(`c;${encode('npm run build')}`)).toBe('npm run build')
    expect(osc52ClipboardText(`;${encode('héllo → 世界')}`)).toBe('héllo → 世界')
    expect(osc52ClipboardText(`p;${encode('x')}`)).toBe('x')
  })
  test('a read, an empty payload, junk or an oversized copy writes nothing', () => {
    expect(osc52ClipboardText('c;?')).toBeUndefined()
    expect(osc52ClipboardText('c;')).toBeUndefined()
    expect(osc52ClipboardText('no-separator')).toBeUndefined()
    expect(osc52ClipboardText('c;not base64!')).toBeUndefined()
    expect(osc52ClipboardText(`c;${btoa('\xff\xfe')}`)).toBeUndefined()
    expect(osc52ClipboardText(`c;${'A'.repeat((OSC52_MAX_BYTES / 3) * 4 + 8)}`)).toBeUndefined()
  })
})
