// The CLI agent each terminal is running right now, by terminal id, so surfaces outside the pane
// (a session tab, a session row) can show the same mark as the terminal's own toolbar.
import { createCurrentSignal } from '../current-signal'

import { commandProgramName, commandWords, type CliAgent } from './agents'
import { terminalProgram } from './programs'
import { windowTitleDetail, withoutTitleSpinner } from './window-title'

type RunningAgent = Readonly<{ agent: CliAgent; runtimeSessionId?: string }>

const [agents, setAgents] = createCurrentSignal<ReadonlyMap<string, RunningAgent>>(new Map())

/** The agent the terminal's toolbar shows, or undefined while it runs a plain shell. */
export function runningTerminalAgent(terminalId: string | undefined): CliAgent | undefined {
  if (terminalId === undefined) return undefined
  return agents().get(terminalId)?.agent ?? rememberedEntry(terminalId)?.agent
}

/**
 * The agent running in any terminal of these sessions (a session tab's), the first one found.
 * A terminal's last report stands while its pane is off screen (another session is shown), since
 * the terminal and its agent keep running there. Falls back to remembered agents across app
 * restarts so background tabs show the right agent icon before their pane attaches.
 */
export function runningSessionAgent(runtimeSessionIds: readonly string[]): CliAgent | undefined {
  if (runtimeSessionIds.length === 0) return undefined
  const live = agents()
  for (const entry of live.values())
    if (entry.runtimeSessionId !== undefined && runtimeSessionIds.includes(entry.runtimeSessionId))
      return entry.agent
  for (const [terminalId, agent, runtimeSessionId] of readRemembered()) {
    if (
      !live.has(terminalId) &&
      runtimeSessionId !== undefined &&
      runtimeSessionIds.includes(runtimeSessionId)
    )
      return agent
  }
  return undefined
}

/** Something a session runs: the terminal it is in, when it is in one. */
export type RunningInSession = Readonly<{
  runtimeSessionId: string
  terminalId?: string
  /** The agent's name, else the command line. */
  running: string
  agent?: CliAgent
}>

/**
 * What ends if this session is closed: the agent or command in each of its panes' terminals, and
 * an agent the host runs beside them (a structured lane's terminal is a plain shell). A session
 * not shown since the app started has reported no panes, so the agent its tab is marked with
 * stands for it.
 */
