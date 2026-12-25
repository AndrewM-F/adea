import { createSignal } from 'solid-js'

/** Whether Octy reaches its server, and how old the oldest thing shown without it is. */
type OfflineStatus = Readonly<{ offline: boolean; savedAt?: number }>

/** On a connection that only just works, pages are not read again more often than this. */
const RECONNECT_GAP_MS = 30_000

// Transports report from anywhere, several at once, so the newest value is kept beside the signal.
let current: OfflineStatus = { offline: false }
const [status, setStatus] = createSignal<OfflineStatus>(current)
const [reconnects, setReconnects] = createSignal(0)
let reconnectedAt = Number.NEGATIVE_INFINITY
let reconnecting: ReturnType<typeof setTimeout> | undefined

export const offlineStatus = status
export const isOffline = () => status().offline
/** The same, right now: a signal written a moment ago still reads as it was. */
export const offlineNow = () => current.offline
/** Counts the times the server came back, for what has to be read again then. */
export const reconnectCount = reconnects

const backListeners = new Set<() => void>()
/** Runs `listener` when the server comes back, before any page reads again. */
export function onServerBack(listener: () => void): void {
  backListeners.add(listener)
}

function become(next: OfflineStatus) {
  current = next
  setStatus(() => next)
}

export function reportOffline(savedAt?: number): void {
  const oldest =
    savedAt === undefined ? current.savedAt : Math.min(savedAt, current.savedAt ?? savedAt)
  if (current.offline && current.savedAt === oldest) return
  become({ offline: true, ...(oldest === undefined ? {} : { savedAt: oldest }) })
}

/** A page nobody looks at reads again once it is looked at. */
function whenVisible(work: () => void) {
  if (typeof document === 'undefined' || document.visibilityState !== 'hidden') return work()
  const wait = () => {
    if (document.visibilityState === 'hidden') return
    document.removeEventListener('visibilitychange', wait)
    work()
  }
  document.addEventListener('visibilitychange', wait)
}

/** What is on screen came from what was kept, and the server now has something newer. */
export function readAgain(): void {
  reconnecting ??= setTimeout(
    () =>
      whenVisible(() => {
        reconnecting = undefined
        reconnectedAt = Date.now()
        for (const listener of backListeners) listener()
        setReconnects((count) => count + 1)
      }),
    Math.max(0, reconnectedAt + RECONNECT_GAP_MS - Date.now())
  )
}

export function reportOnline(): void {
  if (!current.offline) return
  become({ offline: false })
  readAgain()
}

/** `9:12 AM` today, `Mon 9:12 AM` this week, else the date. */
export function savedAtLabel(savedAt: number, now: number = Date.now(), locale?: string): string {
  const at = new Date(savedAt)
  const time: Intl.DateTimeFormatOptions = { hour: 'numeric', minute: '2-digit' }
  if (at.toDateString() === new Date(now).toDateString()) return at.toLocaleTimeString(locale, time)
  return now - savedAt < 6 * 24 * 60 * 60_000
    ? at.toLocaleString(locale, { weekday: 'short', ...time })
    : at.toLocaleDateString(locale, { month: 'short', day: 'numeric' })
}
