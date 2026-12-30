import { createFileRoute } from '@tanstack/solid-router'
import { Effect } from 'effect'
import {
  classifyWorkspaceEventsForUser,
  findWorkspaceMembershipAndEvents,
  listWorkspaceEventsAfter,
  type WorkspaceEventView,
  markEventDispatchesNotified,
  prepareWorkspaceEventsAfter,
  resolveDesktopSessionWithMembershipAndEvents,
  resolveDesktopSessionWithMembershipAndScope,
  workspaceEventWindow,
  WORKSPACE_EVENT_PAGE_LIMIT,
} from '@adea-ai/db'

import { keepAliveUntil } from '../../../../../../server/background-task'
import { provideRequestDatabase } from '../../../../../../server/database'
import { requestDatabaseClient } from '../../../../../../server/effect/database'
import { runtimeEnvironment } from '../../../../../../server/effect/runtime-config'
import {
  guardDesktopWorkspaceRequest,
  handleDesktopWorkspacePreflight,
  withDesktopWorkspaceCors,
} from '../../../../../../server/desktop-workspace'
import { desktopSessionCompanion } from '../../../../../../server/desktop-session-companion'
import {
  decodeWorkspaceEventCursor,
  encodeWorkspaceEventCursor,
  encodeWorkspaceEventCursorPage,
} from '../../../../../../server/event-cursor'
import {
  openRequestScope,
  RequestAnsweredError,
  type RequestScope,
} from '../../../../../../server/request-scope'
import { authorizeWorkspace } from '../../../../../../server/workspace-authorization'
import { resolveWorkspacePrincipalAtEdge } from '../../../../../../server/workspace-principal-edge'
import {
  workspaceInvalidRequestResponse,
  workspaceUnavailableResponse,
} from '../../../../../../server/workspace-response'
import {
  decideReplay,
  deliveryFrame,
  drainingFrame,
  heartbeatFrame,
  idlePollDelay,
  positionFrame,
  resyncFrame,
  revalidationOutcome,
  StreamConnections,
  WorkspaceEventFrameTooLargeError,
  type ResyncReason,
  STREAM_BUFFER_BYTES,
  STREAM_HEARTBEAT_MS,
  STREAM_IDLE_POLL_MAX_MS,
  STREAM_IDLE_POLLS_PER_STEP,
  STREAM_POLL_MS,
  STREAM_REAUTHORIZE_MS,
  STREAM_RETRY_MS,
  STREAM_STALL_MS,
} from '../../../../../../server/workspace-event-stream'

/**
 * Authenticated durable workspace event stream.
 *
 * The stream is a delivery channel, not a store: every frame it emits is an
 * already-committed WorkspaceEvent read from the log in `workspace_sequence`
 * order, and a client that misses frames recovers by reconnecting with its
 * cursor. Authorization happens before the first byte, and the subscriber is
 * re-resolved and re-authorized while the stream is open, so a revoked session
 * or a removed membership stops delivery promptly.
 */

/** Longest a single stream stays open before the client is asked to reconnect. */
const STREAM_LIFETIME_MS = 30 * 60 * 1_000

// Instance-local: see StreamConnections. Bounds one client's reconnects, not a
// global quota, because a Worker isolate cannot see another isolate's streams.
const connections = new StreamConnections()

function streamUnavailableResponse(
  request: Request,
  status: number,
  code: string,
  message: string
) {
  return withDesktopWorkspaceCors(Response.json({ code, message }, { status }), request)
}

