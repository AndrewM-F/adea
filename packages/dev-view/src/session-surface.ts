import { createRoot } from 'solid-js'

import { createCurrentSignal } from './current-signal'

/**
 * How Dev view shows an agent session: the harness's own TUI in its terminal, or the
 * same session's structured transcript as a chat. Both read one canonical
 * RuntimeSession, so the choice is presentation and never forks the conversation.
 * A device preference: each machine keeps its own.
 *
 * Appearance › Global "Agent view" (Agent TUI | Chat UI) sets `defaultSurface` for every
 * session; the panes carry no switch of their own (Andrew, Dec 4). A session leaves it only
 * through an explicit move inside chat (Show terminal, Continue in CLI) or as a shell-first
 * session (⌘T); changing Agent view brings every session back to it.
 */
export type SessionSurface = 'terminal' | 'chat'

/**
 * The agents whose own session Chat UI follows (their session log, or the local server their TUI is
 * a client of), so chat draws every message, tool call and reply the TUI shows. Any other agent
 * keeps its session in a form ADEA does not read, so its sessions open in its TUI even when Agent
 * view says Chat UI.
 */
export const CHAT_UI_AGENTS: Readonly<Record<string, string>> = {
  'claude-code': 'Claude Code',
  codex: 'Codex',
  pi: 'Pi',
  opencode: 'OpenCode',
  gemini: 'Gemini CLI',
}

/** Whether Chat UI can show this agent's session (an agent id as `CliAgent` names it). */
export function chatUiShowsAgent(agentId: string): boolean {
  return Object.hasOwn(CHAT_UI_AGENTS, agentId)
}

export type SessionSurfacePreferencesV1 = Readonly<{
  version: 1
  /** Appearance › Agent view: what every session shows unless it was moved. */
  defaultSurface: SessionSurface
  /** Sessions moved off Agent view (Show terminal, Continue in CLI), keyed by runtime session id. */
  sessions: Readonly<Record<string, SessionSurface>>
}>

export const SESSION_SURFACE_STORAGE_KEY = 'adea:dev-session-surface:v1'
/** Flipped sessions kept; the oldest flips drop first. */
const MAX_REMEMBERED_SESSIONS = 200

export const defaultSessionSurfacePreferences: SessionSurfacePreferencesV1 = Object.freeze({
  version: 1,
  defaultSurface: 'terminal',
  sessions: Object.freeze({}),
})

const isSurface = (value: unknown): value is SessionSurface =>
  value === 'terminal' || value === 'chat'

/** A stored record, or the defaults when it is absent, malformed or from another version. */
export function parseSessionSurfacePreferences(raw: string | null): SessionSurfacePreferencesV1 {
  if (!raw) return defaultSessionSurfacePreferences
  try {
    const record = JSON.parse(raw) as Record<string, unknown>
    if (record.version !== 1 || !isSurface(record.defaultSurface))
      return defaultSessionSurfacePreferences
    const sessions =
      typeof record.sessions === 'object' && record.sessions !== null
        ? Object.fromEntries(
            Object.entries(record.sessions as Record<string, unknown>).filter(
              (entry): entry is [string, SessionSurface] => isSurface(entry[1])
            )
          )
        : {}
    return { version: 1, defaultSurface: record.defaultSurface, sessions }
  } catch {
    return defaultSessionSurfacePreferences
  }
}

/** The surface a session shows: its own move, else Agent view. */
export function sessionSurfaceFor(
  preferences: SessionSurfacePreferencesV1,
  runtimeSessionId: string | undefined
): SessionSurface {
  return (
    (runtimeSessionId ? preferences.sessions[runtimeSessionId] : undefined) ??
    preferences.defaultSurface
  )
}

/**
 * What a session shows under Agent view, given what is known about the agent in it. Chat UI is
 * for agent sessions only (Andrew, Dec 13): a session known to run no agent stays a terminal
 * wherever it runs (this computer, a worktree, a sandbox). A session moved to chat by hand shows
 * chat; an agent Chat UI cannot follow opens in its TUI.
 */
export function agentSessionSurface(
  input: Readonly<{
    /** Agent view, or the session's own move. */
    surface: SessionSurface
    /** The person moved this session to chat themselves. */
    movedToChat: boolean
    /** The agent running in the session now, when one is known. */
    agentId: string | undefined
    /** This app started the session's harness (its agent pane). */
    harnessStarted: boolean
    /** The session's first terminal opened as a shell (⌘T, no harness, or it could not start). */
    shellOnly: boolean
    /**
     * A Sandbox session: an agent only ever runs there once its sandbox is made and its harness
     * started, so until one is known it is a terminal (chat never shows over the sandbox's wait).
     */
    sandbox: boolean
  }>
): SessionSurface {
  if (input.surface !== 'chat' || input.movedToChat) return input.surface
  if (input.agentId !== undefined) return chatUiShowsAgent(input.agentId) ? 'chat' : 'terminal'
  if (input.harnessStarted) return 'chat'
  if (input.shellOnly || input.sandbox) return 'terminal'
  return 'chat'
}

/** Flip one session. Choosing the default forgets the session's own choice. */
export function withSessionSurface(
  preferences: SessionSurfacePreferencesV1,
  runtimeSessionId: string,
  surface: SessionSurface
): SessionSurfacePreferencesV1 {
  const { [runtimeSessionId]: _previous, ...rest } = preferences.sessions
  const kept = Object.entries(rest).slice(-(MAX_REMEMBERED_SESSIONS - 1))
  return {
    ...preferences,
    sessions: Object.fromEntries(
      surface === preferences.defaultSurface ? kept : [...kept, [runtimeSessionId, surface]]
    ),
  }
}

/** Set Agent view. Every session follows it from then on: the moved ones come back too. */
export function withDefaultSessionSurface(
  _preferences: SessionSurfacePreferencesV1,
  surface: SessionSurface
): SessionSurfacePreferencesV1 {
  return { version: 1, defaultSurface: surface, sessions: {} }
}

function readStorage(): Storage | undefined {
  try {
    return typeof window === 'undefined' ? undefined : window.localStorage
  } catch {
    return undefined
  }
}

// One device-wide record shared by Settings and every mounted Dev view; other
// windows follow through the storage event.
const store = createRoot(() => {
  const [preferences, setPreferences] = createCurrentSignal(
    parseSessionSurfacePreferences(readStorage()?.getItem(SESSION_SURFACE_STORAGE_KEY) ?? null)
  )
  if (typeof window !== 'undefined')
    window.addEventListener('storage', (event) => {
      if (event.key === SESSION_SURFACE_STORAGE_KEY)
        setPreferences(parseSessionSurfacePreferences(event.newValue))
    })
  const write = (next: SessionSurfacePreferencesV1) => {
    setPreferences(next)
    try {
      readStorage()?.setItem(SESSION_SURFACE_STORAGE_KEY, JSON.stringify(next))
    } catch {
      // Storage refused (private window, quota): the choice lasts for this session only.
    }
  }
  return { preferences, write }
})

export const sessionSurfacePreferences = store.preferences

export function setDefaultSessionSurface(surface: SessionSurface): void {
  store.write(withDefaultSessionSurface(store.preferences(), surface))
}

export function setSessionSurface(runtimeSessionId: string, surface: SessionSurface): void {
  store.write(withSessionSurface(store.preferences(), runtimeSessionId, surface))
}
