// The developer app's live runner lifecycle: the workspace follower, process-group drains and shell
// restarts. The group drain's signals and waits run on Effect here, in the host tooling; the
// desktop file (apps/desktop/scripts/live-workspace.ts) re-exports these names unchanged.
import { Effect } from 'effect'
import {
  HostOperationFailure,
  hostNative,
  hostSync,
  runHostEffect,
} from '../tooling/host-effect.ts'

const noop = (): void => {}

/** What a command runner reports: its exit status and the output both streams produced. */
export type LiveRunResult = { status: number | null; output: string }

/** Runs a command to completion; every caller wants a status and the output. */
export type LiveRun = (command: string, args: readonly string[], cwd: string) => LiveRunResult

/** What the framework's workspace follower is asked for, and what it calls back. */
export type WorkspaceFollowOptions = {
  checkout: string
  log: (line: string) => void
  run: LiveRun
  onSetAside: (branches: readonly string[]) => void
  onDependenciesChanged: () => void
}

/** Follows the checkout's target branch until the returned stop function is called. */
export type WorkspaceFollower = (options: WorkspaceFollowOptions) => () => void

export type LiveWorkspaceLifecycleOptions = {
  followWorkspace: WorkspaceFollower
  restartExitCode: number
  checkout: string
  run: LiveRun
  stopChildren: () => Promise<unknown> | void
  install: () => Promise<number | null | undefined> | number | null | undefined
  exit: (code: number) => void
  notify?: (branches: readonly string[]) => void
  log?: (message: string) => void
}

export type LiveWorkspaceLifecycle = {
  start: () => void
  shutdown: (code: number, reinstall?: boolean) => Promise<void>
  isStopping: () => boolean
}

/** Coordinate the live runner's follower without installing over running children. */
export function createLiveWorkspaceLifecycle({
  followWorkspace,
  restartExitCode,
  checkout,
  run,
  stopChildren,
  install,
  exit,
  notify = () => {},
  log = console.log,
}: LiveWorkspaceLifecycleOptions): LiveWorkspaceLifecycle {
  if (typeof followWorkspace !== 'function' || restartExitCode !== 75)
    throw new Error('desktop live requires app-framework workspace following (0.41 or later)')
  let stopping: Promise<void> | undefined
  let stopFollower: () => void = noop
  let started = false
  const shutdown = (code: number, reinstall = false): Promise<void> => {
    if (stopping) return stopping
    // Set the shared promise before callbacks can re-enter through a child exit.
    stopping = Promise.resolve()
      .then(async () => {
        stopFollower()
        await stopChildren()
        let status = code
        if (reinstall) {
          try {
            const result = await install()
            status = result === 0 ? restartExitCode : 1
          } catch {
            log('desktop live: dependency installation failed')
            status = 1
          }
        }
        exit(status)
      })
      .catch(() => {
        log('desktop live: shutdown failed')
        exit(1)
      })
    return stopping
  }
  const start = (): void => {
    if (started || stopping) return
    started = true
    stopFollower = followWorkspace({
      checkout,
      log,
      // Framework 0.43 leaves its initial timer armed after stop; fence all commands.
      run: (...args) =>
        stopping ? { status: 1, output: 'developer app is stopping' } : run(...args),
      onSetAside: (branches) => {
        if (!stopping) notify(branches)
      },
      onDependenciesChanged: () => {
        if (!stopping) {
          log('desktop live: dependencies changed; stopping, reinstalling and restarting')
          void shutdown(restartExitCode, true)
        }
      },
    })
  }
  return { start, shutdown, isStopping: () => !!stopping }
}

/** A process group, as the runner holds it: the child's pid names the group it leads. */
export type ProcessGroup = { readonly pid?: number | undefined }

/** Signals a pid the way `process.kill` does; tests substitute their own. */
export type Kill = (pid: number, signal: NodeJS.Signals | 0) => boolean

export type DrainProcessGroupOptions = {
  kill?: Kill
  now?: () => number
  sleep?: (ms: number) => Promise<unknown>
  graceMs?: number
  killWaitMs?: number
}

/** Wait for the entire detached group, not just its leader, before installing. */
export const drainProcessGroupEffect = (
  pid: number | undefined,
  {
    kill = process.kill.bind(process),
    now = () => performance.now(),
    sleep,
    graceMs = 3000,
    killWaitMs = 3000,
  }: DrainProcessGroupOptions = {}
): Effect.Effect<void, HostOperationFailure> => {
  const pause = (ms: number): Effect.Effect<void, HostOperationFailure> =>
    sleep ? hostNative(() => Promise.resolve(sleep(ms)).then(() => undefined)) : Effect.sleep(ms)
  return Effect.gen(function* () {
    if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0)
      return yield* new HostOperationFailure(new Error('Missing child process group'))
    // Whether the group still answers: a group that is gone (ESRCH) reads as false; any other
    // failure (EPERM, say) fails closed.
    const signal = (value: NodeJS.Signals | 0): Effect.Effect<boolean, HostOperationFailure> =>
      hostSync(() => kill(-pid, value)).pipe(
        Effect.as(true),
        Effect.catchIf(
          (failure) => (failure.original as NodeJS.ErrnoException)?.code === 'ESRCH',
          () => Effect.succeed(false)
        )
      )
    if (!(yield* signal('SIGTERM'))) return
    const gracefulDeadline = now() + graceMs
    while (yield* signal(0)) {
      if (now() >= gracefulDeadline) break
      yield* pause(25)
    }
    if (!(yield* signal(0)) || !(yield* signal('SIGKILL'))) return
    const killDeadline = now() + killWaitMs
    while (yield* signal(0)) {
      if (now() >= killDeadline)
        return yield* new HostOperationFailure(new Error('Child process group did not terminate'))
      yield* pause(25)
    }
  })
}

/** Wait for the entire detached group, not just its leader, before installing. */
export function drainProcessGroup(
  pid: number | undefined,
  options: DrainProcessGroupOptions = {}
): Promise<void> {
  return runHostEffect(drainProcessGroupEffect(pid, options))
}
/** Coalesce restart/shutdown drains so a group is never signalled twice. */
export function createGroupDrainer(
  groups: Set<ProcessGroup>,
  drain: (pid: number | undefined) => Promise<void> = drainProcessGroup
): (group: ProcessGroup | undefined | null) => Promise<void> {
  const pending = new WeakMap<ProcessGroup, Promise<void>>()
  return (group) => {
    if (!group) return Promise.reject(new Error('Missing child process group'))
    const settled = pending.get(group)
    if (settled) return settled
    if (!groups.has(group)) {
      const retired = Promise.resolve()
      pending.set(group, retired)
      return retired
    }
    const result = Promise.resolve()
      .then(() => drain(group.pid))
      .then(() => {
        groups.delete(group)
      })
    pending.set(group, result)
    // Keep the settled promise: a concurrent shutdown snapshot must not re-signal
    // a completed group whose numeric ID could already have been reused.
    return result
  }
}

export type RestartLiveShellOptions = {
  drain: (group: ProcessGroup | undefined | null) => Promise<void>
  isStopping: () => boolean
  start: () => void
  setRestarting: (value: boolean) => void
  fail: () => Promise<void> | void
}

/** Do not launch a new shell until all members of the previous group are gone. */
export async function restartLiveShell(
  running: ProcessGroup,
  { drain, isStopping, start, setRestarting, fail }: RestartLiveShellOptions
): Promise<void> {
  if (isStopping()) return
  setRestarting(true)
  try {
    await drain(running)
    if (!isStopping()) start()
  } catch {
    await fail()
  } finally {
    setRestarting(false)
  }
}
