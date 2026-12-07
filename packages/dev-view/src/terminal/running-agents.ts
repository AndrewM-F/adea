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
  rememberAgent(terminalId, agent)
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

// ── Remembered across a pane's remount and the app's relaunch ───────────────
//
// A pane that attaches again gets the screen repainted, not the shell's reports, so it cannot
// tell an agent is running until the shell reports again. The agent each terminal last ran is
// kept (terminal ids and agent names only) for the pane to start from.

const REMEMBERED_AGENTS_KEY = 'adea.dev.terminal-agents.v1'
/** The most terminals remembered; the oldest go first. */
export const REMEMBERED_AGENTS_MAX = 64

type AgentStore = Pick<Storage, 'getItem' | 'setItem'>

let rememberedStore: AgentStore | undefined | null = null
const store = (): AgentStore | undefined => {
  if (rememberedStore !== null) return rememberedStore
  try {
    rememberedStore = typeof localStorage === 'undefined' ? undefined : localStorage
  } catch {
    rememberedStore = undefined
  }
  return rememberedStore
}

/** For tests: the store remembered agents are kept in (undefined: none). */
export function setRememberedAgentStore(next: AgentStore | undefined): void {
  rememberedStore = next
}

const isAgent = (value: unknown): value is CliAgent =>
  typeof value === 'object' &&
  value !== null &&
  typeof (value as CliAgent).id === 'string' &&
  typeof (value as CliAgent).name === 'string'

function readRemembered(): [string, CliAgent][] {
  try {
    const raw = store()?.getItem(REMEMBERED_AGENTS_KEY)
    const parsed: unknown = raw ? JSON.parse(raw) : []
    if (!Array.isArray(parsed)) return []
    return parsed.filter(
      (entry): entry is [string, CliAgent] =>
        Array.isArray(entry) && typeof entry[0] === 'string' && isAgent(entry[1])
    )
  } catch {
    return []
  }
}

function rememberAgent(terminalId: string, agent: CliAgent | undefined): void {
  const target = store()
  if (!target) return
  const entries = readRemembered()
  const index = entries.findIndex(([id]) => id === terminalId)
  const known = index >= 0 ? entries[index]![1] : undefined
  if (known?.id === agent?.id && known?.name === agent?.name) return
  if (index >= 0) entries.splice(index, 1)
  if (agent) entries.push([terminalId, { id: agent.id, name: agent.name }])
  try {
    target.setItem(REMEMBERED_AGENTS_KEY, JSON.stringify(entries.slice(-REMEMBERED_AGENTS_MAX)))
  } catch {
    // A full or refused store only costs the name after a relaunch.
  }
}

/** The agent this terminal last ran, as its last pane reported it (this run, or before). */
export function rememberedTerminalAgent(terminalId: string): CliAgent | undefined {
  return agents().get(terminalId)?.agent ?? readRemembered().find(([id]) => id === terminalId)?.[1]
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