async function get(
  request: Request,
  { params }: { params: { workspaceId: string } },
  requestScope: RequestScope
) {
  const rejected = guardDesktopWorkspaceRequest(request)
  if (rejected) return rejected

  const { workspaceId } = await params
  // The stream's client comes from the request database service (adea#286). The stream itself
  // is not an Effect program: it keeps its ReadableStream lifetime, so the client is read here once.
  const database = await Effect.runPromise(provideRequestDatabase(requestDatabaseClient))
  const opening = desktopSessionCompanion((db, lookup) =>
    resolveDesktopSessionWithMembershipAndScope(db, lookup, workspaceId)
  )
  const resolution = await resolveWorkspacePrincipalAtEdge(request, {
    database,
    desktopSessionRead: opening.desktopSessionRead,
    environment: runtimeEnvironment(),
  })
  if (!resolution) return workspaceUnavailableResponse(request, 401)

  // The stream is its own surface: it authorizes with the catalog's
  // `workspace.events.read`, which every role that can read the workspace holds.
  const authorization = await authorizeWorkspace(
    resolution.principal,
    'workspace.events.read',
    workspaceId,
    { database, membership: opening.for(resolution.principal)?.membership }
  )
  // Unauthorized and unknown workspaces answer identically, so a subscriber
  // cannot probe for another workspace's existence.
  if (!authorization.allowed) return workspaceUnavailableResponse(request)

  if (!connections.acquire(workspaceId)) {
    return streamUnavailableResponse(
      request,
      429,
      'connection_limit',
      'Too many concurrent streams for this workspace'
    )
  }

  const url = new URL(request.url)
  const presentedCursor = url.searchParams.get('cursor') ?? request.headers.get('last-event-id')

  let requestedSequence: number | null = null
  let cursorRejection: ResyncReason | null = null
  if (presentedCursor) {
    const decoded = await decodeWorkspaceEventCursor(presentedCursor, workspaceId)
    if (decoded.ok) requestedSequence = decoded.cursor.sequence
    else cursorRejection = `cursor-${decoded.reason}` as ResyncReason
  }

  const encoder = new TextEncoder()
  // Two different things end at two different moments. DELIVERY ends when the
  // client goes away or cancels: the connection slot frees at once and the
  // producer is told to stop. The producer's RESOURCES (the request's database
  // client) end only when the producer has actually unwound, because a read or
  // reauthorization may still be in flight on that client. The request scope
  // would close the client as soon as this handler returns the Response, so a
  // hold keeps it open until the producer's `finally`.
  let cancelled = false
  const stopped = () => cancelled || request.signal.aborted
  let slotReleased = false
  const releaseSlot = () => {
    if (slotReleased) return
    slotReleased = true
    connections.release(workspaceId)
  }
  let wake: (() => void) | undefined
  // Resolves a producer waiting for the client to read what is already queued.
  let capacity: (() => void) | undefined
  const cancelDelivery = () => {
    cancelled = true
    releaseSlot()
    wake?.()
    capacity?.()
  }
  // The poll interval ends early on cancellation instead of holding the
  // producer (and its database client) open for up to a second.
  const pause = (ms: number) =>
    new Promise<void>((resolve) => {
      if (stopped()) return resolve()
      const done = () => {
        clearTimeout(timer)
        wake = undefined
        resolve()
      }
      const timer = setTimeout(done, ms)
      wake = done
    })
  const releaseProducer = requestScope.retain()

  // The producer runs beside the stream rather than inside `start`: `pull`, which says the
  // client has read enough to make room, is only called once `start` has returned.
  const produce = async (controller: ReadableStreamDefaultController<Uint8Array>) => {
    const send = (frame: string) => {
      if (!stopped()) controller.enqueue(encoder.encode(frame))
    }

    request.signal.addEventListener('abort', () => {
      cancelDelivery()
      try {
        controller.close()
      } catch {
        // Already closed by the client.
      }
    })

    // Every page — replay and live — is classified against the subscriber's
    // current project access before it is framed, so a members-only project
    // never reaches someone who cannot see it, and a resumed cursor is
    // filtered exactly like live delivery. `false` means the subscriber is no
    // longer a member: the stream ends as a revoked membership. `stopped`
    // means the subscriber went away mid-page: nothing more is read or sent.
    const sendPage = async (
      page: readonly WorkspaceEventView[]
    ): Promise<'sent' | 'revoked' | 'stopped'> => {
      const deliveries = await classifyWorkspaceEventsForUser(
        database,
        workspaceId,
        resolution.principal.userId,
        page
      )
      if (stopped()) return 'stopped'
      if (!deliveries) return 'revoked'
      const cursors = await encodeWorkspaceEventCursorPage(
        workspaceId,
        deliveries.map((_, index) => page[index]!.workspaceSequence)
      )
      // Frames stay individually budgeted, but a page is encoded and enqueued as
      // one transport chunk: 200 events cost one TextEncoder pass and one stream
      // enqueue instead of 200 tiny chunks. A fatal oversize still writes the
      // frames that preceded it, exactly as per-frame sending did.
      let pageText = ''
      for (const [index, delivery] of deliveries.entries()) {
        const event = page[index]!
        if (stopped()) return 'stopped'
        try {
          pageText += deliveryFrame(delivery, cursors[index] ?? '')
        } catch (error) {
          if (pageText) send(pageText)
          if (error instanceof WorkspaceEventFrameTooLargeError)
            console.error('[workspace-events] oversized event frame', {
              workspaceId,
              workspaceSequence: event.workspaceSequence,
            })
          throw error
        }
      }
      if (pageText) {
        if (stopped()) return 'stopped'
        send(pageText)
      }
      return 'sent'
    }

    // Backpressure. A client that stops reading (a stalled tab, a slow link) must not make the
    // stream read and buffer the log without bound, so no further page is read while the
    // queue is over its bound. A client that stays stalled is told to reconnect: it resumes
    // from the last cursor it received, so nothing is lost, and the stream's database client
    // and connection slot are freed instead of held behind an unread queue.
    const backlogged = () => (controller.desiredSize ?? 1) <= 0
    const roomForPage = async (): Promise<boolean> => {
      const deadline = Date.now() + STREAM_STALL_MS
      while (backlogged() && !stopped()) {
        const remaining = deadline - Date.now()
        if (remaining <= 0) return false
        await new Promise<void>((resolve) => {
          const done = () => {
            clearTimeout(timer)
            capacity = undefined
            resolve()
          }
          const timer = setTimeout(done, remaining)
          capacity = done
        })
      }
      return true
    }

    try {
      send(`retry: ${STREAM_RETRY_MS}\n\n`)

      const window = await workspaceEventWindow(database, workspaceId)
      if (stopped()) return
      const decision = cursorRejection
        ? ({ mode: 'resync', reason: cursorRejection } as const)
        : decideReplay(requestedSequence, window)

      let lastSequence: number
      if (decision.mode === 'resync') {
        // Tell the client where to resume from, then continue live: replaying
        // an unprovable range would hand it a silent gap.
        const cursor = await encodeWorkspaceEventCursor({ sequence: window.latest, workspaceId })
        if (stopped()) return
        send(resyncFrame(decision.reason, cursor ?? ''))
        lastSequence = window.latest
      } else {
        lastSequence = decision.from
        if (decision.mode === 'live-from-head') {
          const cursor = await encodeWorkspaceEventCursor({ sequence: lastSequence, workspaceId })
          if (stopped()) return
          if (cursor) send(positionFrame(lastSequence, cursor))
        }
        let page = await listWorkspaceEventsAfter(
          database,
          workspaceId,
          lastSequence,
          WORKSPACE_EVENT_PAGE_LIMIT
        )
        while (page.length > 0) {
          if (stopped()) return
          const sent = await sendPage(page)
          if (sent === 'stopped') return
          if (sent === 'revoked') {
            send(drainingFrame('membership-revoked'))
            return
          }
          lastSequence = page.at(-1)!.workspaceSequence
          await markEventDispatchesNotified(database, workspaceId, lastSequence)
          if (stopped()) return
          if (page.length < WORKSPACE_EVENT_PAGE_LIMIT) break
          if (!(await roomForPage())) {
            send(drainingFrame())
            return
          }
          if (stopped()) return
          page = await listWorkspaceEventsAfter(
            database,
            workspaceId,
            lastSequence,
            WORKSPACE_EVENT_PAGE_LIMIT
          )
        }
      }

      // The poll below repeats the same read for the life of the stream, so its
      // query is built once here and only the cursor changes. An idle stream backs
      // off (see idlePollDelay); the wait never runs past the next heartbeat,
      // reauthorization or lifetime deadline, so those keep their exact cadence.
      const pollEventsAfter = prepareWorkspaceEventsAfter(
        database,
        workspaceId,
        WORKSPACE_EVENT_PAGE_LIMIT
      )
      const startedAt = Date.now()
      let lastHeartbeat = Date.now()
      let lastReauthorize = Date.now()
      let emptyPolls = 0
      const pollDelay = () =>
        idlePollDelay(
          emptyPolls,
          STREAM_POLL_MS,
          STREAM_IDLE_POLL_MAX_MS,
          STREAM_IDLE_POLLS_PER_STEP
        )
      let nextPollAt = Date.now() + pollDelay()

      while (!stopped()) {
        const wakeAt = Math.min(
          nextPollAt,
          lastHeartbeat + STREAM_HEARTBEAT_MS,
          lastReauthorize + STREAM_REAUTHORIZE_MS,
          startedAt + STREAM_LIFETIME_MS
        )
        await pause(Math.max(0, wakeAt - Date.now()))
        if (stopped()) break

        // A revoked session or membership must stop delivery promptly, not at
        // the next reconnect. The subscriber is re-resolved and re-authorized
        // while the stream is open, so a deleted credential counts too. It runs
        // before the poll, so when both are due a revocation wins: nothing
        // appended after it is delivered.
        if (Date.now() - lastReauthorize >= STREAM_REAUTHORIZE_MS) {
          lastReauthorize = Date.now()
          // A quiet stream is most of an open window's database use, so this one read also looks for
          // news: a desktop session with its membership, or a cookie principal's membership and
          // events together, in one statement.
          const companion = desktopSessionCompanion((db, lookup) =>
            resolveDesktopSessionWithMembershipAndEvents(db, lookup, workspaceId, lastSequence)
          )
          const current = await resolveWorkspacePrincipalAtEdge(request, {
            database,
            desktopSessionRead: companion.desktopSessionRead,
            environment: runtimeEnvironment(),
            workspaceEventsAfter: lastSequence,
          })
          // A subscriber that left while the principal resolved gets no
          // further database work on its behalf.
          if (stopped()) break
          const read =
            current &&
            (companion.for(current.principal) ??
              current.workspaceAccess ??
              (await findWorkspaceMembershipAndEvents(
                database,
                workspaceId,
                current.principal,
                lastSequence
              )))
          if (stopped()) break
          const recheck =
            current && read
              ? await authorizeWorkspace(current.principal, 'workspace.events.read', workspaceId, {
                  database,
                  membership: read.membership,
                })
              : { allowed: false }
          if (stopped()) break
          const outcome = revalidationOutcome(
            current ? { principalId: current.principal.userId } : null,
            resolution.principal.userId,
            recheck
          )
          if (outcome.state === 'terminate') {
            send(drainingFrame(outcome.reason))
            break
          }
          // News is read at once below; no news is the empty poll that would have come next.
          if (read?.eventsWaiting) nextPollAt = Date.now()
          else {
            emptyPolls += 1
            nextPollAt = Date.now() + pollDelay()
          }
        }

        if (Date.now() >= nextPollAt && backlogged()) {
          // The client has not read the last pages yet: wait for it (or end a stalled
          // stream) before reading more, rather than queueing the log in memory.
          if (!(await roomForPage())) {
            send(drainingFrame())
            break
          }
          if (stopped()) break
        }

        if (Date.now() >= nextPollAt) {
          // Bounded catch-up reads are what keep delivery correct when a wake-up
          // is lost or delayed; the log is the source of truth.
          const events = await pollEventsAfter(lastSequence)
          if (stopped()) break
          if (events.length > 0) {
            emptyPolls = 0
            const sent = await sendPage(events)
            if (sent === 'stopped') break
            if (sent === 'revoked') {
              send(drainingFrame('membership-revoked'))
              break
            }
            lastSequence = events.at(-1)!.workspaceSequence
            await markEventDispatchesNotified(database, workspaceId, lastSequence)
            if (stopped()) break
          } else {
            emptyPolls += 1
          }
          // A full page means more is probably queued: read again at once so a
          // backlog drains as fast as it is classified, not 200 events per interval.
          nextPollAt =
            events.length >= WORKSPACE_EVENT_PAGE_LIMIT ? Date.now() : Date.now() + pollDelay()
        }

        const now = Date.now()
        if (now - lastHeartbeat >= STREAM_HEARTBEAT_MS) {
          lastHeartbeat = now
          send(heartbeatFrame())
        }

        if (now - startedAt >= STREAM_LIFETIME_MS) {
          // Long-lived streams end deliberately so the client reconnects with
          // a fresh cursor instead of holding a stale authorization forever.
          send(drainingFrame())
          break
        }
      }
    } catch {
      // The client went away or the database read failed: end the stream and
      // let the client reconnect with its cursor.
    } finally {
      releaseSlot()
      try {
        controller.close()
      } catch {
        // Already closed.
      }
      // Last: the producer has unwound, so nothing is still using the
      // request's database client and the scope may close it.
      releaseProducer()
    }
  }

  const body = new ReadableStream<Uint8Array>(
    {
      start(controller) {
        void produce(controller)
      },
      pull() {
        capacity?.()
      },
      cancel() {
        cancelDelivery()
      },
    },
    new ByteLengthQueuingStrategy({ highWaterMark: STREAM_BUFFER_BYTES })
  )

  return withDesktopWorkspaceCors(
    new Response(body, {
      headers: {
        'cache-control': 'no-store, no-transform',
        'content-type': 'text/event-stream; charset=utf-8',
        'x-accel-buffering': 'no',
      },
    }),
    request
  )
}

export const Route = createFileRoute('/api/v1/workspaces/$workspaceId/events')({
  server: {
    handlers: {
      GET: ({ request, params }) => {
        if (!params?.workspaceId) return workspaceInvalidRequestResponse(request)
        const workspaceId = params.workspaceId
        const requestScope = openRequestScope()
        return requestScope
          .run(() => get(request, { params: { workspaceId } }, requestScope))
          .catch((error: unknown) => {
            // A principal lookup whose session store is down answers 503 by itself.
            if (error instanceof RequestAnsweredError) return error.response
            throw error
          })
          .finally(async () => {
            await requestScope.end()
            // A stream's client closes after the handler returned; the runtime
            // keeps the isolate alive for that teardown.
            keepAliveUntil(requestScope.completion)
          })
      },
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
