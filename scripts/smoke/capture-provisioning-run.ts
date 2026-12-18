// The lifecycle of the real-Docker capture provisioning smoke test: one sentinel container, one helper child, a
// SIGTERM, and the cleanup that goes with them. The sentinel name is fixed before the first side effect, and the
// cleanup scope covers every path after that, including a refused or partial sentinel start and a failed spawn.
// The child and the helper's instance are optional until they exist. Cleanup touches only the sentinel, the child
// this module spawned, and the instance that child named. Both removals are attempted even when an earlier step
// fails, and every failure is kept in the error that is thrown. Every wait is bounded.
//
// Docker and the child are injectable, so the failure paths run without Docker in the unit lane.
import { spawnSync, type SpawnSyncReturns } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { Effect, Result } from 'effect'

import { HostOperationFailure, hostSync, runHostEffect } from '../tooling/host-effect.ts'
import { startFromCaptureImage } from './capture-provisioning.ts'

/** Every wait the lifecycle is bounded by, in milliseconds. */
export interface SmokeBounds {
  readonly dockerCommandMs: number
  readonly startSentinelMs: number
  readonly ownedMs: number
  readonly readyMs: number
  readonly stopAfterTermMs: number
  readonly stopAfterKillMs: number
  readonly removeMs: number
}

export const smokeBounds: SmokeBounds = Object.freeze({
  dockerCommandMs: 60_000,
  startSentinelMs: 180_000,
  ownedMs: 60_000,
  readyMs: 200_000,
  stopAfterTermMs: 60_000,
  stopAfterKillMs: 30_000,
  removeMs: 60_000,
})

/** What one Docker command reported: the spawn result fields the lifecycle reads. */
export interface DockerResult {
  readonly error?: Error
  readonly signal?: string | number | null
  readonly status: number | null
  readonly stderr: string
  readonly stdout: string
}

/** Runs one Docker command; the test lane injects a fake that answers without Docker. */
export type DockerRunner = (args: string[], timeoutMs: number) => DockerResult

/** The helper child the lifecycle drives: the subprocess fields it reads. */
export interface HelperChild {
  readonly exitCode: number | null
  readonly signalCode: string | number | null
  readonly exited: Promise<number>
  readonly stdout: ReadableStream<Uint8Array>
  kill(signal?: string | number): void
}

/** Starts the helper child; the test lane injects a fake process. */
export type SpawnHelperChild = (childPath: string) => HelperChild

/** What one volume inspection answered: present, confirmed gone, or untrustworthy. */
type VolumeInspection =
  | { readonly state: 'present' }
  | { readonly state: 'absent' }
  | { readonly state: 'unreadable'; readonly reason: string }

/** What the lifecycle observed: the names it chose, and what each step found. */
export interface OwnedSmokeObservation {
  sentinel: string
  owned?: string
  ownedVolumes: string[]
  sentinelVolumes: string[]
  pendingVolumes: string[]
  running?: boolean
  signal?: string | number | null
  removed?: boolean
  ownedVolumeRemoved?: boolean
  sentinelVolumeKept?: boolean
  sentinelRunning?: boolean
}

/** The lifecycle's injections: every side effect a test replaces, and the bounds it waits within. */
export interface OwnedSmokeOptions {
  readonly childPath?: string
  readonly docker?: DockerRunner
  readonly spawnChild?: SpawnHelperChild
  readonly bounds?: SmokeBounds
}

// The helper names its instance with a fixed prefix and twelve hex digits. A line counts only when it matches whole,
// so a name is never read from part of a line.
const ownedLine = /^OWNED (adea-capture-prov-[0-9a-f]{12})$/
const readyLine = /^READY (adea-capture-prov-[0-9a-f]{12}) 1$/

// The default Docker command. It is killed with SIGKILL on timeout, so the bound holds only if the killed client exits.
export function dockerCommand(args: string[], timeoutMs: number): DockerResult {
  return spawnSync('docker', args, {
    encoding: 'utf8',
    killSignal: 'SIGKILL',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: timeoutMs,
  })
}

// The default child. Its stderr is inherited, so its failures appear in the run output.
function spawnHelperChild(childPath: string): HelperChild {
  return Bun.spawn([process.execPath, childPath], { stderr: 'inherit', stdout: 'pipe' })
}

