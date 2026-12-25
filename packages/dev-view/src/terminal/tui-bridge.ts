/*
 * What Chat UI needs from a terminal to drive the agent CLI running in it: type into it, read its
 * screen, and hear when the screen changed. A mounted terminal pane offers this for its terminal
 * (keyed by terminal id) for as long as it is mounted; Chat UI over an agent pane looks up the
 * terminal its session's run lives in. Any CLI works this way, with or without a structured driver
 * (ACP, resume), because it only uses the bytes a person would type and the text a person would see.
 */
import { createRoot } from 'solid-js'

import { createCurrentSignal } from '../current-signal'
import type { TuiScreen } from './tui-screen'

export type TuiBridge = Readonly<{
  /** Writes bytes to the program as typed input. False when the terminal refused them. */
  write: (text: string) => boolean
  /** Whether the program asked for bracketed paste (then pasted text arrives as one block). */
  bracketedPaste: () => boolean
  screen: () => TuiScreen
  /**
   * Whether a program runs in the terminal's shell, by the shell's verified reports: false while
   * the shell starts or waits at its prompt. Undefined when no shell reports here.
   */
  programRunning?: () => boolean | undefined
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
