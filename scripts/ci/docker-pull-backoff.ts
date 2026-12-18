import { spawn, type ChildProcessByStdio } from 'node:child_process'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import type { Readable } from 'node:stream'
import { Effect } from 'effect'
import {
  HostOperationFailure,
  hostNative,
  hostSync,
  runHostEffect,
  runHostSync,
} from '../tooling/host-effect.ts'

// Container registries reject anonymous pulls from shared hosted-runner IPs with
// HTTP 429 (`toomanyrequests`). Retry only that rejection, with a bounded backoff.
// Every other failure, and every success, returns from the first attempt unchanged
// so real errors are neither delayed nor hidden. Image references stay digest-pinned
// by the caller; this helper never changes which image is pulled.
// AWS ECR Public reports its anonymous quota as `error from registry: Data limit exceeded`
// (Docker 29 on hosted runners), with no `toomanyrequests` or 429 text, so that phrase is
// part of the signature; without it the quota rejection looked like a permanent failure.
export const registryRateLimitPattern =
  /toomanyrequests|429 Too Many Requests|pull rate limit|error from registry: Data limit exceeded/i

export const defaultPullBackoffMs = [15_000, 45_000, 90_000]

/**
 * What an attempt answers. Only these fields are ever judged, so a caller (or a unit test) may script a bare
 * `{ status }`; `error` and the process-group fields are read when the attempt was a real command.
 */
export interface AttemptResult {
  status: number | null
  stdout?: string | null
  stderr?: string | null
  /** A spawn failure. Node hands back an errno exception, so `code` names the reason (`ENOENT`). */
  error?: NodeJS.ErrnoException
  /** Whether the child was confirmed collected, and its owned process group confirmed gone. */
  reaped?: boolean
  groupExited?: boolean
}

/** What `captureCommand` answers: the attempt, plus how the process and its owned group ended. */
export interface CommandResult extends AttemptResult {
  /** Both streams are always collected, even when the command never started. */
  stdout: string
  stderr: string
  signal: NodeJS.Signals | null
  cancelled: boolean
  timedOut: boolean
  reaped: boolean
  groupExited: boolean
}

/** A pause between attempts; the caller may replace it with a no-op in a test. */
export type Sleep = (milliseconds: number) => Promise<void>

/** How a rate-limited attempt is announced; the caller may replace it to capture messages. */
export type Log = (message: string) => void

export function isRegistryRateLimit(output: string): boolean {
  return registryRateLimitPattern.test(output)
}

function isRateLimitedResult(result: AttemptResult): boolean {
  return (
    result.status !== 0 && isRegistryRateLimit(`${result.stdout ?? ''}\n${result.stderr ?? ''}`)
  )
}

/** The pause between attempts: the caller's own `sleep` when given, else the Effect clock. */
const pause = (sleep: Sleep | undefined, milliseconds: number) =>
  sleep ? hostNative(() => sleep(milliseconds)) : Effect.sleep(milliseconds)

/** An attempt that may be synchronous or return a promise, owned by the surrounding effect. */
const attempted = <Result>(attempt: () => Result | Promise<Result>) =>
  hostNative(async () => attempt())

// `attempt` may be synchronous or return a promise of its result. The caller owns
// output: each attempt should echo its own stdout/stderr once it settles, so a
// rate-limited attempt stays visible in the log.
export const runWithPullBackoffEffect = <Result extends AttemptResult>(
  attempt: () => Result | Promise<Result>,
  {
    delaysMs = defaultPullBackoffMs,
    sleep,
    log = (message: string) => console.warn(message),
  }: { delaysMs?: readonly number[]; sleep?: Sleep; log?: Log } = {}
): Effect.Effect<Result, HostOperationFailure> =>
  Effect.gen(function* () {
    for (let retry = 0; ; retry += 1) {
      const result = yield* attempted(attempt)
      if (!isRateLimitedResult(result) || retry >= delaysMs.length) return result
      const delayMs = delaysMs[retry]
      const attemptLabel = `retry ${retry + 1} of ${delaysMs.length}`
      log(`Container registry rate-limited an image pull; ${attemptLabel} in ${delayMs / 1000}s.`)
      yield* pause(sleep, delayMs)
    }
  })

