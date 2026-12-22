/*
 * Agents started in other panes of a session beside the session's own agent: the launch menu's
 * pick for a new pane starts that harness as a run of its own, bound to the new terminal. Each such
 * pane shows Chat UI over its own agent (its own transcript, composer and model pills), as the
 * session's agent pane does, and flips between Chat UI and the agent's TUI on its own.
 */
import { chatUiShowsAgent, type SessionSurface } from '../session-surface'

/** The pane agents Dev view started: each one's terminal, with the session it runs in. */
export type PaneAgents = ReadonlyMap<string, string>

/**
 * The terminal whose agent a pane's chat follows: a terminal pane that is not the session's agent
 * pane (that one shows the session's own chat), whose terminal runs an agent started beside the
 * session's own in this session and has not ended. Otherwise undefined: the pane shows its
 * terminal.
 */
export function paneAgentTerminal(
  input: Readonly<{
    leafId: string
    pane: string
    /** The terminal the pane shows. */
    terminalId: string | undefined
    agentLeafId: string | undefined
    runtimeSessionId: string | undefined
    agents: PaneAgents
    ended: ReadonlySet<string>
  }>
): string | undefined {
  const { terminalId } = input
  if (input.pane !== 'terminal' || input.leafId === input.agentLeafId) return undefined
  if (terminalId === undefined || input.runtimeSessionId === undefined) return undefined
  if (input.agents.get(terminalId) !== input.runtimeSessionId) return undefined
  return input.ended.has(terminalId) ? undefined : terminalId
}

/** A pane agent's surface: the pane's own move (its header's switch, Show Agent TUI), else Agent view. */
export function paneAgentSurface(
  moves: ReadonlyMap<string, SessionSurface>,
  terminalId: string,
  defaultSurface: SessionSurface
): SessionSurface {
  return moves.get(terminalId) ?? defaultSurface
}

/**
 * What a terminal the host started an agent in is noted as. No `harness`: the session's default
 * one, in its first pane. `own`: a named agent in the session's agent pane, which stays that pane.
 * An agent Chat UI cannot show (Antigravity) is never noted for chat, so its pane keeps its TUI.
 */
export function agentTerminalMarks(
  input: Readonly<{ harness: string | undefined; own: boolean }>
): Readonly<{ agentPane: boolean; harnessSession: boolean; paneAgent: boolean }> {
  if (input.harness === undefined)
    return { agentPane: false, harnessSession: true, paneAgent: false }
  const chat = chatUiShowsAgent(input.harness)
  return {
    agentPane: input.own,
    harnessSession: input.own && chat,
    paneAgent: !input.own && chat,
  }
}
