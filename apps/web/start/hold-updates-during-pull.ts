import { readFileSync } from 'node:fs'
import type { HotPayload, Plugin } from 'vite'
import { installedPackages } from '../../../scripts/desktop/installed-packages.ts'

/** Where the live runner says the pull lock is (scripts/desktop/live.ts). */
const PULL_LOCK_VARIABLE = 'ADEA_LIVE_PULL_LOCK'

/**
 * Whether an app update that ends in a reload or a restart is running: the lock names a live
 * process and carries the `window` line (apps/desktop/shell/src/dev-control/pull-lock.ts).
 */
export function isWindowHeld(lockPath: string): boolean {
  try {
    const [pid, mode] = readFileSync(lockPath, 'utf8').split('\n')
    if (mode !== 'window' || !(Number(pid) > 0)) return false
    process.kill(Number(pid), 0)
    return true
  } catch {
    return false
  }
}

/**
 * Keeps the open window as it is while Adea (Dev) updates itself. The checkout moves first and its
 * packages follow, so a hot update in between fails to compile and Vite covers the window with a
 * stack trace just before the app restarts. The app reloads or restarts once the update is done,
 * which makes everything held here out of date.
 *
 * The same holds once other packages are installed than this server started with, however they got
 * there: the live runner sees that too and restarts the server. At any other time errors show as
 * usual.
 */
export function holdUpdatesDuringPull(
  lockPath: string | undefined = process.env[PULL_LOCK_VARIABLE]
): Plugin {
  return {
    name: 'adea-hold-updates-during-pull',
    apply: 'serve',
    configureServer(server) {
      if (!lockPath) return
      const hot = server.environments.client.hot
      const packages = () => installedPackages(server.config.root)
      const started = packages()
      const send = hot.send.bind(hot) as (...args: unknown[]) => void
      hot.send = (...args: [HotPayload] | [string, unknown?]) => {
        const [payload] = args
        // Custom events (`hot.send('name', data)`) change nothing on screen.
        const changesWindow = typeof payload === 'object' && payload.type !== 'custom'
        if (changesWindow && (isWindowHeld(lockPath) || packages() !== started)) return
        send(...args)
      }
    },
  }
}
