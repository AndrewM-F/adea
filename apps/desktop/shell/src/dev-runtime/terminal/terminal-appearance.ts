// Whether the app's terminals are dark or light, as the window last reported it
// (`terminal_appearance_set`, commands.ts). New terminals get it as COLORFGBG, the variable Vim, Pi
// and other programs read when they do not ask the terminal itself. Before the first report the
// variable is left out: no hint is better than a wrong one. Running programs hear about a switch
// from the terminal (mode 2031, packages/dev-view/src/terminal/color-scheme.ts).

export type TerminalAppearance = 'dark' | 'light'

let current: TerminalAppearance | undefined

export function setTerminalAppearance(appearance: TerminalAppearance): void {
  current = appearance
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
}
