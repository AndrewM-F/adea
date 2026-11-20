// The CLI agent each terminal is running right now, by terminal id, so surfaces outside the pane
// (a tab, a session row) can show the same mark as the terminal's own toolbar.
import { createCurrentSignal } from '../current-signal'

import type { CliAgent } from './agents'

const [agents, setAgents] = createCurrentSignal<ReadonlyMap<string, CliAgent>>(new Map())

/** The agent the terminal's toolbar shows, or undefined while it runs a plain shell. */
export function runningTerminalAgent(terminalId: string | undefined): CliAgent | undefined {
  return terminalId === undefined ? undefined : agents().get(terminalId)
}

/** Called by the terminal pane whenever its toolbar's agent changes, and with undefined on close. */
export function reportTerminalAgent(terminalId: string, agent: CliAgent | undefined): void {
  const current = agents()
  if (current.get(terminalId)?.id === agent?.id) return
  const next = new Map(current)
  if (agent) next.set(terminalId, agent)
  else next.delete(terminalId)
  setAgents(next)
}

const [commands, setCommands] = createCurrentSignal<ReadonlyMap<string, string>>(new Map())

/**
 * What the terminal is running at its prompt right now (the agent's name, else the command line),
 * or undefined while it sits at an idle prompt. Closing its pane ends it, so the close asks first.
 */
export function runningTerminalCommand(terminalId: string | undefined): string | undefined {
  return terminalId === undefined ? undefined : commands().get(terminalId)
}

/** Called by the terminal pane whenever what it runs changes, and with undefined on close. */
export function reportTerminalCommand(terminalId: string, running: string | undefined): void {
  const current = commands()
  if (current.get(terminalId) === running) return
  const next = new Map(current)
  if (running) next.set(terminalId, running)
  else next.delete(terminalId)
  setCommands(next)
}
