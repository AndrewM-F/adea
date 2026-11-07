// This machine's Pi host sessions, read for the sync log's `sessions` namespace through the host's
// own loopback read API (`pi-durable.lead.sessions` and `.session-events`), the same reads Dev uses
// to show a Pi session. The host is asked with a short-lived `execution:read` assertion signed by
// this machine's local key, for the one workspace the synced folder serves.
import {
  createPiHostLeadRead,
  PI_HOST_EVENTS_PAGE_MAX,
  PI_HOST_SESSION_EVENTS_PATH,
  PI_HOST_SESSIONS_PATH,
  piHostSession,
  piHostSessionEventsPage,
  piHostSessionSettled,
  type PiHostLeadRead,
  type PiHostSession,
} from '../../dev-runtime/pi-sessions/resolver'
import type { PiDeviceLocalHost } from '../local-credentials'
import { segmentStamp, type PiSyncSession, type PiSyncSessionSource } from './publish'

/** A Pi host session as the publisher lists it; its key is the host's own session id. */
export function piSyncSession(session: PiHostSession): PiSyncSession {
  const label = session.role === 'lead' ? 'Octy lead' : 'Octy child job'
  return Object.freeze({
    key: session.runtimeSessionId,
    folder: `${label} ${segmentStamp(session.startedAt)} ${session.dispatchId.slice(-6)}`,
    header: Object.freeze({
      runtimeSessionId: session.runtimeSessionId,
      role: session.role,
      dispatchId: session.dispatchId,
      intentId: session.intentId,
      ...(session.delegationId ? { delegationId: session.delegationId } : {}),
      startedAt: session.startedAt,
    }),
    settled: piHostSessionSettled(session.state),
  })
}

/** Sessions asked for per page; the host caps it too. */
const SESSIONS_PAGE = 100
/** Pages of sessions read at most per round: 10,000 sessions. */
const SESSIONS_PAGES_MAX = 100

export function piHostSyncSessions(
  input: Readonly<{
    /** The Control Plane workspace the synced folder serves. */
    controlPlaneWorkspaceId: string
    host: () => PiDeviceLocalHost | undefined
    fetchImpl?: typeof fetch
    read?: PiHostLeadRead
  }>
): PiSyncSessionSource {
  const read =
    input.read ??
    createPiHostLeadRead({
      // The host of a paired workspace serves the Control Plane workspace it was paired to.
      workspaceId: () => input.host()?.workspaceId ?? '',
      host: () => {
        const host = input.host()
        return host?.pairing.controlPlaneWorkspaceId === input.controlPlaneWorkspaceId
          ? host
          : undefined
      },
      ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
    })
  return {
    async sessions() {
      const sessions: PiSyncSession[] = []
      let after: string | undefined
      for (let page = 0; page < SESSIONS_PAGES_MAX; page += 1) {
        const data = await read(PI_HOST_SESSIONS_PATH, 'pi-durable.lead.sessions', {
          ...(after ? { after } : {}),
          limit: SESSIONS_PAGE,
        })
        if (!Array.isArray(data.sessions)) throw new Error('SYNC_SESSIONS_INVALID')
        for (const session of data.sessions) sessions.push(piSyncSession(piHostSession(session)))
        if (typeof data.next !== 'string' || data.next === after) break
        after = data.next
      }
      return sessions
    },
    async events(runtimeSessionId, afterSeq) {
      const data = await read(PI_HOST_SESSION_EVENTS_PATH, 'pi-durable.lead.session-events', {
        runtimeSessionId,
        afterSeq,
        waitMs: 0,
        limit: PI_HOST_EVENTS_PAGE_MAX,
      })
      return piHostSessionEventsPage(data, runtimeSessionId, afterSeq)
    },
  }
}