// `attempt` may be synchronous or return a promise of its result. The caller owns
// output: each attempt should echo its own stdout/stderr once it settles, so a
// rate-limited attempt stays visible in the log.
export function runWithPullBackoff<Result extends AttemptResult>(
  attempt: () => Result | Promise<Result>,
  options: { delaysMs?: readonly number[]; sleep?: Sleep; log?: Log } = {}
): Promise<Result> {
  return runHostEffect(runWithPullBackoffEffect(attempt, options))
}

// The compose file, the integration runner and the capture provisioning container pin the official Postgres image by digest on the AWS
// ECR Public mirror of Docker Hub. Anonymous pulls from shared hosted-runner IPs are throttled per
// registry (`toomanyrequests: Data limit exceeded` there, a pull-rate limit on Docker Hub), and the
// quota is exhausted by other tenants, not by us. The same digest is served anonymously by Google's
// Docker Hub mirror and by Docker Hub itself, so a rate-limited pull falls over to those hosts.
// A digest names the content, so the fallback cannot change which image runs.
const ecrPublicDockerPrefix = 'public.ecr.aws/docker/'
const fallbackRegistryHosts = ['mirror.gcr.io', 'docker.io']

export function fallbackImages(image: string): string[] {
  if (!image.startsWith(ecrPublicDockerPrefix)) return []
  const repository = image.slice(ecrPublicDockerPrefix.length)
  return fallbackRegistryHosts.map((host) => `${host}/${repository}`)
}

function abortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason
  if (reason instanceof Error) return reason
  const error = new Error(reason === undefined ? 'The operation was aborted' : String(reason))
  error.name = 'AbortError'
  return error
}

const failIfAborted = (signal: AbortSignal | undefined) =>
  signal?.aborted ? Effect.fail(abortError(signal)) : Effect.void

const failIfProcessIsStillRunning = (result: AttemptResult) =>
  result.reaped === false || result.groupExited === false
    ? Effect.fail(
        result.error ?? new Error('Command process or its owned process group did not exit')
      )
    : Effect.void

// compose.yml reads the image through ADEA_POSTGRES_IMAGE so a fallback registry can be selected
// per invocation; the default after `:-` is the canonical pinned reference.
export const composeImageVariable = 'ADEA_POSTGRES_IMAGE'

export const composePostgresImageEffect = (root: string) =>
  Effect.gen(function* () {
    const source = yield* hostSync(() => readFileSync(join(root, 'compose.yml'), 'utf8'))
    const match = source.match(/^\s*image:\s*\$\{ADEA_POSTGRES_IMAGE:-([^}\s]+)\}\s*$/m)
    if (!match)
      return yield* Effect.fail(
        new Error(
          'compose.yml must define the postgres image as ${ADEA_POSTGRES_IMAGE:-<pinned reference>}'
        )
      )
    return match[1]
  })

export function composePostgresImage(root: string): string {
  return runHostSync(composePostgresImageEffect(root))
}

// Environment for a compose invocation that runs the given fallback image; undefined keeps the
// canonical pinned reference from compose.yml.
export function withComposeImage(
  env: Readonly<Record<string, string | undefined>>,
  image: string | undefined
): Readonly<Record<string, string | undefined>> {
  return image === undefined ? env : { ...env, [composeImageVariable]: image }
}

/** A pull of one reference: `captureCommand` by default, replaceable in a test. */
export type Pull = (reference: string) => Promise<AttemptResult> | AttemptResult

/** Runs the real command with `image`: undefined for the canonical reference, a fallback otherwise. */
export type FallbackAttempt<Result> = (image: string | undefined) => Promise<Result> | Result

export interface PullFallbackOptions<Result extends AttemptResult> {
  delaysMs?: readonly number[]
  sleep?: Sleep
  log?: Log
  signal?: AbortSignal
  pull?: (reference: string) => Promise<Result> | Result
}

