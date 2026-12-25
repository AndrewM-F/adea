// The production transport: `herdr-core connect` over stdio. It reaches (and,
// when none runs, starts) the core of the Adea session, so Adea never has to
// know a socket path and the same code works over a Unix socket or a Windows
// pipe. Closing the connection ends only this helper process; the core and the
// terminals it holds keep running.
import { homedir } from 'node:os'

import { ACTIVE_DESKTOP_PROFILE, activeCoreSessionName } from '../desktop-profile'
import type { CoreTransport } from './connection'

/**
 * The Core session Adea owns: separate terminals and state from a user's own `hc`.
 * `adea` for the default install; `adea-<profile>` under `ADEA_PROFILE`; `adea-d<hash>` for a
 * non-default `ADEA_DATA_DIR` without a profile (desktop-profile.ts).
 */
export const ADEA_CORE_SESSION = activeCoreSessionName(ACTIVE_DESKTOP_PROFILE)

export function spawnCoreTransport(options: {
  binary: string
  env: Readonly<Record<string, string>>
  sessionName?: string | undefined
}): CoreTransport {
  const child = Bun.spawn([options.binary, 'connect'], {
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'ignore',
    // Core starts from here and outlives the app. Windows can't rename a folder that a process
    // works in, so from the app's own folder it would refuse every update while a terminal is open.
    cwd: homedir(),
    env: { ...options.env, HC_SESSION: options.sessionName ?? ADEA_CORE_SESSION },
  })
  let dataCallback: ((bytes: Uint8Array) => void) | undefined
  const closeCallbacks: (() => void)[] = []
  let closed = false
  const finish = () => {
    if (closed) return
    closed = true
    for (const callback of closeCallbacks) callback()
  }
  const close = () => {
    if (closed) return
    try {
      // Only the stdio helper is killed; Core and its existing terminals stay alive.
      child.kill()
    } finally {
      finish()
    }
  }
  void (async () => {
    try {
      for await (const chunk of child.stdout) dataCallback?.(chunk)
    } catch {
      /* the pipe ended */
    }
    finish()
  })()
  void child.exited.then(finish)
  return {
    write: (bytes) => {
      if (closed) return
      try {
        // The helper may exit or close its pipe before the exit notification reaches us.
        const written = child.stdin.write(bytes)
        if (typeof written !== 'number') void written.catch(close)
        const flushed = child.stdin.flush()
        if (typeof flushed !== 'number') void flushed.catch(close)
      } catch {
        close()
      }
    },
    onData: (callback) => {
      dataCallback = callback
    },
    onClose: (callback) => {
      if (closed) callback()
      else closeCallbacks.push(callback)
    },
    close,
  }
}
