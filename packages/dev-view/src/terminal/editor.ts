// Terminal paste (issue #396): which pastes need the person's confirmation, and how a paste on the
// surface or a plain Ctrl+V reaches the program exactly once.

/** Pastes at or above this character count require explicit confirmation. */
export const MASSIVE_PASTE_CHARS = 10_000
/** Pastes at or above this line count require explicit confirmation. */
export const MASSIVE_PASTE_LINES = 200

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
