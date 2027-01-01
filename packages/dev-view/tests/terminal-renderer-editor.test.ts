// Issue #396 renderer policy and terminal paste: WebGL→DOM fallback ladder
// (init failure, bounded context-loss recovery) and the massive/control paste
// confirmation.
import { describe, expect, jest, test } from 'bun:test'

import { applyObservation, createBlocksState } from '../src/terminal/blocks'
import {
  claimSurfacePaste,
  createCtrlVPasteFallback,
  MASSIVE_PASTE_CHARS,
  MASSIVE_PASTE_LINES,
  pasteConfirmationDescription,
  pasteNeedsConfirmation,
} from '../src/terminal/editor'
import { createRendererPolicy, surfaceShown } from '../src/terminal/renderer-policy'

describe('renderer policy', () => {
  test('draws DOM until lazy WebGL loads and falls back to DOM on init failure', () => {
    const policy = createRendererPolicy()
    expect(policy.snapshot().active).toBe('dom')
    expect(policy.webglLoaded().active).toBe('webgl')
    const result = policy.webglInitFailed('no canvas')
    expect(result.active).toBe('dom')
    expect(result.webglDisabled).toBe(true)
    // Once disabled, a late load never claims WebGL again.
    expect(policy.webglLoaded().active).toBe('dom')
  })

  test('context loss recovers within the budget then stays on DOM', () => {
    const policy = createRendererPolicy(2)
    policy.webglLoaded()
    const first = policy.contextLost()
    expect(first.retryWebgl).toBe(true)
    expect(policy.webglRestored().active).toBe('webgl')
    const second = policy.contextLost()
    expect(second.retryWebgl).toBe(true)
    policy.webglRestored()
    const third = policy.contextLost()
    expect(third.retryWebgl).toBe(false)
    expect(third.policy.active).toBe('dom')
    expect(third.policy.webglDisabled).toBe(true)
  })
})

describe('command blocks', () => {
  test('authenticated observations open, complete, and annotate blocks', () => {
    let state = createBlocksState()
    state = applyObservation(state, {
      kind: 'preexec',
      command: 'bun test',
      at: '2026-09-18T00:00:00.000Z',
      sequence: '4',
    })
    expect(state.blocks).toHaveLength(1)
    expect(state.blocks[0]).toMatchObject({
      command: 'bun test',
      state: 'running',
      startSequence: '4',
    })
    state = applyObservation(state, {
      kind: 'precmd',
      exitCode: 0,
      at: '2026-09-18T00:00:02.500Z',
      sequence: '9',
    })
    expect(state.blocks[0]).toMatchObject({ state: 'completed', exitCode: 0, durationMs: 2500 })
    state = applyObservation(state, { kind: 'cwd', cwd: '/repo', at: '2026-09-18T00:00:03.000Z' })
    expect(state.cwd).toBe('/repo')
  })

  test('an unmatched precmd never fabricates a block', () => {
    const state = createBlocksState()
    const next = applyObservation(state, {
      kind: 'precmd',
      exitCode: 0,
      at: '2026-09-18T00:00:00.000Z',
      sequence: '0',
    })
    expect(next.blocks).toHaveLength(0)
    expect(next).toBe(state)
  })

  test('completed blocks can be exported locally; running blocks cannot', () => {
    let state = createBlocksState()
    state = applyObservation(state, {
      kind: 'preexec',
      command: 'ls',
      at: '2026-09-18T00:00:00.000Z',
      sequence: '0',
    })
    expect(state.blocks[0]?.state).toBe('running')
    state = applyObservation(state, {
      kind: 'precmd',
      exitCode: 3,
      at: '2026-09-18T00:00:01.000Z',
      sequence: '2',
    })
    expect(state.blocks[0]).toMatchObject({ state: 'completed', exitCode: 3 })
  })

  test('block history is bounded', () => {
    let state = createBlocksState(3)
    for (let index = 0; index < 6; index += 1) {
      state = applyObservation(state, {
        kind: 'preexec',
        command: `cmd-${index}`,
        at: '2026-09-18T00:00:00.000Z',
        sequence: String(index),
      })
    }
    expect(state.blocks).toHaveLength(3)
    expect(state.blocks.map((block) => JSON.parse(JSON.stringify(block.command)))).toEqual([
      'cmd-3',
      'cmd-4',
      'cmd-5',
    ])
  })
})

const makeSurfacePasteEvent = (text: string) => {
  let prevented = false
  let stopped = false
  return {
    event: {
      clipboardData: { getData: (type: string) => (type === 'text/plain' ? text : '') },
      preventDefault: () => {
        prevented = true
      },
      stopPropagation: () => {
        stopped = true
      },
    },
    prevented: () => prevented,
    stopped: () => stopped,
  }
}

