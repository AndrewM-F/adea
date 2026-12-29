// The lock an Adea (Dev) update holds while it moves its own checkout.
//
// Two processes outside the shell read it. The live runner (scripts/desktop/live.ts) does not
// restart the shell for source files that change meanwhile: the update asks for its own restart
// once the packages are installed. The Vite dev server (apps/web/start/hold-updates-during-pull.ts)
// sends the window no hot update and no error, because the checkout is half moved until then.
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { DEV_PULL_LOCK_FILE } from './protocol'

/** Lets the file watchers of both readers deliver what the update wrote before it is released. */
const PULL_SETTLE_MS = 600
/** When the window reloads after an update: later than the release, so the new page is current. */
export const PULL_RELOAD_DELAY_MS = 1_200
/** A restart ends this process, and its lock with it. One that never came gives up after this. */
const RESTART_GRACE_MS = 30_000

export type PullLock = Readonly<{
  /** `holdWindow`: a reload or restart follows, so the window waits for that. */
  hold: (holdWindow: boolean) => void
  release: (restarting: boolean) => void
}>

export function createPullLock(input: { dataDir: string; pid: number }): PullLock {
  const path = join(input.dataDir, DEV_PULL_LOCK_FILE)
  let releasing: ReturnType<typeof setTimeout> | undefined
  return {
    hold: (holdWindow) => {
      clearTimeout(releasing)
      try {
        mkdirSync(input.dataDir, { recursive: true })
        writeFileSync(path, `${input.pid}\n${holdWindow ? 'window\n' : ''}`, 'utf8')
      } catch {
        // Best effort: without it the update still works, with the restart and error it avoids.
      }
    },
    release: (restarting) => {
      releasing = setTimeout(
        () => {
          try {
            rmSync(path, { force: true })
          } catch {
            // Already removed.
          }
        },
        restarting ? RESTART_GRACE_MS : PULL_SETTLE_MS
      )
      releasing.unref?.()
    },
  }
}