/** The error an operation failed with, as the host boundary keeps it. */
const failWith = (error: unknown) => Effect.fail(new HostOperationFailure(error))

// A promise the lifecycle waits on without owning: an interrupted wait leaves it running, as a lost
// race does, so a child that never answers cannot hold the bound open.
function settled<Value>(work: () => Promise<Value>): Effect.Effect<Value, HostOperationFailure> {
  return Effect.callback<Value, HostOperationFailure>((resume) => {
    let pending: Promise<Value>
    try {
      pending = work()
    } catch (error) {
      return resume(failWith(error))
    }
    pending.then(
      (value) => resume(Effect.succeed(value)),
      (error) => resume(failWith(error))
    )
  })
}

// Fails when the work outlives its bound. The timer is cleared either way, so a finished wait keeps nothing alive.
function within<Value>(
  work: Effect.Effect<Value, HostOperationFailure>,
  ms: number,
  what: string
): Effect.Effect<Value, HostOperationFailure> {
  return work.pipe(
    Effect.timeoutOrElse({
      duration: ms,
      orElse: () => failWith(new Error(`${what} did not finish within ${ms} ms`)),
    })
  )
}

// Reads one child's stdout as complete lines. A line is complete only once its newline has arrived, so a name split
// across chunks is never matched in part. The text after the last newline waits for the next chunk.
function lineReader(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  let fragment = ''
  const lines: string[] = []
  return async (label: string, pattern: RegExp): Promise<RegExpMatchArray> => {
    for (;;) {
      const index = lines.findIndex((line) => pattern.test(line))
      if (index !== -1) {
        const consumed = lines.splice(0, index + 1)
        // The line was selected by `pattern.test`, and neither pattern is global, so the match is
        // there; the reader would otherwise have to report a second failure mode.
        return consumed[index].match(pattern) as RegExpMatchArray
      }
      const { value, done } = await reader.read()
      if (done) {
        throw new Error(
          `the helper child ended before ${label}: ${[...lines, fragment].join('\n')}`
        )
      }
      fragment += decoder.decode(value, { stream: true })
      const parts = fragment.split('\n')
      fragment = parts.pop() ?? ''
      lines.push(...parts)
    }
  }
}

// Stops the child this module spawned, and nothing else. SIGTERM lets the helper remove its own instance. A child
// that has not exited within the bound is killed with SIGKILL, and that is a failure, because the helper cannot
// remove its instance after SIGKILL. The wait after SIGKILL is bounded too.
function stopChild(
  child: HelperChild,
  bounds: SmokeBounds
): Effect.Effect<void, HostOperationFailure> {
  return Effect.gen(function* () {
    if (child.exitCode !== null || child.signalCode !== null) return
    yield* hostSync(() => child.kill('SIGTERM'))
    const term = yield* Effect.result(
      within(
        settled(() => child.exited),
        bounds.stopAfterTermMs,
        'the helper child after SIGTERM'
      )
    )
    if (Result.isSuccess(term)) return
    const termError = term.failure.original
    yield* hostSync(() => child.kill('SIGKILL'))
    const kill = yield* Effect.result(
      within(
        settled(() => child.exited),
        bounds.stopAfterKillMs,
        'the helper child after SIGKILL'
      )
    )
    if (Result.isFailure(kill)) {
      const killError = kill.failure.original
      return yield* failWith(
        new AggregateError(
          [termError, killError],
          'the helper child did not exit, even after SIGKILL',
          { cause: killError }
        )
      )
    }
    return yield* failWith(
      new Error(`${(termError as Error).message}; the child was killed with SIGKILL`, {
        cause: termError,
      })
    )
  })
}

// Docker's answer for a container that does not exist, naming that container. Only this answer proves absence. Any
// other failure, including a nonzero exit without this message, is an error.
function absentAnswer(result: DockerResult, _name: string): boolean {
  // Docker's own answer for a name that is not there, in either spelling it uses.
  return result.status !== 0 && /no such (object|container)/iu.test(result.stderr)
}

// What a Docker command that did not succeed reported.
function failureText(result: DockerResult): string {
  return (
    result.stderr.trim() ||
    (result.signal ? `ended by ${result.signal}` : `exit code ${result.status}`)
  )
}