describe('terminal paste', () => {
  test('only massive and control-character pastes require confirmation', () => {
    expect(pasteNeedsConfirmation('plain text')).toBe(false)
    expect(pasteNeedsConfirmation('two\nlines')).toBe(false)
    expect(pasteNeedsConfirmation('line\n'.repeat(50))).toBe(false)
    expect(pasteNeedsConfirmation('x'.repeat(MASSIVE_PASTE_CHARS - 1))).toBe(false)
    expect(pasteNeedsConfirmation('x'.repeat(MASSIVE_PASTE_CHARS))).toBe(true)
    const manyLines = Array.from({ length: MASSIVE_PASTE_LINES }, (_, i) => `line ${i}`).join('\n')
    expect(pasteNeedsConfirmation(manyLines)).toBe(true)
    expect(pasteNeedsConfirmation('bell\x07text')).toBe(true)

    expect(pasteConfirmationDescription(manyLines)).toContain('200 lines')
    expect(pasteConfirmationDescription('bell\x07text')).toBe(
      'Paste contains control characters. Send anyway?'
    )
  })

  test('surface paste stops propagation so xterm never double-pastes', () => {
    const empty = makeSurfacePasteEvent('')
    expect(claimSurfacePaste(empty.event)).toEqual({ action: 'ignore' })
    expect(empty.prevented()).toBe(false)
    expect(empty.stopped()).toBe(false)

    const normal = makeSurfacePasteEvent('two\nlines')
    expect(claimSurfacePaste(normal.event)).toEqual({ action: 'paste', text: 'two\nlines' })
    expect(normal.prevented()).toBe(true)
    expect(normal.stopped()).toBe(true)

    const massiveText = 'x'.repeat(MASSIVE_PASTE_CHARS)
    const massive = makeSurfacePasteEvent(massiveText)
    expect(claimSurfacePaste(massive.event)).toEqual({ action: 'confirm', text: massiveText })
    expect(massive.prevented()).toBe(true)
    expect(massive.stopped()).toBe(true)
  })

  test('a delayed text paste wins once, and an independent paste still works', () => {
    const writes: string[] = []
    const fallback = createCtrlVPasteFallback({ sendRawCtrlV: () => writes.push('\x16') })
    const paste = (text: string) => {
      if (!fallback.onPaste(Boolean(text)) && text) writes.push(text)
    }
    jest.useFakeTimers()
    try {
      fallback.arm()
      jest.advanceTimersByTime(300)
      expect(writes).toEqual([])
      paste('first')
    } finally {
      jest.useRealTimers()
    }
    fallback.finish()
    paste('menu')
    expect(writes).toEqual(['first', 'menu'])
    fallback.arm()
    expect(fallback.onPaste(false)).toBe(true)
    fallback.finish()
    expect(fallback.onPaste(false)).toBe(false)
    expect(writes).toEqual(['first', 'menu', '\x16'])
  })

  test('missing paste resolves before typing or repeat, and blur cancels it', () => {
    const writes: string[] = []
    const fallback = createCtrlVPasteFallback({ sendRawCtrlV: () => writes.push('\x16') })
    fallback.arm()
    fallback.finish()
    writes.push('x')
    fallback.finish()
    expect(writes).toEqual(['\x16', 'x'])
    fallback.arm()
    fallback.arm()
    expect(fallback.onPaste(true)).toBe(false)
    writes.push('second')
    fallback.finish()
    fallback.arm()
    fallback.cancel()
    fallback.finish()
    expect(writes).toEqual(['\x16', 'x', '\x16', 'second'])
  })
})

// Mac check of !885: switching views redrew Claude's output reflowed with a stray rule. The hidden
// view's terminal was fitted while it measured as nothing, which resized the PTY to a sliver.
const box = (width: number, height: number, visible?: boolean) => ({
  isConnected: true,
  clientWidth: width,
  clientHeight: height,
  ...(visible === undefined ? {} : { checkVisibility: () => visible }),
})
describe('a hidden surface is never fitted', () => {
  test('only a laid-out, visible surface is measured', () => {
    expect(surfaceShown(box(800, 400))).toBe(true)
    expect(surfaceShown(box(800, 400, true))).toBe(true)
    // Kept mounted behind another view: visibility or content-visibility hidden.
    expect(surfaceShown(box(800, 400, false))).toBe(false)
    // No box (display: none, a collapsed pane) or gone from the document.
    expect(surfaceShown(box(0, 400))).toBe(false)
    expect(surfaceShown(box(800, 0))).toBe(false)
    expect(surfaceShown({ ...box(800, 400), isConnected: false })).toBe(false)
  })
})
