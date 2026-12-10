import { spawn } from 'node:child_process'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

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

const defaultSleep: Sleep = (milliseconds) =>
  new Promise<void>((resolve) => setTimeout(resolve, milliseconds))

export function isRegistryRateLimit(output: string): boolean {
  return registryRateLimitPattern.test(output)
}

function isRateLimitedResult(result: AttemptResult): boolean {
  return (
    result.status !== 0 && isRegistryRateLimit(`${result.stdout ?? ''}\n${result.stderr ?? ''}`)
  )
}

// `attempt` may be synchronous or return a promise of its result. The caller owns
// output: each attempt should echo its own stdout/stderr once it settles, so a
// rate-limited attempt stays visible in the log.
export async function runWithPullBackoff<Result extends AttemptResult>(
  attempt: () => Result | Promise<Result>,
  {
    delaysMs = defaultPullBackoffMs,
    sleep = defaultSleep,
    log = (message: string) => console.warn(message),
  }: { delaysMs?: readonly number[]; sleep?: Sleep; log?: Log } = {}
): Promise<Result> {
  for (let retry = 0; ; retry += 1) {
    const result = await attempt()
    if (!isRateLimitedResult(result) || retry >= delaysMs.length) return result
    const delayMs = delaysMs[retry]
    const attemptLabel = `retry ${retry + 1} of ${delaysMs.length}`
    log(`Container registry rate-limited an image pull; ${attemptLabel} in ${delayMs / 1000}s.`)
    await sleep(delayMs)
  }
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

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw abortError(signal)
}

function throwIfProcessIsStillRunning(result: AttemptResult): void {
  if (result.reaped === false || result.groupExited === false)
    throw result.error ?? new Error('Command process or its owned process group did not exit')
}

// compose.yml reads the image through ADEA_POSTGRES_IMAGE so a fallback registry can be selected
// per invocation; the default after `:-` is the canonical pinned reference.
export const composeImageVariable = 'ADEA_POSTGRES_IMAGE'

