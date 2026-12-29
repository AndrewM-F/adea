// Bottom input editor state for the terminal (issue #396): multiline
// drafting, per-worktree history navigation, paste confirmation for
// massive/control text, and the raw direct-keyboard escape hatch that
// lets full-screen TUIs receive every key. Pure reducer; the Solid
// component owns focus and IME composition.
export type EditorMode = 'compose' | 'raw'

export type EditorState = Readonly<{
  mode: EditorMode
  draft: string
  /** History newest-first; navigation moves the cursor without mutating it. */
  history: readonly string[]
  historyIndex: number | null
  draftBeforeHistory: string | null
  /** Massive or control-character pastes require explicit confirmation. */
  pendingPaste?: string
  sendLabel: string
}>

const MAX_HISTORY = 500
const MAX_DRAFT = 64 * 1024
/** Pastes at or above this character count require explicit confirmation. */
export const MASSIVE_PASTE_CHARS = 10_000
/** Pastes at or above this line count require explicit confirmation. */
export const MASSIVE_PASTE_LINES = 200

export function createEditorState(history: readonly string[] = []): EditorState {
  return {
    mode: 'compose',
    draft: '',
    history: history.slice(0, MAX_HISTORY),
    historyIndex: null,
    draftBeforeHistory: null,
    sendLabel: 'Send to active terminal',
  }
}

/** Control characters (excluding tab/newline) that make a paste suspicious. */
function hasControlCharacters(text: string): boolean {
  // oxlint-disable-next-line no-control-regex
  // eslint-disable-next-line no-control-regex
  return /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text)
}

export function countPasteLines(text: string): number {
  if (text.length === 0) return 0
  let lines = 1
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    if (code === 10) {
      lines += 1
    } else if (code === 13) {
      lines += 1
      if (text.charCodeAt(index + 1) === 10) index += 1
    }
  }
  return lines
}

export function isMassivePaste(text: string): boolean {
  return text.length >= MASSIVE_PASTE_CHARS || countPasteLines(text) >= MASSIVE_PASTE_LINES
}

/** Massive pastes or control-character text need explicit user confirmation. */
export function pasteNeedsConfirmation(text: string): boolean {
  return isMassivePaste(text) || hasControlCharacters(text)
}

export function pasteConfirmationDescription(text: string): string {
  if (isMassivePaste(text)) {
    const lines = countPasteLines(text)
    return `Paste is large (${lines.toLocaleString()} lines, ${text.length.toLocaleString()} characters). Send anyway?`
  }
  return 'Paste contains control characters. Send anyway?'
}

export type SurfacePasteEvent = {
  clipboardData?: { getData(type: string): string } | null
  preventDefault(): void
  stopPropagation(): void
}

/**
 * Claims a terminal-surface paste event so xterm's own textarea/element paste
 * listeners never fire a second paste.
 */
export function claimSurfacePaste(
  event: SurfacePasteEvent
): { action: 'ignore' } | { action: 'confirm' | 'paste'; text: string } {
  const text = event.clipboardData?.getData('text/plain') ?? ''
  if (text === '') return { action: 'ignore' }
  // Stop propagation as well as preventDefault: xterm's textarea/element paste
  // listeners ignore defaultPrevented and would otherwise paste a second time.
  event.preventDefault()
  event.stopPropagation()
  return { action: pasteNeedsConfirmation(text) ? 'confirm' : 'paste', text }
}

/**
 * Native paste is the default action of keydown. A slow clipboard owner can outlast
 * any timer. Resolve a missing event at the next input boundary, before that input
 * reaches xterm. Never discard a later paste on the assumption that it was late.
 */
export function createCtrlVPasteFallback(options: { sendRawCtrlV: () => void }) {
  let pending = false

  function finish(): void {
    if (!pending) return
    pending = false
    options.sendRawCtrlV()
  }

  return {
    arm(): void {
      finish()
      pending = true
    },
    onPaste(hasText: boolean): boolean {
      if (!pending) return false
      pending = false
      if (!hasText) options.sendRawCtrlV()
      return !hasText
    },
    finish,
    cancel(): void {
      pending = false
    },
  }
}

export function editorChangeDraft(state: EditorState, draft: string): EditorState {
  return { ...state, draft: draft.slice(0, MAX_DRAFT) }
}

export function editorStagePaste(state: EditorState, pasted: string): EditorState {
  if (!pasteNeedsConfirmation(pasted)) {
    return editorChangeDraft(state, state.draft + pasted)
  }
  return { ...state, pendingPaste: pasted.slice(0, MAX_DRAFT) }
}

export function editorConfirmPaste(state: EditorState): EditorState {
  if (state.pendingPaste === undefined) return state
  const next = editorChangeDraft(state, state.draft + state.pendingPaste)
  return { ...next, pendingPaste: undefined }
}

export function editorRejectPaste(state: EditorState): EditorState {
  return { ...state, pendingPaste: undefined }
}

/** Up/Down through history; a fresh navigation stashes the in-progress draft. */
export function editorHistoryStep(state: EditorState, direction: 'up' | 'down'): EditorState {
  if (state.history.length === 0) return state
  if (direction === 'up') {
    if (state.historyIndex === null) {
      return {
        ...state,
        historyIndex: 0,
        draftBeforeHistory: state.draft,
        draft: state.history[0]!,
      }
    }
    const next = Math.min(state.historyIndex + 1, state.history.length - 1)
    if (next === state.historyIndex) return state
    return { ...state, historyIndex: next, draft: state.history[next]! }
  }
  if (state.historyIndex === null) return state
  if (state.historyIndex === 0) {
    return {
      ...state,
      historyIndex: null,
      draft: state.draftBeforeHistory ?? '',
      draftBeforeHistory: null,
    }
  }
  const next = state.historyIndex - 1
  return { ...state, historyIndex: next, draft: state.history[next]! }
}

/** Send commits the draft to history (newest first, deduplicated, bounded). */
export function editorSend(state: EditorState): { state: EditorState; payload: string } | null {
  const payload = state.draft
  if (payload.length === 0) return null
  const history = [payload, ...state.history.filter((entry) => entry !== payload)].slice(
    0,
    MAX_HISTORY
  )
  return {
    state: {
      ...state,
      draft: '',
      history,
      historyIndex: null,
      draftBeforeHistory: null,
      pendingPaste: undefined,
    },
    payload,
  }
}

export function editorToggleMode(state: EditorState): EditorState {
  return {
    ...state,
    mode: state.mode === 'compose' ? 'raw' : 'compose',
    // A staged paste belongs to the compose session that requested it.
    pendingPaste: undefined,
  }
}