// Like runWithPullBackoff, but a rate-limited attempt first falls over to the same digest on the
// other registries before any backoff. `attempt(image)` runs the real command: `image` is
// undefined for the canonical reference, or a fallback reference that `pull` already fetched.
// Only the canonical attempt is judged by its failure kind: a real failure there is returned
// unchanged. Once it has been rate limited, a fallback that fails in any way (cannot be pulled,
// or its attempt fails) only moves on to the next registry, because the failure of one mirror says
// nothing about the others.
export const runWithPullFallbackEffect = <Result extends AttemptResult>(
  attempt: FallbackAttempt<Result>,
  image: string,
  options: PullFallbackOptions<Result> = {}
): Effect.Effect<Result, unknown> =>
  Effect.gen(function* () {
    const {
      delaysMs = defaultPullBackoffMs,
      sleep,
      log = (message: string) => console.warn(message),
      signal,
    } = options
    const pull = (reference: string): Effect.Effect<AttemptResult, HostOperationFailure> =>
      options.pull
        ? attempted(() => options.pull!(reference))
        : captureCommandEffect('docker', ['pull', '--quiet', reference], { signal })
    const fallbacks = fallbackImages(image)
    for (let retry = 0; ; retry += 1) {
      yield* failIfAborted(signal)
      let result = yield* attempted(() => attempt(undefined))
      yield* failIfAborted(signal)
      yield* failIfProcessIsStillRunning(result)
      if (!isRateLimitedResult(result)) return result
      for (const fallback of fallbacks) {
        yield* failIfAborted(signal)
        log(`Container registry rate-limited an image pull; trying ${fallback}.`)
        const pulled = yield* pull(fallback)
        yield* failIfAborted(signal)
        yield* failIfProcessIsStillRunning(pulled)
        if (pulled.status !== 0) {
          const reason =
            `${pulled.stderr ?? ''}`.trim() || pulled.error?.message || `exit ${pulled.status}`
          log(`Pulling ${fallback} failed: ${reason}`)
          continue
        }
        result = yield* attempted(() => attempt(fallback))
        yield* failIfAborted(signal)
        yield* failIfProcessIsStillRunning(result)
        if (result.status === 0) return result
        log(`Running with ${fallback} failed (exit ${result.status}); trying the next registry.`)
      }
      if (retry >= delaysMs.length) return result
      const delayMs = delaysMs[retry]
      log(
        `Container registries rate-limited an image pull; retry ${retry + 1} of ${delaysMs.length} in ${delayMs / 1000}s.`
      )
      yield* pause(sleep, delayMs)
      yield* failIfAborted(signal)
    }
  })

// Like runWithPullBackoff, but a rate-limited attempt first falls over to the same digest on the
// other registries before any backoff; see runWithPullFallbackEffect.
export function runWithPullFallback<Result extends AttemptResult>(
  attempt: FallbackAttempt<Result>,
  image: string,
  options: PullFallbackOptions<Result> = {}
): Promise<Result> {
  return runHostEffect(runWithPullFallbackEffect(attempt, image, options))
}

export interface EnsureImageOptions {
  inspect?: (reference: string) => Promise<AttemptResult> | AttemptResult
  pull?: Pull
  delaysMs?: readonly number[]
  sleep?: Sleep
  log?: Log
  signal?: AbortSignal
}

export interface EnsuredImage {
  result: AttemptResult
  image: string
}

// Makes `image` available locally for a later `docker run`, with the same fallback and backoff.
// Resolves to { result, image }: `image` is the reference that is now present locally.
export const ensureImageEffect = (
  image: string,
  options: EnsureImageOptions = {}
): Effect.Effect<EnsuredImage, unknown> =>
  Effect.gen(function* () {
    const inspect = (reference: string): Effect.Effect<AttemptResult, HostOperationFailure> =>
      options.inspect
        ? attempted(() => options.inspect!(reference))
        : captureCommandEffect('docker', ['image', 'inspect', reference])
    const pull: Pull =
      options.pull ?? ((reference) => captureCommand('docker', ['pull', '--quiet', reference]))
    if ((yield* inspect(image)).status === 0) {
      return { result: { status: 0, stdout: '', stderr: '' }, image }
    }
    const echo = options.log ?? ((message: string) => console.warn(message))
    let used = image
    const result = yield* runWithPullFallbackEffect(
      async (fallback) => {
        // A fallback was already pulled by runWithPullFallback, so only the canonical reference
        // is pulled here; its failure is what decides whether the fallbacks are tried.
        if (fallback !== undefined) {
          used = fallback
          return { status: 0, stdout: '', stderr: '' }
        }
        const attempt = await pull(image)
        if (attempt.stderr) echo(attempt.stderr.trim())
        return attempt
      },
      image,
      { ...options, pull }
    )
    return { result, image: used }
  })

