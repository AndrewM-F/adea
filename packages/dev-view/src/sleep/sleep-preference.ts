// Device-local idle sleep preference (adea#394): how long a hidden session's finished agent waits
// before it is put to sleep. Off by default; the person opts in from Settings. The host still
// decides each sleep, so this is a presentation default and never authority.

/** The choices Settings offers, in minutes; 0 is off. */
export const SESSION_SLEEP_CHOICES = [0, 15, 30, 60, 240] as const
export type SessionSleepMinutes = (typeof SESSION_SLEEP_CHOICES)[number]

/** The timeout the ticket suggests first, offered as the recommended choice. */
export const SESSION_SLEEP_SUGGESTED: SessionSleepMinutes = 30

const STORAGE_KEY = 'adea.dev.sessionSleep.v1'
const listeners = new Set<() => void>()

function storage(): Storage | undefined {
  try {
    return globalThis.localStorage ?? undefined
  } catch {
    return undefined
  }
}

function isChoice(value: number): value is SessionSleepMinutes {
  return (SESSION_SLEEP_CHOICES as readonly number[]).includes(value)
}

/** The saved idle timeout in minutes, or 0 when sleep is off (or nothing was saved). */
export function sessionSleepMinutes(): SessionSleepMinutes {
  const raw = storage()?.getItem(STORAGE_KEY)
  const value = raw === null || raw === undefined ? Number.NaN : Number(raw)
  return Number.isInteger(value) && isChoice(value) ? value : 0
}

export function setSessionSleepMinutes(minutes: SessionSleepMinutes): void {
  try {
    storage()?.setItem(STORAGE_KEY, String(minutes))
  } catch {
    // A full or blocked storage keeps the previous choice.
  }
  for (const listener of listeners) listener()
}

/** Calls `listener` when the choice changes in this window or another one; returns the unsubscribe. */
export function subscribeSessionSleepMinutes(listener: () => void): () => void {
  listeners.add(listener)
  const onStorage = (event: StorageEvent) => {
    if (event.key === STORAGE_KEY) listener()
  }
  globalThis.addEventListener?.('storage', onStorage)
  return () => {
    listeners.delete(listener)
    globalThis.removeEventListener?.('storage', onStorage)
  }
}

/** How a choice reads in Settings. */
export function sessionSleepLabel(minutes: SessionSleepMinutes): string {
  if (minutes === 0) return 'Off'
  if (minutes < 60) return `${minutes} min`
  return minutes === 60 ? '1 hour' : `${minutes / 60} hours`
}

const sleptListeners = new Set<() => void>()

/**
 * Calls `listener` after idle sleep (idle-sleep-scheduler.ts) put any session to sleep, so a list
 * on screen reads its sessions again. Kept here, beside the setting Dev view already loads, so Dev
 * view does not load the scheduler to hear it.
 */
export function onIdleSessionsSlept(listener: () => void): () => void {
  sleptListeners.add(listener)
  return () => sleptListeners.delete(listener)
}

/** Says that a pass of idle sleep put sessions to sleep. */
export function noteIdleSessionsSlept(): void {
  for (const listener of sleptListeners) listener()
}
