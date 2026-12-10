import { spawn } from 'node:child_process'

/** A child exit that could not be confirmed: the owner must retain what the run still owns. */
export interface UnconfirmedChildExit extends Error {
  childExitUnconfirmed: true
}

/** How the test child ended: its exit status, or the signal that ended it. */
export interface IntegrationTestOutcome {
  status: number | null
  signal: NodeJS.Signals | null
}

export interface RunIntegrationTestOptions {
  cwd?: string
  env?: NodeJS.ProcessEnv
  signal: AbortSignal
  /** Overrides the host platform, so a test can prove the Windows path anywhere. */
  platform?: NodeJS.Platform
}

// The child owns a new process group on POSIX so cancellation reaches its
// descendants without signalling any other run. An unconfirmed exit is
// reported to the owner, which must retain the database rather than assume it
// is safe to remove.
export function cancellationNeedsUnconfirmedReceipt(platform: string, aborted: boolean): boolean {
  return aborted && platform === 'win32'
}

/** Marks `error` as an exit whose cleanup could not be confirmed, keeping the original error. */
function unconfirmed(error: unknown): UnconfirmedChildExit {
  const failed = error instanceof Error ? error : new Error(String(error))
  return Object.assign(failed, { childExitUnconfirmed: true as const })
}

export function runIntegrationTest(
  command: string,
  args: readonly string[],
  options: RunIntegrationTestOptions
): Promise<IntegrationTestOutcome> {
  return new Promise((resolve, reject) => {
    const platform = options.platform ?? process.platform
    const grouped = platform !== 'win32'
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: 'inherit',
      detached: grouped,
    })
    let timer: ReturnType<typeof setTimeout> | undefined
    let confirmationTimer: ReturnType<typeof setTimeout> | undefined
    let aborted = false
    let finished = false
    const send = (signal: NodeJS.Signals): void => {
      try {
        if (grouped && child.pid) process.kill(-child.pid, signal)
        else child.kill(signal)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
      }
    }
    const finish = (error?: unknown, outcome?: IntegrationTestOutcome): void => {
      if (finished) return
      finished = true
      clearTimeout(timer)
      clearTimeout(confirmationTimer)
      options.signal.removeEventListener('abort', abort)
      if (error) reject(error)
      else resolve(outcome!)
    }
    const abort = (): void => {
      if (aborted || finished) return
      aborted = true
      try {
        send('SIGTERM')
        timer = setTimeout(() => {
          try {
            send('SIGKILL')
          } catch (error) {
            finish(unconfirmed(error))
          }
        }, 1000)
        confirmationTimer = setTimeout(() => {
          const error = new Error('integration test child exit could not be confirmed')
          finish(unconfirmed(error))
        }, 3000)
      } catch (error) {
        finish(unconfirmed(error))
      }
    }
    child.once('error', (error) => {
      finish(child.pid ? unconfirmed(error) : error)
    })
    child.once('exit', (status, signal) => {
      if (cancellationNeedsUnconfirmedReceipt(platform, aborted)) {
        const error = new Error('Windows integration test process tree exit could not be confirmed')
        finish(unconfirmed(error))
        return
      }
      if (aborted) {
        try {
          send('SIGKILL')
        } catch (error) {
          finish(unconfirmed(error))
          return
        }
      }
      if (!aborted || !grouped || !child.pid) {
        finish(undefined, { status, signal })
        return
      }
      // A reaped group leader does not prove its descendants have exited.
      const deadline = Date.now() + 2000
      const confirmGroupGone = (): void => {
        if (finished) return
        try {
          process.kill(-(child.pid as number), 0)
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ESRCH')
            return finish(undefined, { status, signal })
          return finish(unconfirmed(error))
        }
        if (Date.now() >= deadline) {
          const error = new Error('integration test process group exit could not be confirmed')
          return finish(unconfirmed(error))
        }
        setTimeout(confirmGroupGone, 25)
      }
      confirmGroupGone()
    })
    options.signal.addEventListener('abort', abort, { once: true })
    if (options.signal.aborted) abort()
  })
}