// Makes `image` available locally for a later `docker run`, with the same fallback and backoff.
// Resolves to { result, image }: `image` is the reference that is now present locally.
export function ensureImage(
  image: string,
  options: EnsureImageOptions = {}
): Promise<EnsuredImage> {
  return runHostEffect(ensureImageEffect(image, options))
}

// Whether any process of group `pgid` can still run. `kill(-pgid, 0)` succeeds for a zombie, a
// killed process whose parent has not collected it yet. A killed group's orphans are collected by
// the container's init, which can take longer than the reap window, so a group that holds only
// zombies is gone for every purpose that matters here: none of its members can execute or hold a
// side effect. That holds only when the zombie is the whole task: a leader that exited while other
// threads run is a zombie with a thread count above one, and the group is live. Only Linux's
// `/proc` can tell a zombie from a running member; anywhere else, when `/proc` cannot be read, or
// when a record cannot be read in full, a group that `kill` still sees is reported as live.
export const processGroupHasLiveMemberEffect = (pgid: number, procRoot = '/proc') =>
  Effect.gen(function* () {
    if (process.platform !== 'linux' && procRoot === '/proc') return true
    const entries = yield* hostSync(() => readdirSync(procRoot)).pipe(
      Effect.orElseSucceed(() => null)
    )
    if (entries === null) return true
    for (const entry of entries) {
      if (!/^\d+$/.test(entry)) continue
      const stat = yield* hostSync(() => readFileSync(join(procRoot, entry, 'stat'), 'utf8')).pipe(
        Effect.catch((failure) => {
          // The process ended between the listing and the read.
          const code = (failure.original as NodeJS.ErrnoException).code
          return Effect.succeed(code === 'ENOENT' || code === 'ESRCH' ? null : undefined)
        })
      )
      if (stat === null) continue
      if (stat === undefined) return true
      // The record is `pid (comm) state ...`. `comm` is parenthesised and may itself contain spaces
      // and parentheses, so the envelope is the pid, a space, and everything up to the last closing
      // parenthesis followed by a space. A record whose pid is not this entry's, or that lacks the
      // envelope, is not a record this check can read. The fields after it are, from there: state,
      // parent, process group, ... and, at index 17, the thread count (3, 4, 5 and 20 in proc(5)).
      const envelope = /^(\d+) \((.*)\) (.*)$/s.exec(stat.trimEnd())
      if (envelope === null || envelope[1] !== entry) return true
      const fields = envelope[3].trim().split(/\s+/)
      // A record that cannot be read in full says nothing about which group it is in or whether it
      // is dead, so it is never used to exclude a process.
      if (
        fields.length < 18 ||
        !/^[A-Za-z]$/.test(fields[0]) ||
        !/^\d+$/.test(fields[1]) ||
        !/^\d+$/.test(fields[2]) ||
        !/^\d+$/.test(fields[17])
      )
        return true
      if (Number(fields[2]) !== pgid) continue
      // A thread-group leader that has exited stays a zombie while its other threads run, and
      // `/proc` lists it as Z with a thread count above one. Only a lone zombie or dead task is gone.
      if ((fields[0] !== 'Z' && fields[0] !== 'X') || Number(fields[17]) !== 1) return true
    }
    return false
  })

export function processGroupHasLiveMember(pgid: number, procRoot = '/proc'): boolean {
  return runHostSync(processGroupHasLiveMemberEffect(pgid, procRoot))
}

export interface CaptureCommandOptions {
  cwd?: string
  env?: Readonly<Record<string, string | undefined>>
  signal?: AbortSignal
  timeoutMs?: number
  terminationGraceMs?: number
  reapTimeoutMs?: number
  processGroup?: boolean
}

