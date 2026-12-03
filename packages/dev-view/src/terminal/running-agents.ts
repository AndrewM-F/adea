// The CLI agent each terminal is running right now, by terminal id, so surfaces outside the pane
// (a session tab, a session row) can show the same mark as the terminal's own toolbar.
import { createCurrentSignal } from '../current-signal'

import type { CliAgent } from './agents'

type RunningAgent = Readonly<{ agent: CliAgent; runtimeSessionId?: string }>

const [agents, setAgents] = createCurrentSignal<ReadonlyMap<string, RunningAgent>>(new Map())

/** The agent the terminal's toolbar shows, or undefined while it runs a plain shell. */
export function runningTerminalAgent(terminalId: string | undefined): CliAgent | undefined {
  return terminalId === undefined ? undefined : agents().get(terminalId)?.agent
}

/**
 * The agent running in any terminal of these sessions (a session tab's), the first one found.
 * A terminal's last report stands while its pane is off screen (another session is shown), since
 * the terminal and its agent keep running there.
 */
export function runningSessionAgent(runtimeSessionIds: readonly string[]): CliAgent | undefined {
  if (runtimeSessionIds.length === 0) return undefined
  for (const entry of agents().values())
    if (entry.runtimeSessionId !== undefined && runtimeSessionIds.includes(entry.runtimeSessionId))
      return entry.agent
  return undefined
}

/**
 * Called by the terminal pane whenever its toolbar's agent changes, and with undefined once the
 * agent quits or the terminal ends.
 */
export function reportTerminalAgent(
  terminalId: string,
  agent: CliAgent | undefined,
  runtimeSessionId?: string
): void {
  const current = agents()
  const known = current.get(terminalId)
  if (known?.agent.id === agent?.id && known?.runtimeSessionId === runtimeSessionId) return
  if (!known && !agent) return
  const next = new Map(current)
  if (agent)
    next.set(terminalId, { agent, ...(runtimeSessionId !== undefined ? { runtimeSessionId } : {}) })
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
