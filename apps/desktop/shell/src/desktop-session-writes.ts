// Every write of the signed-in session goes through the shell's auth store: a sign-in, a sign-out,
// and each refresh, which rotates the credential (desktop-session-refresh.ts). The Pi device
// manager reads that credential only when it reconciles, and its relay rounds keep presenting the
// one it read last, which Adea refuses once a refresh has rotated it. So a write is announced once
// it has reached the store, and the shell reconciles the manager then.
import type { DesktopAuthStore } from './desktop-auth-store'

/**
 * The same store, calling `onWritten` after each save or clear of the signed-in session has
 * reached the credential store (at once on a synchronous port, once it flushes otherwise). A write
 * the store refused throws as before and announces nothing.
 */
export function observeUserSessionWrites(
  store: DesktopAuthStore,
  onWritten: (change: 'saved' | 'cleared') => void
): DesktopAuthStore {
  const announce = (change: 'saved' | 'cleared') => {
    void Promise.resolve(store.flushed?.()).then(
      () => {
        try {
          onWritten(change)
        } catch {
          // A listener's failure never fails the write that already happened.
        }
      },
      () => undefined
    )
  }
  return Object.freeze({
    ...store,
    saveUserSession(value: unknown) {
      store.saveUserSession(value)
      announce('saved')
    },
    clearUserSession() {
      store.clearUserSession()
      announce('cleared')
    },
  })
}