/** One owned command: its process, what it wrote, and how it has ended so far. */
interface CommandRun {
  child: ChildProcessByStdio<null, Readable, Readable>
  stdout: string
  stderr: string
  error?: NodeJS.ErrnoException
  cancelled: boolean
  timedOut: boolean
  closed: boolean
  settled: boolean
  status: number | null
  signal: NodeJS.Signals | null
  notify: Set<() => void>
  onStdout: (chunk: string) => void
  onStderr: (chunk: string) => void
  onError: (error: NodeJS.ErrnoException) => void
  onClose: (status: number | null, signal: NodeJS.Signals | null) => void
}

/** Resumes once the command's process has closed its output and exited. */
function closed(run: CommandRun): Effect.Effect<void> {
  return Effect.callback((resume) => {
    if (run.closed) {
      resume(Effect.void)
      return
    }
    const done = () => resume(Effect.void)
    run.notify.add(done)
    return Effect.sync(() => {
      run.notify.delete(done)
    })
  })
}

/** Resumes once `signal` aborts; never when there is none. */
function aborted(signal: AbortSignal | undefined): Effect.Effect<void> {
  if (!signal) return Effect.never
  return Effect.callback((resume) => {
    if (signal.aborted) {
      resume(Effect.void)
      return
    }
    const done = () => resume(Effect.void)
    signal.addEventListener('abort', done, { once: true })
    return Effect.sync(() => signal.removeEventListener('abort', done))
  })
}

// Signals the command, or its whole owned process group, and keeps the first unexpected failure.
function signalOwnedProcess(
  state: CommandRun,
  processGroup: boolean,
  signalName: NodeJS.Signals
): void {
  try {
    if (processGroup && state.child.pid !== undefined) process.kill(-state.child.pid, signalName)
    else state.child.kill(signalName)
  } catch (killError) {
    if ((killError as NodeJS.ErrnoException).code !== 'ESRCH')
      state.error ??= killError as NodeJS.ErrnoException
  }
}

