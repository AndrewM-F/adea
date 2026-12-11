// Settings › Machines › Harnesses lets several harnesses install or update at once. Different
// package managers (npm, bun, Homebrew, a vendor's own installer) touch different files and run
// side by side, but two runs of the same manager do not: two `npm install -g` race on the same
// global prefix, Homebrew refuses a second process outright, and bun rewrites one global manifest.
// So each manager is one lane: its runs wait their turn, and other lanes never wait on it.
import type { HarnessUpdatePlan } from '../../../../../../packages/types/src/dev-runtime'
import type { HarnessInstallMethod } from '../../../../../../packages/types/src/harness-catalog'

export type InstallerLanes = Readonly<{
  /** Runs `job` after every earlier job in `lane`; it settles as `job` does. */
  run<T>(lane: string, job: () => Promise<T>): Promise<T>
}>

export function createInstallerLanes(): InstallerLanes {
  const tails = new Map<string, Promise<unknown>>()
  return {
    run<T>(lane: string, job: () => Promise<T>): Promise<T> {
      const before = tails.get(lane) ?? Promise.resolve()
      // A failed job never blocks the next one: the lane only orders them.
      const result = before.then(job, job)
      const tail = result.then(
        () => undefined,
        () => undefined
      )
      tails.set(lane, tail)
      void tail.then(() => {
        if (tails.get(lane) === tail) tails.delete(lane)
      })
      return result
    },
  }
}

/** This machine's lanes, shared by installs and updates so an npm install waits for an npm update. */
export const machineInstallerLanes: InstallerLanes = createInstallerLanes()

/**
 * The lane an update runs in: its package manager's, or the harness's own for a vendor updater
 * (`claude update`), which only touches its own install.
 */
export function updateLane(plan: HarnessUpdatePlan, harnessId: string): string {
  return plan.manager === 'self' ? `self:${harnessId}` : plan.manager
}

/**
 * The lane an install runs in: npm's for an npm package, or the harness's own for its official
 * installer script, which writes only its own files.
 */
export function installLane(method: HarnessInstallMethod | undefined, harnessId: string): string {
  return method?.kind === 'npm' ? 'npm' : `script:${harnessId}`
}