export function composePostgresImage(root: string): string {
  const source = readFileSync(join(root, 'compose.yml'), 'utf8')
  const match = source.match(/^\s*image:\s*\$\{ADEA_POSTGRES_IMAGE:-([^}\s]+)\}\s*$/m)
  if (!match)
    throw new Error(
      'compose.yml must define the postgres image as ${ADEA_POSTGRES_IMAGE:-<pinned reference>}'
    )
  return match[1]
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
export async function runWithPullFallback<Result extends AttemptResult>(
  attempt: FallbackAttempt<Result>,
  image: string,
  options: PullFallbackOptions<Result> = {}
): Promise<Result> {
  const {
    delaysMs = defaultPullBackoffMs,
    sleep = defaultSleep,
    log = (message: string) => console.warn(message),
    signal,
  } = options
  const pull: Pull =
    options.pull ??
    ((reference) => captureCommand('docker', ['pull', '--quiet', reference], { signal }))
  const fallbacks = fallbackImages(image)
  for (let retry = 0; ; retry += 1) {
    throwIfAborted(signal)
    let result = await attempt(undefined)
    throwIfAborted(signal)
    throwIfProcessIsStillRunning(result)
    if (!isRateLimitedResult(result)) return result
    for (const fallback of fallbacks) {
      throwIfAborted(signal)
      log(`Container registry rate-limited an image pull; trying ${fallback}.`)
      const pulled = await pull(fallback)
      throwIfAborted(signal)
      throwIfProcessIsStillRunning(pulled)
      if (pulled.status !== 0) {
        const reason =
          `${pulled.stderr ?? ''}`.trim() || pulled.error?.message || `exit ${pulled.status}`
        log(`Pulling ${fallback} failed: ${reason}`)
        continue
      }
      result = await attempt(fallback)
      throwIfAborted(signal)
      throwIfProcessIsStillRunning(result)
      if (result.status === 0) return result
      log(`Running with ${fallback} failed (exit ${result.status}); trying the next registry.`)
    }
    if (retry >= delaysMs.length) return result
    const delayMs = delaysMs[retry]
    log(
      `Container registries rate-limited an image pull; retry ${retry + 1} of ${delaysMs.length} in ${delayMs / 1000}s.`
    )
    await sleep(delayMs)
    throwIfAborted(signal)
  }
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
export async function ensureImage(
  image: string,
  options: EnsureImageOptions = {}
): Promise<EnsuredImage> {
  const inspect =
    options.inspect ??
    ((reference: string) => captureCommand('docker', ['image', 'inspect', reference]))
  const pull: Pull =
    options.pull ?? ((reference) => captureCommand('docker', ['pull', '--quiet', reference]))
  if ((await inspect(image)).status === 0) {
    return { result: { status: 0, stdout: '', stderr: '' }, image }
  }
  const echo = options.log ?? ((message: string) => console.warn(message))
  let used = image
  const result = await runWithPullFallback(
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
}

// Whether any process of group `pgid` can still run. `kill(-pgid, 0)` succeeds for a zombie, a
// killed process whose parent has not collected it yet. A killed group's orphans are collected by
// the container's init, which can take longer than the reap window, so a group that holds only
// zombies is gone for every purpose that matters here: none of its members can execute or hold a
// side effect. That holds only when the zombie is the whole task: a leader that exited while other
// threads run is a zombie with a thread count above one, and the group is live. Only Linux's
// `/proc` can tell a zombie from a running member; anywhere else, when `/proc` cannot be read, or
// when a record cannot be read in full, a group that `kill` still sees is reported as live.
export function processGroupHasLiveMember(pgid: number, procRoot = '/proc'): boolean {
  if (process.platform !== 'linux' && procRoot === '/proc') return true
  let entries: string[]
  try {
    entries = readdirSync(procRoot)
  } catch {
    return true
  }
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue
    let stat: string
    try {
      stat = readFileSync(join(procRoot, entry, 'stat'), 'utf8')
    } catch (readError) {
      // The process ended between the listing and the read.
      const code = (readError as NodeJS.ErrnoException).code
      if (code === 'ENOENT' || code === 'ESRCH') continue
      return true
    }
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

// Runs one command and captures its output without blocking the event loop, so
// signal handling and child cleanup keep running while the command is in flight.
// `processGroup` opts into an owned detached session for commands that may spawn
// plugins or other children; it stays off by default for unrelated callers.
// A spawn failure (for example a missing executable) resolves with `error` set
// instead of rejecting, so the caller decides how to report it.
export function captureCommand(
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
): Promise<CommandResult> {
  if (signal?.aborted)
    return Promise.resolve({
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

  return new Promise((resolve) => {
    let stdout = ''
    let stderr = ''
    let error: NodeJS.ErrnoException | undefined
    let cancelled = false
    let timedOut = false
    let closed = false
    let settled = false
    let terminationStarted = false
    let childStatus: number | null = null
    let childSignal: NodeJS.Signals | null = null
    let reapDeadline: number | undefined
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined
    let terminationTimer: ReturnType<typeof setTimeout> | undefined
    let reapTimer: ReturnType<typeof setTimeout> | undefined

    const child = spawn(command, args, {
      cwd,
      // The callers pass a plain string map; Node's option type is the same shape with
      // per-key declarations the child environment does not need.
      env: env as NodeJS.ProcessEnv,
      detached: processGroup,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const groupHasExited = (): boolean => {
      if (!processGroup || child.pid === undefined) return true
      try {
        process.kill(-child.pid, 0)
        return !processGroupHasLiveMember(child.pid)
      } catch (groupError) {
        const code = (groupError as NodeJS.ErrnoException).code
        if (code === 'ESRCH') return true
        if (code === 'EPERM') return false
        error ??= groupError as NodeJS.ErrnoException
        return false
      }
    }
    const finish = (
      status: number | null,
      exitSignal: NodeJS.Signals | null,
      reaped: boolean,
      groupExited: boolean
    ): void => {
      if (settled) return
      settled = true
      clearTimeout(timeoutTimer)
      clearTimeout(terminationTimer)
      clearTimeout(reapTimer)
      signal?.removeEventListener('abort', onAbort)
      resolve({
        status,
        signal: exitSignal,
        stdout,
        stderr,
        error,
        cancelled,
        timedOut,
        reaped,
        groupExited,
      })
    }
    const checkReaped = (): void => {
      if (settled) return
      const groupExited = groupHasExited()
      if (closed && groupExited) {
        finish(childStatus, childSignal, true, true)
        return
      }
      if (reapDeadline !== undefined && Date.now() >= reapDeadline) {
        error = new Error(
          groupExited
            ? `${command} ${args.join(' ')} did not exit after SIGKILL`
            : `${command} ${args.join(' ')} process group remained after SIGKILL`
        )
        finish(childStatus, childSignal ?? 'SIGKILL', closed, groupExited)
        return
      }
      reapTimer = setTimeout(checkReaped, 25)
    }
    const signalOwnedProcess = (signalName: NodeJS.Signals): void => {
      try {
        if (processGroup && child.pid !== undefined) process.kill(-child.pid, signalName)
        else child.kill(signalName)
      } catch (killError) {
        if ((killError as NodeJS.ErrnoException).code !== 'ESRCH')
          error ??= killError as NodeJS.ErrnoException
      }
    }
    const terminate = (reason: 'abort' | 'timeout' | 'orphan'): void => {
      if (settled || terminationStarted) return
      terminationStarted = true
      if (reason === 'abort') {
        cancelled = true
        error ??= abortError(signal as AbortSignal) as NodeJS.ErrnoException
      } else if (reason === 'timeout') {
        timedOut = true
        error ??= new Error(`${command} ${args.join(' ')} timed out after ${timeoutMs}ms`)
      } else {
        error ??= new Error(`${command} exited with its owned process group still active`)
      }
      signalOwnedProcess('SIGTERM')
      terminationTimer = setTimeout(() => {
        if (settled) return
        signalOwnedProcess('SIGKILL')
        reapDeadline = Date.now() + reapTimeoutMs
        checkReaped()
      }, terminationGraceMs)
    }
    const onAbort = (): void => terminate('abort')

    child.stdout.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk))
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk))
    child.once('error', (spawnError) => (error = spawnError))
    child.once('close', (status, exitSignal) => {
      closed = true
      childStatus = status
      childSignal = exitSignal
      const groupExited = groupHasExited()
      if (groupExited) finish(status, exitSignal, true, true)
      else if (terminationStarted && reapDeadline !== undefined) checkReaped()
      else terminate('orphan')
    })

    signal?.addEventListener('abort', onAbort, { once: true })
    if (signal?.aborted) onAbort()
    if (timeoutMs !== undefined) timeoutTimer = setTimeout(() => terminate('timeout'), timeoutMs)
  })
}