// Runs one command and captures its output without blocking the event loop, so
// signal handling and child cleanup keep running while the command is in flight.
// `processGroup` opts into an owned detached session for commands that may spawn
// plugins or other children; it stays off by default for unrelated callers.
// A spawn failure (for example a missing executable) succeeds with `error` set
// instead of failing, so the caller decides how to report it. Interrupting the
// effect kills the owned process before its scope closes.
export const captureCommandEffect = (
  command: string,
  args: readonly string[],
  {
    cwd,
    env,
    signal,
    timeoutMs,
    terminationGraceMs = 1_000,
    reapTimeoutMs = 2_000,
    processGroup = false,
  }: CaptureCommandOptions = {}
): Effect.Effect<CommandResult, HostOperationFailure> => {
  if (signal?.aborted)
    return Effect.succeed({
      status: null,
      signal: null,
      stdout: '',
      stderr: '',
      error: abortError(signal),
      cancelled: true,
      timedOut: false,
      reaped: true,
      groupExited: true,
    })

  return Effect.scoped(
    Effect.gen(function* () {
      const run = yield* Effect.acquireRelease(
        hostSync((): CommandRun => {
          const child = spawn(command, args, {
            cwd,
            // The callers pass a plain string map; Node's option type is the same shape with
            // per-key declarations the child environment does not need.
            env: env as NodeJS.ProcessEnv,
            detached: processGroup,
            stdio: ['ignore', 'pipe', 'pipe'],
          })
          const state: CommandRun = {
            child,
            stdout: '',
            stderr: '',
            cancelled: false,
            timedOut: false,
            closed: false,
            settled: false,
            status: null,
            signal: null,
            notify: new Set(),
            onStdout: (chunk) => void (state.stdout += chunk),
            onStderr: (chunk) => void (state.stderr += chunk),
            onError: (spawnError) => void (state.error = spawnError),
            onClose: (status, exitSignal) => {
              state.closed = true
              state.status = status
              state.signal = exitSignal
              for (const done of state.notify) done()
            },
          }
          child.stdout.setEncoding('utf8').on('data', state.onStdout)
          child.stderr.setEncoding('utf8').on('data', state.onStderr)
          child.once('error', state.onError)
          child.once('close', state.onClose)
          return state
        }),
        (state) =>
          Effect.sync(() => {
            // An interrupted command is not left running behind the scope that owned it.
            if (!state.settled) signalOwnedProcess(state, processGroup, 'SIGKILL')
            state.child.stdout.off('data', state.onStdout)
            state.child.stderr.off('data', state.onStderr)
            state.child.off('error', state.onError)
            state.child.off('close', state.onClose)
            state.notify.clear()
          })
      )
      const groupHasExited = (): boolean => {
        const pid = run.child.pid
        if (!processGroup || pid === undefined) return true
        try {
          process.kill(-pid, 0)
          return !processGroupHasLiveMember(pid)
        } catch (groupError) {
          const code = (groupError as NodeJS.ErrnoException).code
          if (code === 'ESRCH') return true
          if (code === 'EPERM') return false
          run.error ??= groupError as NodeJS.ErrnoException
          return false
        }
      }
      const result = (
        status: number | null,
        exitSignal: NodeJS.Signals | null,
        reaped: boolean,
        groupExited: boolean
      ): CommandResult => {
        run.settled = true
        return {
          status,
          signal: exitSignal,
          stdout: run.stdout,
          stderr: run.stderr,
          error: run.error,
          cancelled: run.cancelled,
          timedOut: run.timedOut,
          reaped,
          groupExited,
        }
      }

      // The command runs until it closes, the caller cancels it, or its deadline passes.
      const ended = yield* Effect.raceAllFirst([
        closed(run).pipe(Effect.as('close' as const)),
        aborted(signal).pipe(Effect.as('abort' as const)),
        timeoutMs === undefined
          ? Effect.never
          : Effect.sleep(timeoutMs).pipe(Effect.as('timeout' as const)),
      ])
      if (ended === 'close' && groupHasExited()) return result(run.status, run.signal, true, true)

      // Termination: the owned process is asked to stop, then killed after the grace period,
      // and only a closed process whose owned group is gone counts as reaped.
      const reason = ended === 'close' ? 'orphan' : ended
      if (reason === 'abort') {
        run.cancelled = true
        run.error ??= abortError(signal as AbortSignal) as NodeJS.ErrnoException
      } else if (reason === 'timeout') {
        run.timedOut = true
        run.error ??= new Error(`${command} ${args.join(' ')} timed out after ${timeoutMs}ms`)
      } else {
        run.error ??= new Error(`${command} exited with its owned process group still active`)
      }
      signalOwnedProcess(run, processGroup, 'SIGTERM')
      // A close during the grace period settles the command only when its group is gone too.
      const closedDuringGrace = run.closed
        ? Effect.never
        : closed(run).pipe(
            Effect.flatMap(() =>
              groupHasExited()
                ? Effect.succeed(result(run.status, run.signal, true, true))
                : Effect.never
            )
          )
      const settledEarly = yield* Effect.raceFirst(
        closedDuringGrace,
        Effect.sleep(terminationGraceMs).pipe(Effect.as(null))
      )
      if (settledEarly) return settledEarly

      signalOwnedProcess(run, processGroup, 'SIGKILL')
      const reapDeadline = Date.now() + reapTimeoutMs
      for (;;) {
        const groupExited = groupHasExited()
        if (run.closed && groupExited) return result(run.status, run.signal, true, true)
        if (Date.now() >= reapDeadline) {
          run.error = new Error(
            groupExited
              ? `${command} ${args.join(' ')} did not exit after SIGKILL`
              : `${command} ${args.join(' ')} process group remained after SIGKILL`
          )
          return result(run.status, run.signal ?? 'SIGKILL', run.closed, groupExited)
        }
        yield* Effect.raceFirst(run.closed ? Effect.never : closed(run), Effect.sleep(25))
      }
    })
  )
}

// Runs one command and captures its output without blocking the event loop, so
// signal handling and child cleanup keep running while the command is in flight.
// `processGroup` opts into an owned detached session for commands that may spawn
// plugins or other children; it stays off by default for unrelated callers.
// A spawn failure (for example a missing executable) resolves with `error` set
// instead of rejecting, so the caller decides how to report it.
export function captureCommand(
  command: string,
  args: readonly string[],
  options: CaptureCommandOptions = {}
): Promise<CommandResult> {
  return runHostEffect(captureCommandEffect(command, args, options))
}
