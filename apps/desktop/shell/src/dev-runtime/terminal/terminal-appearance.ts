// Whether the app's terminals are dark or light, as the window last reported it
// (`terminal_appearance_set`, commands.ts). New terminals get it as COLORFGBG, the variable Vim, Pi
// and other programs read when they do not ask the terminal itself. Before the first report the
// variable is left out: no hint is better than a wrong one. Running programs hear about a switch
// from the terminal (mode 2031, packages/dev-view/src/terminal/color-scheme.ts).
//
// The window also reports the terminals' colours. Herdr Core answers a program's colour questions
// (OSC 10/11, CSI ? 996 n) itself, so every viewer gets them (core-terminals.ts).
import type { CoreDisplay } from '../../herdr-core'

export type TerminalAppearance = 'dark' | 'light'

let current: TerminalAppearance | undefined
let display: CoreDisplay | undefined
const displayObservers = new Set<(display: CoreDisplay) => void>()

const HEX_COLOR = /^#[\da-f]{6}$/i

/** The reported colours as Core takes them; a part that is not `#rrggbb` is left out. */
function displayFrom(colors: unknown): CoreDisplay | undefined {
  if (typeof colors !== 'object' || colors === null) return undefined
  const { background, foreground, cursor } = colors as Record<string, unknown>
  const hex = (value: unknown) => typeof value === 'string' && HEX_COLOR.test(value)
  if (!hex(background)) return undefined
  return {
    bg: background as string,
    ...(hex(foreground) ? { fg: foreground as string } : {}),
    ...(hex(cursor) ? { cursor: cursor as string } : {}),
  }
}

export function setTerminalAppearance(appearance: TerminalAppearance, colors?: unknown): void {
  current = appearance
  const next = displayFrom(colors)
  if (!next) return
  display = next
  for (const observer of displayObservers) observer(next)
}

/** The colours the window last reported, for a viewer that attaches now. */
export function terminalDisplay(): CoreDisplay | undefined {
  return display
}

/** Hears each later report, for the viewers already attached. */
export function onTerminalDisplay(observer: (display: CoreDisplay) => void): () => void {
  displayObservers.add(observer)
  return () => void displayObservers.delete(observer)
}

export function isTerminalAppearance(value: unknown): value is TerminalAppearance {
  return value === 'dark' || value === 'light'
}

/** The environment a new terminal adds for the current appearance: COLORFGBG, or nothing. */
export function terminalAppearanceEnv(): Record<string, string> {
  if (!current) return {}
  return { COLORFGBG: current === 'dark' ? '15;0' : '0;15' }
}

/** For tests: forget the reported appearance. */
export function resetTerminalAppearance(): void {
  current = undefined
  display = undefined
}
