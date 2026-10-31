import { relayControlCalls, RelayLeadError, type RelayControlOptions } from './relay-lead.js'

const SESSION_STATES = [
  'active',
  'closed',
  'stale',
  'offline',
  'runtime_missing',
  'capability_changed',
  'removed',
  'revoked',
] as const

/** One agent session that runs on a machine, as that machine reports it. */
export type RelayMachineSession = Readonly<{
  externalSessionId: string
  runtimeConnectionId: string
  state: (typeof SESSION_STATES)[number]
  /** Whether the machine can bring the session back. */
  recoverable: boolean
  /** Found on the machine, or started through Adea. */
  origin: 'native_discovery' | 'created_through_control_plane'
  displayName?: string
  /** When the machine last observed it. */
  observedAt: string
}>

/** One page of a machine's sessions, and where the next page starts. */
export type RelayMachineSessionsPage = Readonly<{
  sessions: readonly RelayMachineSession[]
  nextCursor?: string
}>

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const invalid = (): never => {
  throw new RelayLeadError('RELAY_SESSIONS_RESPONSE_INVALID', 0)
}

function session(value: unknown): RelayMachineSession {
  if (!isRecord(value) || !isRecord(value.display) || !isRecord(value.freshness)) return invalid()
  const { externalSessionId, runtimeConnectionId, state, recoverable } = value
  const { origin, displayName } = value.display
  const { observedAt } = value.freshness
  if (
    typeof externalSessionId !== 'string' ||
    typeof runtimeConnectionId !== 'string' ||
    !SESSION_STATES.includes(state as RelayMachineSession['state']) ||
    typeof recoverable !== 'boolean' ||
    (origin !== 'native_discovery' && origin !== 'created_through_control_plane') ||
    (displayName !== undefined && typeof displayName !== 'string') ||
    typeof observedAt !== 'string' ||
    !Number.isFinite(Date.parse(observedAt))
  )
    return invalid()
  return Object.freeze({
    externalSessionId,
    runtimeConnectionId,
    state: state as RelayMachineSession['state'],
    recoverable,
    origin,
    ...(displayName === undefined ? {} : { displayName }),
    observedAt,
  })
}

/**
 * The agent sessions that run on one of the person's machines, read there over the sealed relay.
 * The machine answers end to end encrypted to this session, so Adea carries the list without
 * reading it. Read only: nothing here starts, resumes or closes a session.
 */
export function createRelayMachineSessions(options: RelayControlOptions) {
  const { read } = relayControlCalls(options)
  return {
    async list(page: Readonly<{ cursor?: string; limit?: number }> = {}) {
      if (
        page.limit !== undefined &&
        (!Number.isSafeInteger(page.limit) || page.limit < 1 || page.limit > 100)
      )
        throw new RelayLeadError('RELAY_SESSIONS_REQUEST_INVALID', 0)
      const { data } = await read('/v1/external-sessions/list', 'external-session.list', {
        limit: page.limit ?? 50,
        ...(page.cursor === undefined ? {} : { cursor: page.cursor }),
      })
      const listed = data.externalSessions
      const next = isRecord(data.page) ? data.page.nextCursor : undefined
      if (!Array.isArray(listed) || listed.length > 100) return invalid()
      if (next !== undefined && typeof next !== 'string') return invalid()
      return Object.freeze({
        sessions: Object.freeze(listed.map(session)),
        ...(next === undefined ? {} : { nextCursor: next }),
      }) as RelayMachineSessionsPage
    },
  }
}
