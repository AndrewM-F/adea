const noop = () => {}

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
}) {
  if (typeof followWorkspace !== 'function' || restartExitCode !== 75)
    throw new Error('desktop live requires app-framework workspace following (0.41 or later)')
  let stopping
  let stopFollower = noop
  let started = false
  const shutdown = (code, reinstall = false) => {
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
  const start = () => {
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

/** Wait for the entire detached group, not just its leader, before installing. */
export async function drainProcessGroup(
  pid,
  {
    kill = process.kill.bind(process),
    now = () => performance.now(),
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    graceMs = 3000,
    killWaitMs = 3000,
  } = {}
) {
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('Missing child process group')
  const signal = (value) => {
    try {
      kill(-pid, value)
      return true
    } catch (error) {
      if (error.code === 'ESRCH') return false
      throw error
    }
  }
  if (!signal('SIGTERM')) return
  const gracefulDeadline = now() + graceMs
  while (signal(0)) {
    if (now() >= gracefulDeadline) break
    await sleep(25)
  }
  if (!signal(0) || !signal('SIGKILL')) return
  const killDeadline = now() + killWaitMs
  while (signal(0)) {
    if (now() >= killDeadline) throw new Error('Child process group did not terminate')
    await sleep(25)
  }
}
/** Coalesce restart/shutdown drains so a group is never signalled twice. */
export function createGroupDrainer(groups, drain = drainProcessGroup) {
  const pending = new WeakMap()
  return (group) => {
    if (!group) return Promise.reject(new Error('Missing child process group'))
    if (pending.has(group)) return pending.get(group)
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

/** Do not launch a new shell until all members of the previous group are gone. */
export async function restartLiveShell(running, { drain, isStopping, start, setRestarting, fail }) {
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
