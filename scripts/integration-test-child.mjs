import { spawn } from 'node:child_process'

// The child owns a new process group on POSIX so cancellation reaches its
// descendants without signalling any other run. An unconfirmed exit is
// reported to the owner, which must retain the database rather than assume it
// is safe to remove.
export function cancellationNeedsUnconfirmedReceipt(platform, aborted) {
  return aborted && platform === 'win32'
}

export function runIntegrationTest(command, args, options) {
  return new Promise((resolve, reject) => {
    const platform = options.platform ?? process.platform
    const grouped = platform !== 'win32'
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: 'inherit',
      detached: grouped,
    })
    let timer
    let confirmationTimer
    let aborted = false
    let finished = false
    const send = (signal) => {
      try {
        if (grouped && child.pid) process.kill(-child.pid, signal)
        else child.kill(signal)
      } catch (error) {
        if (error.code !== 'ESRCH') throw error
      }
    }
    const finish = (error, outcome) => {
      if (finished) return
      finished = true
      clearTimeout(timer)
      clearTimeout(confirmationTimer)
      options.signal.removeEventListener('abort', abort)
      if (error) reject(error)
      else resolve(outcome)
    }
    const abort = () => {
      if (aborted || finished) return
      aborted = true
      try {
        send('SIGTERM')
        timer = setTimeout(() => {
          try {
            send('SIGKILL')
          } catch (error) {
            error.childExitUnconfirmed = true
            finish(error)
          }
        }, 1000)
        confirmationTimer = setTimeout(() => {
          const error = new Error('integration test child exit could not be confirmed')
          error.childExitUnconfirmed = true
          finish(error)
        }, 3000)
      } catch (error) {
        error.childExitUnconfirmed = true
        finish(error)
      }
    }
    child.once('error', (error) => {
      if (child.pid) error.childExitUnconfirmed = true
      finish(error)
    })
    child.once('exit', (status, signal) => {
      if (cancellationNeedsUnconfirmedReceipt(platform, aborted)) {
        const error = new Error('Windows integration test process tree exit could not be confirmed')
        error.childExitUnconfirmed = true
        finish(error)
        return
      }
      if (aborted) {
        try {
          send('SIGKILL')
        } catch (error) {
          error.childExitUnconfirmed = true
          finish(error)
          return
        }
      }
      if (!aborted || !grouped || !child.pid) {
        finish(null, { status, signal })
        return
      }
      // A reaped group leader does not prove its descendants have exited.
      const deadline = Date.now() + 2000
      const confirmGroupGone = () => {
        if (finished) return
        try {
          process.kill(-child.pid, 0)
        } catch (error) {
          if (error.code === 'ESRCH') return finish(null, { status, signal })
          error.childExitUnconfirmed = true
          return finish(error)
        }
        if (Date.now() >= deadline) {
          const error = new Error('integration test process group exit could not be confirmed')
          error.childExitUnconfirmed = true
          return finish(error)
        }
        setTimeout(confirmGroupGone, 25)
      }
      confirmGroupGone()
    })
    options.signal.addEventListener('abort', abort, { once: true })
    if (options.signal.aborted) abort()
  })
}
