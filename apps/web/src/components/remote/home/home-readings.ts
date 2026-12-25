import { createEffect, createMemo, createSignal, onSettled } from 'solid-js'

import {
  createAsyncResource,
  type AsyncResource,
  type AsyncResourceActions,
} from '@adea-ai/state/async-resource'
import { refreshGap } from '../../../lib/data-use'
import { offlineStatus } from '../../../lib/offline/status'
import { onNoticeArrived } from '../../../lib/push/arrived'
import { loadRemoteApprovals } from '../../../lib/remote-approvals'
import { loadRemoteAgents } from '../../../lib/remote-chat'
import { loadRemoteBriefing, loadRemoteUsage } from '../../../lib/remote-home'
import { loadRemoteMachines, RemoteSignedOutError } from '../../../lib/remote-machines'
import { useRemoteTasks } from '../../../lib/remote-tasks'
import { useRemoteShell } from '../shell/remote-shell-context'

/** How often an open, visible Home reads its lists again. */
const REFRESH_MS = 2 * 60_000
/** A reading older than this is marked as old. */
const STALE_MS = 5 * 60_000

/** One read as a widget draws it: the value read last, when that was, and how it stands now. */
export type Reading<T> = Readonly<{
  value: () => T | undefined
  /** `stale`: the value is an earlier one, since the latest read failed or was too long ago. */
  state: () => 'loading' | 'failed' | 'ready' | 'stale'
  busy: () => boolean
  readAt: () => number | undefined
  error: () => unknown
  refresh: () => void
}>

type Source<T> = Pick<AsyncResource<T>, 'latest' | 'loading' | 'error'>

function createReading<T>(resource: Source<T>, refresh: () => void, now: () => number): Reading<T> {
  const [readAt, setReadAt] = createSignal<number>()
  createEffect(
    () => resource.latest !== undefined && !resource.loading && !resource.error,
    (settled) => {
      // Without the server, the answer is one kept from before.
      if (settled) setReadAt(offlineStatus().savedAt ?? Date.now())
    }
  )
  return {
    value: () => resource.latest,
    state: () => {
      if (resource.latest === undefined) return resource.error ? 'failed' : 'loading'
      const at = readAt()
      return resource.error || (at !== undefined && now() - at > STALE_MS) ? 'stale' : 'ready'
    },
    busy: () => resource.loading,
    readAt,
    error: () => resource.error,
    refresh,
  }
}

const read = <T>(
  [resource, actions]: [AsyncResource<T>, AsyncResourceActions],
  now: () => number
): Reading<T> => createReading(resource, actions.refetch, now)

/**
 * Everything Home shows. Each list is its own read, so one that is slow or fails leaves the others
 * in place. They are read again while the page is on screen and when the person comes back to it.
 */
export function createHomeReadings() {
  const [now, setNow] = createSignal(Date.now())
  const { conversations, refetchConversations } = useRemoteShell()
  // The Tasks page's own list, so Home never counts a task another way.
  const tasks = useRemoteTasks()
  const readings = {
    tasks: createReading(
      {
        get latest() {
          return tasks.state().data
        },
        get loading() {
          return tasks.state().loading
        },
        get error() {
          return tasks.state().error
        },
      },
      () => void tasks.refresh(),
      now
    ),
    agents: read(createAsyncResource(loadRemoteAgents), now),
    approvals: read(createAsyncResource(loadRemoteApprovals), now),
    machines: read(createAsyncResource(loadRemoteMachines), now),
    briefing: read(createAsyncResource(loadRemoteBriefing), now),
    usage: read(createAsyncResource(loadRemoteUsage), now),
    recent: createReading(conversations, refetchConversations, now),
  }
  const all: readonly Reading<unknown>[] = Object.values(readings)
  const refresh = () => {
    setNow(Date.now())
    for (const reading of all) if (!reading.busy()) reading.refresh()
  }
  onNoticeArrived(refresh)
  const busy = createMemo(() => all.some((reading) => reading.busy()))
  /** A list has not come in yet. */
  const waiting = createMemo(() => all.some((entry) => entry.state() === 'loading'))
  /** The oldest reading on the page: nothing shown is older than this. None until all came in. */
  const readAt = createMemo(() => {
    if (waiting()) return undefined
    const times = all.flatMap((reading) => reading.readAt() ?? [])
    return times.length ? Math.min(...times) : undefined
  })
  const stale = createMemo(() =>
    all.some((reading) => reading.state() === 'stale' || reading.state() === 'failed')
  )
  const signedOut = createMemo(() =>
    all.some((reading) => reading.error() instanceof RemoteSignedOutError)
  )

  onSettled(() => {
    let last = Date.now()
    const again = () => {
      last = Date.now()
      refresh()
    }
    const clock = setInterval(() => {
      if (document.visibilityState !== 'visible') return
      setNow(Date.now())
      if (Date.now() - last >= refreshGap(REFRESH_MS)) again()
    }, 15_000)
    const events = new AbortController()
    const returned = () => {
      if (document.visibilityState === 'visible' && Date.now() - last >= 30_000) again()
    }
    document.addEventListener('visibilitychange', returned, { signal: events.signal })
    window.addEventListener('online', again, { signal: events.signal })
    return () => {
      clearInterval(clock)
      events.abort()
    }
  })

  return { ...readings, now, refresh, busy, waiting, readAt, stale, signedOut }
}

export type HomeReadings = ReturnType<typeof createHomeReadings>
