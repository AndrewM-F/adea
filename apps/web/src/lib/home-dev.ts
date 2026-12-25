/*
 * The shell's sessions and pull requests behind Home, and the sessions waiting on the person behind
 * the top bar's notifications: read every 30 s while either shows, and every 60 s otherwise (only
 * what waits, without the pull requests). A wait that begins or ends in Dev view is read at once, so
 * the notifications follow the sessions' own dots.
 */
import type { HomeDevSnapshot } from '@adea-ai/dev-view/home-sources'
import { visibleInterval } from '@adea-ai/state/visible-interval'
import { createEffect, createMemo, createSignal } from 'solid-js'
import { mergeHomeDev } from './home-data'
import { createHomeRead } from './home-reads'

export function createHomeDev(
  input: Readonly<{
    workspaceId: () => string | undefined
    homeOpen: () => boolean
    notificationsOpen: () => boolean
    /** The sessions Dev view says wait on the person, as one string. */
    waiting: () => string
    /** The Dev runtime's status: a read before it is ready finds nothing. */
    runtimeStatus: () => string
    read: (
      options: Readonly<{
        attentionOnly: boolean
        cancelled: () => boolean
        onSessions: (snapshot: HomeDevSnapshot) => void
      }>
    ) => Promise<HomeDevSnapshot | undefined>
  }>
) {
  const [found, setSnapshot] = createSignal<HomeDevSnapshot>()
  const waiting = createMemo(() => new Set(input.waiting().split(',')))
  // The sessions Dev view said waited while `found`'s waits were read. One it no longer names has
  // ended: it leaves at once, not when the next read lands, or a wait the person had already seen
  // would show as new in between.
  const [waited, setWaited] = createSignal<ReadonlySet<string>>(new Set())
  const snapshot = createMemo(() => {
    const read = found()
    const waits = waiting()
    const ended = new Set([...waited()].filter((id) => !waits.has(id)))
    return read?.attention?.some((item) => ended.has(item.runtimeSessionId))
      ? { ...read, attention: read.attention.filter((item) => !ended.has(item.runtimeSessionId)) }
      : read
  })
  const show = (
    read: HomeDevSnapshot,
    attentionOnly: boolean,
    waitedMeanwhile: ReadonlySet<string>
  ) => {
    if (read.attention) setWaited(waitedMeanwhile)
    setSnapshot((previous) => mergeHomeDev(previous, read, attentionOnly))
  }
  // Home's sessions (running, recent) have been read with Home open, and separately its pull
  // requests: each widget draws its rows as its own source lands, not when the slowest does.
  const [sessionsRead, setSessionsRead] = createSignal(false)
  const [pullsRead, setPullsRead] = createSignal(false)
  let readNow: (() => Promise<void>) | undefined
  createEffect(
    // The workspace, whether Home or the notifications show, the runtime becoming ready and what
    // waits restart the read. With Home open the last and the notifications do not: its read asks
    // every forge.
    () =>
      input.workspaceId()
        ? [
            input.workspaceId(),
            input.homeOpen(),
            input.homeOpen() ? undefined : input.notificationsOpen(),
            input.runtimeStatus(),
            input.homeOpen() ? undefined : input.waiting(),
          ]
        : undefined,
    (watched) => {
      if (!watched) return
      const full = input.homeOpen()
      let cancelled = false
      // The newest read whose sessions, and whose pull requests, are shown.
      let sessionsShown = 0
      let pullsShown = 0
      const read = createHomeRead(async (turn) => {
        // The forges answer seconds after the waits were read, and one may have ended by then.
        let named = waiting()
        const waitedMeanwhile = () => (named = new Set([...named, ...waiting()]))
        try {
          const next = await input.read({
            attentionOnly: !full,
            cancelled: () => cancelled,
            // Sessions land before the forges answer; the pull requests shown last stay meanwhile.
            onSessions: (sessions) => {
              if (cancelled || turn < sessionsShown) return
              sessionsShown = turn
              setSessionsRead(true)
              show(sessions, false, waitedMeanwhile())
            },
          })
          if (cancelled || !next) return
          if (full) {
            setSessionsRead(true)
            setPullsRead(true)
          }
          const pulls = turn < pullsShown ? undefined : next.pullRequests
          if (pulls && pulls.state !== 'unread') pullsShown = turn
          if (turn < sessionsShown) {
            // Its sessions are older than those shown; its pull requests may still be the newest.
            if (pulls)
              setSnapshot((shown) =>
                shown
                  ? mergeHomeDev(
                      shown,
                      { ...shown, pullRequests: pulls, targets: next.targets },
                      false
                    )
                  : next
              )
            return
          }
          sessionsShown = turn
          // Closed, only Needs you is refreshed; what Home showed last stays until it opens.
          show(next, !full, waitedMeanwhile())
        } catch {
          if (cancelled) return
          if (full) {
            setSessionsRead(true)
            setPullsRead(true)
          }
          setSnapshot(
            (previous) =>
              previous ?? {
                sessionsFailed: true,
                pullRequests: { state: 'unread' },
                targets: new Map(),
              }
          )
        }
      })
      void read()
      readNow = read
      const stop = visibleInterval(read, full || input.notificationsOpen() ? 30_000 : 60_000)
      return () => {
        cancelled = true
        readNow = undefined
        stop()
      }
    }
  )
  // Opened over Home, the notifications are brought up to date once; closing them reads nothing.
  createEffect(
    createMemo(() => input.homeOpen() && input.notificationsOpen()),
    (opened) => {
      if (opened) void readNow?.()
    }
  )
  return { snapshot, sessionsRead, pullsRead }
}