// Runs the lifecycle and returns what it observed. It fails with the failure when the run fails, and with the
// failure together with every cleanup error when cleanup fails too.
export const runOwnedSmokeEffect = ({
  childPath,
  docker = dockerCommand,
  spawnChild = spawnHelperChild,
  bounds = smokeBounds,
}: OwnedSmokeOptions = {}): Effect.Effect<OwnedSmokeObservation, HostOperationFailure> => {
  // Inspection finds the container present, finds it absent, or fails. Only Docker's absent-container answer for this
  // name counts as absent. Every other failure throws, so a failing Docker can never pass for a removed container.
  const inspect = (name: string, format?: string): { present: boolean; stdout: string } => {
    const args = format === undefined ? [name] : ['--format', format, name]
    const result = docker(['container', 'inspect', ...args], bounds.dockerCommandMs)
    if (result.error) throw new Error(`inspecting ${name} failed: ${result.error.message}`)
    if (result.status === 0) return { present: true, stdout: result.stdout }
    if (absentAnswer(result, name)) return { present: false, stdout: '' }
    throw new Error(`inspecting ${name} failed: ${failureText(result)}`)
  }
  const isRunning = (name: string): boolean => {
    const state = inspect(name, '{{.State.Running}}')
    return state.present && state.stdout.trim() === 'true'
  }
  const exists = (name: string): boolean => inspect(name).present
  // The volumes Docker created for one container. The pinned image declares its data directory as a volume, so
  // every container carries one anonymous volume. They are read from that container's own mounts, so a container
  // that is already gone contributes nothing and takes no volume's identity with it.
  //
  // An inspection that cannot be trusted is a failure, never an empty list: a container whose volumes could not
  // be read has unknown volumes, and unknown volumes are never removed on a guess.
  const containerVolumes = (name: string): string[] => {
    const result = docker(
      ['container', 'inspect', '--format', '{{json .Mounts}}', name],
      bounds.dockerCommandMs
    )
    if (result.error)
      throw new Error(`inspecting the volumes of ${name} failed: ${result.error.message}`)
    if (result.status !== 0) {
      // Only Docker's own answer for this name proves that the container is gone.
      if (absentAnswer(result, name)) return []
      throw new Error(`inspecting the volumes of ${name} failed: ${failureText(result)}`)
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(result.stdout)
    } catch {
      throw new Error(`inspecting the volumes of ${name} failed: the answer was unreadable`)
    }
    if (!Array.isArray(parsed))
      throw new Error(`inspecting the volumes of ${name} failed: the answer was unreadable`)
    return parsed.flatMap((mount: unknown) => {
      if (typeof mount !== 'object' || mount === null) return []
      const entry = mount as { Type?: unknown; Name?: unknown }
      return entry.Type === 'volume' && typeof entry.Name === 'string' && entry.Name
        ? [entry.Name]
        : []
    })
  }
  // What a volume inspection answered: the volume is there, Docker confirmed it
  // is gone, or the answer could not be trusted. Only the second is an absence.
  const inspectVolume = (volume: string): VolumeInspection => {
    const result = docker(['volume', 'inspect', volume], bounds.dockerCommandMs)
    if (result.error) return { state: 'unreadable', reason: result.error.message }
    if (result.status === 0) return { state: 'present' }
    if (/no such volume/iu.test(result.stderr)) return { state: 'absent' }
    return { state: 'unreadable', reason: failureText(result) }
  }
  // Whether every tracked volume is confirmed gone. An inspection that could not
  // be trusted fails the run: an unknown volume is never an absent one.
  const volumesConfirmedGone = (volumes: readonly string[]): boolean => {
    const failures: Error[] = []
    let gone = true
    for (const volume of volumes) {
      const inspection = inspectVolume(volume)
      if (inspection.state === 'absent') continue
      if (inspection.state === 'present') {
        gone = false
        continue
      }
      failures.push(new Error(`inspecting the volume ${volume} failed: ${inspection.reason}`))
    }
    if (failures.length > 0) throw failures[0]
    return gone
  }
  // Whether every tracked volume is confirmed still there. An inspection that
  // could not be trusted fails the run, the same way.
  const volumesConfirmedPresent = (volumes: readonly string[]): boolean => {
    const failures: Error[] = []
    let present = true
    for (const volume of volumes) {
      const inspection = inspectVolume(volume)
      if (inspection.state === 'present') continue
      if (inspection.state === 'absent') {
        present = false
        continue
      }
      failures.push(new Error(`inspecting the volume ${volume} failed: ${inspection.reason}`))
    }
    if (failures.length > 0) throw failures[0]
    return present
  }
  // Removes one volume this lifecycle owns, by its exact name. A volume Docker already removed is gone.
  const removeVolume = (volume: string): void => {
    const result = docker(['volume', 'rm', volume], bounds.removeMs)
    if (result.error)
      throw new Error(`removing the volume ${volume} failed: ${result.error.message}`)
    if (result.status === 0) return
    if (/no such volume/iu.test(result.stderr)) return
    throw new Error(`removing the volume ${volume} failed: ${failureText(result)}`)
  }
  const removeNamed = (name: string): void => {
    const result = docker(['rm', '-f', name], bounds.removeMs)
    if (result.error) throw new Error(`removing ${name} failed: ${result.error.message}`)
    if (result.status === 0 || absentAnswer(result, name)) return
    throw new Error(`removing ${name} failed: ${failureText(result)}`)
  }
  return Effect.gen(function* () {
    const sentinel = `adea-capture-prov-${randomBytes(6).toString('hex')}`
    const observed: OwnedSmokeObservation = {
      sentinel,
      ownedVolumes: [],
      sentinelVolumes: [],
      pendingVolumes: [],
    }
    const cleanupErrors: unknown[] = []
    let child: HelperChild | undefined
    let childStopAttempted = false
    let ownedName: string | undefined
    let failure: unknown

    // Recovers the volumes of one container before anything removes it.
    //
    // A container that is not there contributes nothing, and a known identity is
    // never replaced by an empty list. An inspection that cannot be trusted is a
    // failure: an unknown volume is never an absent one.
    const recoverVolumes = (name: string, known: string[]): void => {
      try {
        const volumes = containerVolumes(name)
        if (volumes.length > 0) known.push(...volumes.filter((volume) => !known.includes(volume)))
      } catch (error) {
        cleanupErrors.push(error)
      }
    }
    const startSentinel = Effect.gen(function* () {
      // The sentinel pulls the same pinned image as the helper, so it takes the same registry fallback.
      const result = yield* hostSync(() =>
        startFromCaptureImage(
          // The injected runner answers the fields the lifecycle reads; a spawn result carries them
          // too, so the image fallback can read it as one.
          (image: string, remainingMs: number) =>
            docker(
              ['run', '-d', '--name', sentinel, '--entrypoint', 'sleep', image, '600'],
              Math.max(1, Math.min(bounds.startSentinelMs, remainingMs))
            ) as SpawnSyncReturns<string>,
          { budgetMs: bounds.startSentinelMs }
        )
      )
      if (result.error)
        return yield* failWith(
          new Error(`starting the sentinel container failed: ${result.error.message}`)
        )
      if (result.status !== 0) {
        // A start that fails after the container was created leaves that container and its
        // volume behind, so the provenance is recovered before the cleanup removes it.
        recoverVolumes(sentinel, observed.sentinelVolumes)
        return yield* failWith(
          new Error(`starting the sentinel container failed: ${failureText(result)}`)
        )
      }
      // The sentinel's own volumes are captured the moment it exists, so an early failure in the child
      // still leaves the cleanup with the identity it has to remove.
      observed.sentinelVolumes = yield* hostSync(() => containerVolumes(sentinel))
    })

    const lifecycle = Effect.gen(function* () {
      yield* startSentinel
      const started = yield* hostSync(() => spawnChild(childPath as string))
      child = started
      const lines = lineReader(started.stdout)
      const owned = (yield* within(
        settled(() => lines('OWNED', ownedLine)),
        bounds.ownedMs,
        'the helper child naming its instance'
      ))[1]
      ownedName = owned
      observed.owned = owned
      const ready = (yield* within(
        settled(() => lines('READY', readyLine)),
        bounds.readyMs,
        'the helper child becoming ready'
      ))[1]
      if (ready !== owned)
        return yield* failWith(
          new Error(`the helper child named ${owned} and then reported ${ready}`)
        )
      observed.running = yield* hostSync(() => isRunning(owned))
      // The owned container's volumes are read while it still exists, so its identity is known before
      // anything stops or removes it.
      observed.ownedVolumes = yield* hostSync(() => containerVolumes(owned))
      childStopAttempted = true
      yield* stopChild(started, bounds)
      observed.signal = started.signalCode
      observed.removed = !(yield* hostSync(() => exists(owned)))
      // The helper took its own container's anonymous volume with it, and left the sentinel's volume alone.
      observed.ownedVolumeRemoved = yield* hostSync(() =>
        volumesConfirmedGone(observed.ownedVolumes)
      )
      observed.sentinelVolumeKept = yield* hostSync(() =>
        volumesConfirmedPresent(observed.sentinelVolumes)
      )
      observed.sentinelRunning = yield* hostSync(() => isRunning(sentinel))
    })

    const outcome = yield* Effect.result(lifecycle)
    if (Result.isFailure(outcome)) failure = outcome.failure.original
    // The cleanup below runs on every path, and each of its failures is kept.
    // The owned container's volumes are recovered before the child is stopped, because the
    // child removes its own instance on SIGTERM and the identity would be lost with it.
    if (ownedName !== undefined) recoverVolumes(ownedName, observed.ownedVolumes)
    // The sentinel's volumes are recovered before the sentinel is removed, the same way.
    recoverVolumes(sentinel, observed.sentinelVolumes)
    // The child goes first, so the helper can remove its own instance on SIGTERM. Then both removals run, even
    // when an earlier step failed, and each failure is kept.
    if (child !== undefined && !childStopAttempted) {
      const stopped = yield* Effect.result(stopChild(child, bounds))
      if (Result.isFailure(stopped)) cleanupErrors.push(stopped.failure.original)
    }
    if (ownedName !== undefined) {
      // The owned container's volumes were recovered before the child was stopped, so the
      // identity it owned is known here even when the child removed it.
      const owned = ownedName
      const removed = yield* Effect.result(hostSync(() => removeNamed(owned)))
      if (Result.isFailure(removed)) cleanupErrors.push(removed.failure.original)
    }
    const removedSentinel = yield* Effect.result(hostSync(() => removeNamed(sentinel)))
    if (Result.isFailure(removedSentinel)) cleanupErrors.push(removedSentinel.failure.original)
    // The volumes of both containers are this lifecycle's own, so it removes them by the identity it tracked.
    const volumes = [
      ...new Set([...(observed.ownedVolumes ?? []), ...(observed.sentinelVolumes ?? [])]),
    ]
    for (const volume of volumes) {
      const removed = yield* Effect.result(hostSync(() => removeVolume(volume)))
      if (Result.isFailure(removed)) {
        cleanupErrors.push(removed.failure.original)
        // The identity is retained, so a later attempt takes it.
        observed.pendingVolumes.push(volume)
      }
    }
    // A volume that could not be removed is retried once, and it stays pending when it still fails.
    const stillPending: string[] = []
    for (const volume of observed.pendingVolumes) {
      const removed = yield* Effect.result(hostSync(() => removeVolume(volume)))
      if (Result.isFailure(removed)) {
        cleanupErrors.push(removed.failure.original)
        stillPending.push(volume)
      }
    }
    observed.pendingVolumes = stillPending

    if (failure === undefined && cleanupErrors.length === 0) return observed
    if (cleanupErrors.length === 0) return yield* failWith(failure)
    if (failure === undefined)
      return yield* failWith(
        new AggregateError(cleanupErrors, 'capture provisioning smoke cleanup failed')
      )
    return yield* failWith(
      new AggregateError(
        [failure, ...cleanupErrors],
        'capture provisioning smoke failed, and its cleanup failed too'
      )
    )
  })
}

// Runs the lifecycle and returns what it observed. It throws the failure when the run fails, and throws the failure
// together with every cleanup error when cleanup fails too.
export function runOwnedSmoke(options: OwnedSmokeOptions = {}): Promise<OwnedSmokeObservation> {
  return runHostEffect(runOwnedSmokeEffect(options))
}
