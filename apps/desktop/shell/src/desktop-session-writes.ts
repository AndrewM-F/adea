// Every write of the signed-in session goes through the shell's auth store: a sign-in, a sign-out,
// and each refresh, which rotates the credential (desktop-session-refresh.ts). The Pi device
// manager reads that credential only when it reconciles, and its relay rounds keep presenting the
// one it read last, which Adea refuses once a refresh has rotated it. So a write is announced once
// it has reached the store, and the shell reconciles the manager then.
import {
  DESKTOP_SESSION_CLEAR_REASONS,
  type DesktopSessionClearReason,
} from '@adea-ai/auth/desktop'

import type { DesktopAuthStore } from './desktop-auth-store'

/** A clear's reason as the log writes it; `unspecified` for a caller that gave none or a bad one. */
export type UserSessionClearReason = DesktopSessionClearReason | 'unspecified'

export function userSessionClearReason(value: unknown): UserSessionClearReason {
  return (DESKTOP_SESSION_CLEAR_REASONS as readonly unknown[]).includes(value)
    ? (value as DesktopSessionClearReason)
    : 'unspecified'
}

export type UserSessionWrite =
  | Readonly<{ change: 'saved' }>
  | Readonly<{ change: 'cleared'; reason: UserSessionClearReason }>

/**
 * The same store, calling `onWritten` after each save or clear of the signed-in session has
 * reached the credential store (at once on a synchronous port, once it flushes otherwise), with the
 * clear's reason. A write the store refused throws as before and announces nothing, unless it was a
 * clear and the sign-in now reads as gone.
 */
export function observeUserSessionWrites(
  store: DesktopAuthStore,
  onWritten: (write: UserSessionWrite) => void
): DesktopAuthStore {
  const announce = (write: UserSessionWrite) => {
    void Promise.resolve(store.flushed?.()).then(
      () => {
        try {
          onWritten(write)
        } catch {
          // A listener's failure never fails the write that already happened.
        }
      },
      () => {
        if (!forgotten(write)) return
        try {
          onWritten(write)
        } catch {
          // As above.
        }
      }
    )
  }
  // A store that refused to forget reports it, but the sign-in reads as gone from then on.
  const forgotten = (write: UserSessionWrite): boolean => {
    try {
      return write.change === 'cleared' && store.loadUserSession() === null
    } catch {
      return false
    }
  }
  return Object.freeze({
    ...store,
    saveUserSession(value: unknown) {
      store.saveUserSession(value)
      announce({ change: 'saved' })
    },
    clearUserSession(reason?: DesktopSessionClearReason) {
      const write = { change: 'cleared', reason: userSessionClearReason(reason) } as const
      try {
        store.clearUserSession(reason)
      } catch (error) {
        if (forgotten(write)) announce(write)
        throw error
      }
      announce(write)
    },
  })
}

/**
 * The shell-log line for one write, or undefined when nothing changed worth a line. A clear always
 * names its reason (adea: unexpected sign-outs left no trace of why). A save whose read-back found
 * nothing (`null`) is said as such, never as a clear: the store was written, not emptied. A store
 * that could not be read (`undefined`) says nothing about the sign-in, so it is not called missing.
 */
export function userSessionWriteLine(
  write: UserSessionWrite,
  loggedSessionId: string | null | undefined,
  savedSessionId: string | null | undefined,
  identityKind: string
): string | undefined {
  if (write.change === 'cleared')
    return loggedSessionId === null
      ? `desktop shell: the sign-in was cleared again (${write.reason})`
      : `desktop shell: the sign-in was cleared (${write.reason})`
  if (savedSessionId === undefined)
    return 'desktop shell: a sign-in was saved, but the credential store could not be read back'
  if (savedSessionId === null)
    return 'desktop shell: a sign-in was saved, but reading it back found none'
  return savedSessionId === loggedSessionId
    ? undefined
    : `desktop shell: a new sign-in was saved (the shell's identity is the ${identityKind} one)`
}
