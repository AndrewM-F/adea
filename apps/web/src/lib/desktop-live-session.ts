// The signed-in session as Adea knows it now. The window opens with one credential, and a refresh
// done for another window (a pop-out opening, a reload) retires it at once. So every request reads
// the newest credential here, and one that Adea refuses with a 401 checks the sign-in before
// anything else hears about it: a rotated credential is taken up and the request sent again, a
// sign-in Adea has ended is said once, and one that could not be checked stays signed in.
import type {
  DesktopSession,
  DesktopSessionClearReason,
  DesktopSessionState,
} from '@adea-ai/auth/desktop'

/** After a check that settled nothing, refusals wait this long before the next one. */
const RECHECK_WAIT_MS = 30_000

export type LiveDesktopSessionEvents = Readonly<{
  /** Adea ended this sign-in for good; said once for each sign-in. */
  ended(session: DesktopSession, reason: DesktopSessionClearReason): void
  /** This computer has since signed in again, from another window. */
  replaced(session: DesktopSession): void
}>

export function createLiveDesktopSession(options: {
  recheck(refused: DesktopSession): Promise<DesktopSessionState>
  now?: () => number
}) {
  const now = options.now ?? Date.now
  let newest: DesktopSession | undefined
  let events: LiveDesktopSessionEvents | undefined
  let checking: Promise<DesktopSessionState> | undefined
  let settledNothing:
    | Readonly<{ at: number; sessionId: string; state: DesktopSessionState }>
    | undefined
  const told = new Set<string>()

  /** The newest credential of `session`'s sign-in. */
  const current = (session: DesktopSession): DesktopSession =>
    newest?.sessionId === session.sessionId ? newest : session

  function check(refused: DesktopSession): Promise<DesktopSessionState> {
    if (
      settledNothing?.sessionId === refused.sessionId &&
      now() - settledNothing.at < RECHECK_WAIT_MS
    )
      return Promise.resolve(settledNothing.state)
    checking ??= options
      .recheck(refused)
      .catch((): DesktopSessionState => ({ reason: 'network_unavailable', status: 'offline' }))
      .then((state) => {
        const renewed =
          state.status === 'authenticated' &&
          state.session.sessionId === refused.sessionId &&
          state.session.credential !== refused.credential
        settledNothing = renewed ? undefined : { at: now(), sessionId: refused.sessionId, state }
        if (state.status === 'authenticated') {
          if (state.session.sessionId === refused.sessionId) newest = state.session
          else if (!told.has(state.session.sessionId)) {
            told.add(state.session.sessionId)
            events?.replaced(state.session)
          }
        } else if (state.status === 'unauthenticated' && !told.has(refused.sessionId)) {
          told.add(refused.sessionId)
          events?.ended(refused, state.ended ?? 'refused')
        }
        return state
      })
      .finally(() => {
        checking = undefined
      })
    return checking
  }

  return {
    current,
    /** The window that shows what became of the sign-in; returns how to stop. */
    listen(next: LiveDesktopSessionEvents): () => void {
      events = next
      return () => {
        if (events === next) events = undefined
      }
    },
    /** `fetch` for a client signed in with `session`. */
    fetch(session: () => DesktopSession | undefined, fetchImpl?: typeof fetch): typeof fetch {
      const send = (input: RequestInfo | URL, init?: RequestInit) =>
        (fetchImpl ?? globalThis.fetch)(input, init)
      const live = async (input: RequestInfo | URL, init: RequestInit = {}) => {
        const response = await send(input, init)
        const signedIn = session()
        // Adea says it in JSON; a gateway's own 401 page says nothing about the sign-in.
        if (
          response.status !== 401 ||
          !signedIn ||
          !/json/i.test(response.headers.get('content-type') ?? '')
        )
          return response
        const headers = new Headers(init.headers)
        const refused = current(signedIn)
        const sent = headers.get('authorization')
        if (headers.get('x-adea-desktop-session') !== signedIn.sessionId) return response
        if (sent === `Desktop ${refused.credential}`) {
          const state = await check(refused)
          // Unchecked is not signed out: callers read a 401 as "sign in again".
          if (state.status === 'offline') {
            void response.body?.cancel().catch(() => undefined)
            return Response.json(
              {
                code: 'sign_in_unchecked',
                message: 'ADEA couldn’t check your sign-in. Try again.',
              },
              { status: 503 }
            )
          }
        }
        const next = `Desktop ${current(signedIn).credential}`
        const body = init.body
        if (next === sent || (body !== undefined && body !== null && typeof body !== 'string'))
          return response
        // Refused before it was read, so sending it again repeats nothing.
        void response.body?.cancel().catch(() => undefined)
        headers.set('authorization', next)
        return send(input, { ...init, headers })
      }
      return live as typeof fetch
    },
  }
}
