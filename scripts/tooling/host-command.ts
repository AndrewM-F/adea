import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { Effect } from 'effect'
import { HostOperationFailure, hostSync } from './host-effect.ts'

export interface HostCommandOptions {
  cwd?: string
  env?: NodeJS.ProcessEnv
  capture?: boolean
  maxBuffer?: number
  timeoutMs?: number
  graceMs?: number
  spawnProcess?: typeof spawn
}
export interface HostCommandResult {
  status: number
  stdout: string
  stderr: string
}
interface CommandOwner {
  child?: ChildProcess
  closed: boolean
  exited: boolean
  stopping: boolean
  settled: boolean
  code: number | null
  error?: unknown
  stdout: Buffer[]
  stderr: Buffer[]
  stdoutBytes: number
  stderrBytes: number
  notify: Set<() => void>
  exitNotify: Set<() => void>
  onClose: (code: number | null) => void
  onExit: () => void
  onError: (error: unknown) => void
  onStdout: (chunk: Buffer) => void
  onStderr: (chunk: Buffer) => void
}
function waitForCommand(owner: CommandOwner, exitOnly = false): Effect.Effect<void> {
  return Effect.callback((resume) => {
    if (exitOnly ? owner.exited || owner.closed : owner.settled) {
      resume(Effect.void)
      return
    }
    const listeners = exitOnly ? owner.exitNotify : owner.notify
    const complete = () => resume(Effect.void)
    listeners.add(complete)
    return Effect.sync(() => {
      listeners.delete(complete)
    })
  })
}
function signalGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (!child.pid) return
  try {
    process.kill(-child.pid, signal)
  } catch {
    child.kill(signal)
  }
}
function waitForClose(owner: CommandOwner): Effect.Effect<void> {
  return Effect.callback((resume) => {
    if (owner.closed) {
      resume(Effect.void)
      return
    }
    const complete = () => {
      if (owner.closed) resume(Effect.void)
    }
    owner.notify.add(complete)
    return Effect.sync(() => {
      owner.notify.delete(complete)
    })
  })
}
function terminate(
  owner: CommandOwner,
  options: HostCommandOptions
): Effect.Effect<void, HostOperationFailure> {
  return Effect.uninterruptible(
    Effect.gen(function* () {
      const child = owner.child
      if (!child || owner.closed || (owner.error && !child.pid)) return
      if (owner.stopping)
        return yield* process.platform === 'win32'
          ? waitForCommand(owner, true)
          : waitForClose(owner)
      owner.stopping = true
      if (process.platform === 'win32') {
        yield* hostSync(() => {
          if (!child.pid) return
          const result = spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], {
            windowsHide: true,
            stdio: 'ignore',
            timeout: 10_000,
          })
          if (result.error || result.status !== 0) child.kill('SIGKILL')
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              child.stdout?.destroy()
              child.stderr?.destroy()
            })
          )
        )
        if (!owner.exited && child.exitCode == null && child.signalCode == null)
          yield* waitForCommand(owner, true)
        return
      }
      yield* hostSync(() => signalGroup(child, 'SIGTERM'))
      if (owner.closed) return
      yield* Effect.raceFirst(waitForClose(owner), Effect.sleep(options.graceMs ?? 5_000))
      // An exited leader may still have descendants holding these output pipes.
      if (!owner.closed) yield* hostSync(() => signalGroup(child, 'SIGKILL'))
      yield* waitForClose(owner)
    })
  )
}

/** The native process, output handles, deadline and process-tree cleanup have one scope. */
export function hostCommandEffect(
  command: string,
  args: readonly string[],
  options: HostCommandOptions = {}
): Effect.Effect<HostCommandResult, HostOperationFailure> {
  return Effect.scoped(
    Effect.gen(function* () {
      const owner = yield* Effect.acquireRelease(
        Effect.sync(() => {
          const state: CommandOwner = {
            closed: false,
            exited: false,
            stopping: false,
            settled: false,
            code: null,
            stdout: [],
            stderr: [],
            stdoutBytes: 0,
            stderrBytes: 0,
            notify: new Set(),
            exitNotify: new Set(),
            onClose: (code) => {
              state.code = code
              state.closed = true
              state.exited = true
              state.settled = true
              for (const done of state.notify) done()
              for (const done of state.exitNotify) done()
            },
            onExit: () => {
              state.exited = true
              for (const done of state.exitNotify) done()
            },
            onError: (error) => {
              state.error = error
              state.settled = true
              for (const done of state.notify) done()
            },
            onStdout: (chunk) => capture('stdout', chunk),
            onStderr: (chunk) => capture('stderr', chunk),
          }
          function capture(stream: 'stdout' | 'stderr', chunk: Buffer) {
            if (!options.capture || state.error) return
            const size = stream === 'stdout' ? 'stdoutBytes' : 'stderrBytes'
            state[size] += chunk.byteLength
            if (state[size] > (options.maxBuffer ?? 8 * 1024 * 1024)) {
              state.onError(new Error(`${command} exceeded its captured output limit`))
              return
            }
            state[stream].push(chunk)
          }
          return state
        }),
        (state) =>
          terminate(state, options).pipe(
            Effect.orDie,
            Effect.ensuring(
              Effect.sync(() => {
                state.child?.off('close', state.onClose)
                state.child?.off('exit', state.onExit)
                state.child?.off('error', state.onError)
                state.child?.stdout?.off('data', state.onStdout)
                state.child?.stderr?.off('data', state.onStderr)
                state.child?.stdout?.unpipe(process.stdout)
                state.child?.stderr?.unpipe(process.stderr)
                state.notify.clear()
                state.exitNotify.clear()
              })
            )
          )
      )
      yield* hostSync(() => {
        const child = (options.spawnProcess ?? spawn)(command, [...args], {
          cwd: options.cwd,
          env: options.env,
          stdio: ['ignore', 'pipe', 'pipe'],
          detached: process.platform !== 'win32',
          windowsHide: true,
        })
        owner.child = child
        child.once('close', owner.onClose)
        child.once('exit', owner.onExit)
        child.once('error', owner.onError)
        if (options.capture) {
          child.stdout?.on('data', owner.onStdout)
          child.stderr?.on('data', owner.onStderr)
        } else {
          child.stdout?.pipe(process.stdout, { end: false })
          child.stderr?.pipe(process.stderr, { end: false })
        }
      })
      yield* Effect.raceFirst(
        waitForCommand(owner),
        Effect.gen(function* () {
          yield* Effect.sleep(options.timeoutMs ?? 90 * 60_000)
          owner.error = new Error(`${command} exceeded its command deadline`)
          yield* terminate(owner, options)
        })
      )
      if (owner.error) return yield* Effect.fail(new HostOperationFailure(owner.error))
      return {
        status: owner.code ?? 1,
        stdout: Buffer.concat(owner.stdout).toString('utf8'),
        stderr: Buffer.concat(owner.stderr).toString('utf8'),
      }
    })
  )
}

export function checkedHostCommandEffect(
  command: string,
  args: readonly string[],
  options: HostCommandOptions = {}
): Effect.Effect<string, HostOperationFailure> {
  return hostCommandEffect(command, args, options).pipe(
    Effect.flatMap((result) => {
      if (result.status !== 0)
        return Effect.fail(
          new HostOperationFailure(
            new Error(
              `${command} exited with status ${result.status}${result.stderr.trim() ? `: ${result.stderr.trim()}` : ''}`
            )
          )
        )
      return Effect.succeed(options.capture ? result.stdout.trim() : '')
    })
  )
}
