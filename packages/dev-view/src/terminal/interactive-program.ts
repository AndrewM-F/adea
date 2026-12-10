// Whether the program running in a terminal reads keys itself, from the terminal modes it set.
//
// A name list (agents.ts) only covers the agents ADEA knows. Any TUI, agent or not, tells the
// terminal it wants raw keys the same way: it turns on bracketed paste, mouse or focus reports, or
// application cursor keys, or it takes the alternate screen. A plain command reading a line from
// stdin turns on none of these. The shell's own line editor does turn some on at its prompt, so the
// modes only count while the shell reports a command running.

/** The part of xterm's `modes` this reads. */
export type TerminalInputModes = Readonly<{
  applicationCursorKeysMode: boolean
  bracketedPasteMode: boolean
  mouseTrackingMode: 'none' | 'x10' | 'vt200' | 'drag' | 'any'
  sendFocusMode: boolean
}>

/** True when a running program asked the terminal for the keys the way an interactive TUI does. */
export function programReadsKeys(modes: TerminalInputModes): boolean {
  return (
    modes.bracketedPasteMode ||
    modes.sendFocusMode ||
    modes.applicationCursorKeysMode ||
    modes.mouseTrackingMode !== 'none'
  )
}
