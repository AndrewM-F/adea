// The account's Dev sessions kept fresh while a page shows them, and the alerts for the ones that
// start waiting on the person (adea#407). A page in use reads every 20 seconds; a hidden one reads
// only while alerts are on, once a minute, and a locked phone reads nothing.
import { createEffect, createSignal, onSettled, untrack } from 'solid-js'

import { createAsyncResource, type AsyncResource } from '@adea-ai/state/async-resource'
import { visibleInterval } from '@adea-ai/state/visible-interval'
import { refreshGap } from './data-use'
import { onReconnect } from './offline/refetch'
import { loadRemoteDev } from './remote-dev'
import { remoteDevAlerts, type RemoteDevTarget } from './remote-dev-link'

export const REMOTE_DEV_REFRESH_MS = 20_000
const ALERT_REFRESH_MS = 60_000
/** This browser's choice to be alerted; the browser's own permission is asked for separately. */
const ALERTS_KEY = 'adea.remote.dev.alerts'

export type RemoteDevRead = Awaited<ReturnType<typeof loadRemoteDev>>

/** The last read, so coming back to a page shows it at once while a new one runs. */
let last: RemoteDevRead | undefined

/** `pollWhileVisible`, and once more when the server is back after a lost connection. */
export function refreshWhileVisible(refetch: () => void, busy: () => boolean, everyMs: number) {
  onReconnect(refetch)
  pollWhileVisible(refetch, busy, everyMs)
}

/**
 * Reads `refetch` on a timer while the page is visible and in use (`visibleInterval`), and once when
 * it comes back. Lists wait longer where the person asked Octy to use less data.
 */
export function pollWhileVisible(refetch: () => void, busy: () => boolean, everyMs: number) {
  const read = () => {
    if (!busy()) refetch()
  }
  onSettled(() => visibleInterval(read, refreshGap(everyMs)))
}

export function useRemoteDev(): { dev: AsyncResource<RemoteDevRead>; refetch: () => void } {
  const [dev, { refetch }] = createAsyncResource(
    async () => (last = await loadRemoteDev()),
    last ? { initialValue: last } : undefined
  )
  refreshWhileVisible(refetch, () => dev.loading, REMOTE_DEV_REFRESH_MS)
  return { dev, refetch }
}

const alertsSupported = () => typeof window !== 'undefined' && 'Notification' in window

function alertsWanted(): boolean {
  try {
    return (
      alertsSupported() &&
      Notification.permission === 'granted' &&
      window.localStorage.getItem(ALERTS_KEY) === 'on'
    )
  } catch {
    return false
  }
}

/** Alerts for sessions that start waiting while the page is hidden, from its own reads. */
export function useRemoteDevAlerts(
  dev: AsyncResource<RemoteDevRead>,
  refetch: () => void,
  open: (target: RemoteDevTarget) => void
) {
  const [on, setOn] = createSignal(alertsWanted())
  let seen: ReadonlySet<string> | undefined
  let alertTimer: ReturnType<typeof setInterval> | undefined
  const syncAlertTimer = (enabled: boolean = untrack(on)) => {
    const hidden = document.visibilityState !== 'visible'
    const wanted = hidden && enabled
    if (wanted && alertTimer === undefined) {
      alertTimer = setInterval(() => {
        if (document.visibilityState !== 'visible' && !dev.loading) refetch()
      }, ALERT_REFRESH_MS)
    } else if (!wanted && alertTimer !== undefined) {
      clearInterval(alertTimer)
      alertTimer = undefined
    }
  }
  createEffect(on, syncAlertTimer)
  const onVisibility = () => syncAlertTimer()
  onSettled(() => {
    onVisibility()
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      document.removeEventListener('visibilitychange', onVisibility)
      if (alertTimer !== undefined) clearInterval(alertTimer)
      alertTimer = undefined
    }
  })
  createEffect(
    () => dev.latest,
    (read) => {
      if (!read) return
      const next = remoteDevAlerts(
        seen,
        read.workspaces.flatMap((workspace) =>
          workspace.machines.flatMap((machine) =>
            machine.sessions.map((session) => ({
              workspaceId: workspace.workspaceId,
              machineId: machine.machineId,
              machineName: machine.name,
              sessionId: session.id,
              title: session.title,
              ...(session.need ? { need: session.need } : {}),
            }))
          )
        )
      )
      seen = next.seen
      if (!on() || document.visibilityState === 'visible') return
      for (const alert of next.alerts) {
        try {
          const shown = new Notification(alert.title, { body: alert.body, tag: alert.tag })
          shown.addEventListener(
            'click',
            () => {
              window.focus()
              open(alert.target)
              shown.close()
            },
            { once: true }
          )
        } catch {
          // A browser that offers notifications only from a service worker shows none here.
        }
      }
    }
  )
  const toggle = async () => {
    if (on()) {
      window.localStorage.removeItem(ALERTS_KEY)
      setOn(false)
      return
    }
    const permission =
      Notification.permission === 'granted' ? 'granted' : await Notification.requestPermission()
    if (permission !== 'granted') return
    window.localStorage.setItem(ALERTS_KEY, 'on')
    setOn(true)
  }
  return { supported: alertsSupported(), on, toggle }
}
