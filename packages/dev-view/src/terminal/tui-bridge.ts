/*
 * What Chat UI needs from a terminal to drive the agent CLI running in it: type into it, read its
 * screen, and hear when the screen changed. A mounted terminal pane offers this for its terminal
 * (keyed by terminal id) for as long as it is mounted; Chat UI over an agent pane looks up the
 * terminal its session's run lives in. Any CLI works this way, with or without a structured driver
 * (ACP, resume), because it only uses the bytes a person would type and the text a person would see.
 */
import { createRoot } from 'solid-js'

import { createCurrentSignal } from '../current-signal'

/** The terminal's text, one entry per logical line (rows a long line wrapped onto are joined). */
export type TuiScreen = Readonly<{
  lines: readonly string[]
  /** The index in `lines` of the first line on screen; scrollback sits above it. */
  top: number
  /** The program drew on the alternate screen (a full-screen TUI): there is no scrollback. */
  alternate: boolean
}>

export type TuiBridge = Readonly<{
  /** Writes bytes to the program as typed input. False when the terminal refused them. */
  write: (text: string) => boolean
  /** Whether the program asked for bracketed paste (then pasted text arrives as one block). */
  bracketedPaste: () => boolean
  screen: () => TuiScreen
  /** Calls `listener` after each chunk of output is drawn; returns the unsubscribe. */
  onChange: (listener: () => void) => () => void
}>

const registry = createRoot(() => {
  // A pane registers as it sets up, inside its own scope.
  const [bridges, setBridges] = createCurrentSignal<ReadonlyMap<string, TuiBridge>>(new Map(), {
    ownedWrite: true,
  })
  return { bridges, setBridges }
})

/** Offers `bridge` for `terminalId` until the returned function runs (the pane unmounts). */
export function registerTuiBridge(terminalId: string, bridge: TuiBridge): () => void {
  registry.setBridges((current) => new Map(current).set(terminalId, bridge))
  return () =>
    registry.setBridges((current) => {
      if (current.get(terminalId) !== bridge) return current
      const next = new Map(current)
      next.delete(terminalId)
      return next
    })
}

/** The bridge of the mounted pane showing `terminalId`, if one is mounted. Reactive. */
export function tuiBridge(terminalId: string | undefined): TuiBridge | undefined {
  return terminalId ? registry.bridges().get(terminalId) : undefined
}

/** The part of xterm's buffer API the screen read uses. */
export type TuiBufferSource = Readonly<{
  buffer: {
    readonly active: {
      readonly type: 'normal' | 'alternate'
      readonly baseY: number
      readonly length: number
      getLine(
        y: number
      ): { readonly isWrapped: boolean; translateToString(trimRight?: boolean): string } | undefined
    }
  }
}>

/** Reads the active buffer as logical lines, so a reply does not break where the screen wrapped. */
export function readTuiScreen(source: TuiBufferSource): TuiScreen {
  const buffer = source.buffer.active
  const lines: string[] = []
  let top = 0
  for (let y = 0; y < buffer.length; y++) {
    const line = buffer.getLine(y)
    if (!line) continue
    // Untrimmed, so a space at the wrap point survives the join; each line is trimmed once joined.
    const text = line.translateToString(false)
    const joins = line.isWrapped && lines.length > 0
    if (y === buffer.baseY) top = joins ? lines.length - 1 : lines.length
    if (joins) lines[lines.length - 1] += text
    else lines.push(text)
  }
  return {
    lines: lines.map((line) => line.trimEnd()),
    top,
    alternate: buffer.type === 'alternate',
  }
}
