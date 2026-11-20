import { createRoot } from 'solid-js'

import { createCurrentSignal } from './current-signal'

/**
 * How Dev view shows an agent session: the harness CLI in its terminal, or the
 * same session's structured transcript as a chat. Both read one canonical
 * RuntimeSession, so flipping is a presentation choice and never forks the
 * conversation. A device preference: each machine keeps its own.
 */
export type SessionSurface = 'terminal' | 'chat'

export type SessionSurfacePreferencesV1 = Readonly<{
  version: 1
  /** The Settings choice new and unflipped sessions open in. */
  defaultSurface: SessionSurface
  /** Sessions flipped from their pane, keyed by runtime session id. */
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

/** The surface a session opens in: its own flip, else the Settings default. */
export function sessionSurfaceFor(
  preferences: SessionSurfacePreferencesV1,
  runtimeSessionId: string | undefined
): SessionSurface {
  return (
    (runtimeSessionId ? preferences.sessions[runtimeSessionId] : undefined) ??
    preferences.defaultSurface
  )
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

/** Change the Settings default. Sessions flipped to the new default stop being exceptions. */
export function withDefaultSessionSurface(
  preferences: SessionSurfacePreferencesV1,
  surface: SessionSurface
): SessionSurfacePreferencesV1 {
  return {
    version: 1,
    defaultSurface: surface,
    sessions: Object.fromEntries(
      Object.entries(preferences.sessions).filter(([, value]) => value !== surface)
    ),
  }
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