export function runningInSession(
  runtimeSessionId: string,
  terminalIds: readonly string[]
): readonly RunningInSession[] {
  const found = terminalIds.flatMap((terminalId): RunningInSession[] => {
    const agent = runningTerminalAgent(terminalId)
    const running = agent?.name ?? runningTerminalCommand(terminalId)
    return running ? [{ runtimeSessionId, terminalId, running, ...(agent ? { agent } : {}) }] : []
  })
  if (found.some((entry) => entry.agent)) return found
  const agent =
    sessionHarnessAgent(runtimeSessionId) ??
    (terminalIds.length === 0 ? runningSessionAgent([runtimeSessionId]) : undefined)
  return agent ? [{ runtimeSessionId, running: agent.name, agent }, ...found] : found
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
  rememberAgent(terminalId, agent, runtimeSessionId)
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
// kept (terminal ids, agent names, and optional runtimeSessionId) for panes, tabs, and the sidebar.

const REMEMBERED_AGENTS_KEY = 'adea.dev.terminal-agents.v1'
/** The most terminals remembered; the oldest go first. */
export const REMEMBERED_AGENTS_MAX = 64

type AgentStore = Pick<Storage, 'getItem' | 'setItem'>
type RememberedEntry = readonly [string, CliAgent] | readonly [string, CliAgent, string]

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

function readRemembered(): RememberedEntry[] {
  try {
    const raw = store()?.getItem(REMEMBERED_AGENTS_KEY)
    const parsed: unknown = raw ? JSON.parse(raw) : []
    if (!Array.isArray(parsed)) return []
    const entries: RememberedEntry[] = []
    for (const entry of parsed) {
      if (!Array.isArray(entry) || typeof entry[0] !== 'string' || !isAgent(entry[1])) continue
      if (typeof entry[2] === 'string' && entry[2].length > 0)
        entries.push([entry[0], entry[1], entry[2]])
      else entries.push([entry[0], entry[1]])
    }
    return entries
  } catch {
    return []
  }
}

function rememberedEntry(terminalId: string): RunningAgent | undefined {
  const found = readRemembered().find(([id]) => id === terminalId)
  if (!found) return undefined
  return found[2] !== undefined
    ? { agent: found[1], runtimeSessionId: found[2] }
    : { agent: found[1] }
}

function rememberAgent(
  terminalId: string,
  agent: CliAgent | undefined,
  runtimeSessionId?: string
): void {
  const target = store()
  if (!target) return
  const entries = readRemembered()
  const index = entries.findIndex(([id]) => id === terminalId)
  const existing = index >= 0 ? entries[index] : undefined
  const known = existing?.[1]
  const knownSession = existing?.[2]
  if (
    known?.id === agent?.id &&
    known?.name === agent?.name &&
    (agent === undefined || knownSession === runtimeSessionId)
  )
    return
  if (index >= 0) entries.splice(index, 1)
  if (agent) {
    entries.push(
      runtimeSessionId !== undefined
        ? [terminalId, { id: agent.id, name: agent.name }, runtimeSessionId]
        : [terminalId, { id: agent.id, name: agent.name }]
    )
  }
  try {
    target.setItem(REMEMBERED_AGENTS_KEY, JSON.stringify(entries.slice(-REMEMBERED_AGENTS_MAX)))
  } catch {
    // A full or refused store only costs the name after a relaunch.
  }
}

/** The agent this terminal last ran, as its last pane reported it (this run, or before). */
export function rememberedTerminalAgent(terminalId: string): CliAgent | undefined {
  return agents().get(terminalId)?.agent ?? rememberedEntry(terminalId)?.agent
}

// `ownedWrite`, here and on the two below: a terminal pane clears its own entry while it is being
// removed. Refusing that write threw out of the sign-out that removed it.
const [commands, setCommands] = createCurrentSignal<ReadonlyMap<string, string>>(new Map(), {
  ownedWrite: true,
})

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

const [foregrounds, setForegrounds] = createCurrentSignal<ReadonlyMap<string, string>>(new Map(), {
  ownedWrite: true,
})

/**
 * The name of the process in the terminal's foreground as the host last reported it (from Herdr
 * Core), or undefined while its shell is in front.
 */
export function runningTerminalForeground(terminalId: string | undefined): string | undefined {
  return terminalId === undefined ? undefined : foregrounds().get(terminalId)
}

/** Called by the terminal pane whenever the host reports a new foreground process (or none). */
export function reportTerminalForeground(terminalId: string, name: string | undefined): void {
  const current = foregrounds()
  if (current.get(terminalId) === name) return
  const next = new Map(current)
  if (name) next.set(terminalId, name)
  else next.delete(terminalId)
  setForegrounds(next)
}

/**
 * The app the terminal runs now (its agent, else the TUI or CLI its command line or foreground
 * process names), for tiles and titles; undefined at an idle prompt or for an app ADEA does not know.
 */
export function runningTerminalProgram(terminalId: string | undefined): CliAgent | undefined {
  const agent = runningTerminalAgent(terminalId)
  if (agent) return agent
  const command = runningTerminalCommand(terminalId)
  const foreground = runningTerminalForeground(terminalId)
  if (!command && !foreground) return undefined
  return terminalProgram({ command, foreground })
}

const [titles, setTitles] = createCurrentSignal<ReadonlyMap<string, string>>(new Map(), {
  ownedWrite: true,
})

/**
 * Called by the terminal pane with the window title its program set (OSC 0 or 2), and with
 * undefined when a command starts or ends (a title belongs to the program that set it) or on close.
 */
export function reportTerminalTitle(terminalId: string, reported: string | undefined): void {
  const current = titles()
  // An agent at work turns a spinner in its title many times a second. Labels leave the spinner
  // out, and each write redraws the rows of every session.
  const title = reported && withoutTitleSpinner(reported)
  if (current.get(terminalId) === title) return
  if (!title && !current.has(terminalId)) return
  const next = new Map(current)
  if (title) next.set(terminalId, title)
  else next.delete(terminalId)
  setTitles(next)
}

/**
 * What the app the terminal runs shows now, from its window title, beside its name: the file
 * open in Neovim, the folder in Yazi, an agent's task. Undefined at an idle prompt, for a title
 * that only repeats the app's name, or a shell's default title.
 */
export function runningTerminalDetail(terminalId: string | undefined): string | undefined {
  if (terminalId === undefined) return undefined
  const title = titles().get(terminalId)
  if (!title) return undefined
  const command = runningTerminalCommand(terminalId)
  const program = runningTerminalProgram(terminalId)
  if (!command && !program) return undefined
  return windowTitleDetail(title, [
    program?.name,
    program?.id,
    runningTerminalForeground(terminalId),
    command ? commandProgramName(command) : undefined,
    command ? commandWords(command)[0]?.split('/').pop() : undefined,
  ])
}

const [sessionHarnesses, setSessionHarnesses] = createCurrentSignal<ReadonlyMap<string, CliAgent>>(
  new Map()
)

/**
 * The harness a session was launched as, while its run is live: Claude Code on its stream-json
 * lane, OpenCode over ACP, or a harness started in one of its terminals. A pane and a tab are
 * named for it whatever their terminal's foreground says: a structured session's terminal runs
 * a plain shell, and its pane and tab read "Terminal" (omarchy device re-run, Dec 18).
 */
export function sessionHarnessAgent(runtimeSessionId: string | undefined): CliAgent | undefined {
  return runtimeSessionId === undefined ? undefined : sessionHarnesses().get(runtimeSessionId)
}

/** Called with every session's live harness each time the host's runs are read. */
export function reportSessionHarnesses(next: ReadonlyMap<string, CliAgent>): void {
  const current = sessionHarnesses()
  if (
    current.size === next.size &&
    [...next].every(([id, agent]) => current.get(id)?.id === agent.id)
  )
    return
  setSessionHarnesses(next)
}
