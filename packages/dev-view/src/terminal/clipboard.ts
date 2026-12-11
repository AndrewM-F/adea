// Permissioned clipboard model for the terminal pane (issue #396).
//
// Copy always goes through the host's permissioned clipboard seam (#471
// substrate). Denial is a typed outcome that degrades the affordance in
// place — honest label, a repair hint, selection itself never breaks — and
// is never a thrown error or a silent no-op.
export type ClipboardOutcome = 'granted' | 'denied' | 'unavailable'

export type ClipboardState = Readonly<{
  /** Result of the most recent copy attempt, when one was made. */
  last?: ClipboardOutcome
  attempts: number
}>

export function createClipboardState(): ClipboardState {
  return { attempts: 0 }
}

export function applyCopyOutcome(state: ClipboardState, outcome: ClipboardOutcome): ClipboardState {
  return { last: outcome, attempts: state.attempts + 1 }
}

export type ClipboardPresentation = Readonly<{
  /** Button label reflecting the honest current state. */
  label: string
  /** Repair hint; empty when nothing needs saying. */
  hint: string
  /** Screen-reader announcement after an attempt; undefined when quiet. */
  announcement?: string
  /** Whether the copy affordance is degraded (denied or unavailable). */
  degraded: boolean
}>

export function clipboardPresentation(state: ClipboardState): ClipboardPresentation {
  if (state.last === 'denied') {
    return {
      label: 'Copy blocked',
      hint: 'Clipboard blocked. Use your copy shortcut.',
      announcement: 'Copy blocked: clipboard access was denied',
      degraded: true,
    }
  }
  if (state.last === 'unavailable') {
    return {
      label: 'Copy unavailable',
      hint: 'No clipboard access here.',
      announcement: 'Copy unavailable in this context',
      degraded: true,
    }
  }
  if (state.last === 'granted') {
    return { label: 'Copied', hint: '', degraded: false }
  }
  return { label: 'Copy', hint: '', degraded: false }
}

/**
 * Classifies a failed permissioned copy into the typed outcome. A missing
 * clipboard API and unexpected failures are `unavailable` (nothing promised
 * was refused); an explicit permission refusal is `denied`.
 */
export function classifyClipboardFailure(error?: unknown): ClipboardOutcome {
  if (
    error instanceof DOMException &&
    (error.name === 'NotAllowedError' || error.name === 'SecurityError')
  ) {
    return 'denied'
  }
  return 'unavailable'
}

/** The most an OSC 52 copy may carry: a program cannot fill the clipboard with megabytes. */
export const OSC52_MAX_BYTES = 1024 * 1024

/**
 * The text an OSC 52 clipboard write carries (`Pc ; base64`), or undefined for a read (`?`), an
 * empty or oversized payload, or one that is not base64 UTF-8. The selection names (`c`, `p`,
 * `s`, `0`-`7`) all mean the one clipboard a browser has.
 */
export function osc52ClipboardText(data: string): string | undefined {
  const separator = data.indexOf(';')
  if (separator < 0) return undefined
  const payload = data.slice(separator + 1).replace(/\s/g, '')
  if (payload === '' || payload === '?') return undefined
  if (payload.length > Math.ceil(OSC52_MAX_BYTES / 3) * 4) return undefined
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(payload)) return undefined
  try {
    const binary = atob(payload)
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0))
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return undefined
  }
}
