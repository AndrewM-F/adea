// The owned-resource teardown of the disposable PostgreSQL volume proof.
//
// It is deliberately separate from the proof body so it can be exercised
// without a Docker daemon: the command runner is injected, and every outcome
// is aggregated. One failed removal never hides the others, a removal that
// cannot be confirmed never counts as absent, and a failed teardown never
// leaves the proof green.
//
// The teardown is scoped to the resources the proof created. It never prunes,
// never removes every container, and never names a resource it did not track.

import { Effect } from 'effect'

import { HostOperationFailure, hostSync, runHostSync } from '../tooling/host-effect.ts'

/** The outcome of reading one resource's state. */
export const RESOURCE_STATE = Object.freeze({
  present: 'present',
  absent: 'absent',
  unknown: 'unknown',
} as const)

/** The state of one owned resource: its own three answers, and never a fourth. */
export type ResourceState = (typeof RESOURCE_STATE)[keyof typeof RESOURCE_STATE]

/** What one bounded command run reported. */
export interface BoundedResult {
  status: number
  stdout: string
  stderr: string
  timedOut: boolean
}

/** The part of a spawned command's result the teardown reads. */
export interface SpawnedResult {
  status: number | null
  stdout?: string
  stderr?: string
  signal?: string | null
  error?: { code?: string; message?: string; name?: string } | null
}

/** Runs one command and reports what it produced. */
export type SpawnSyncLike = (
  command: string,
  args: string[],
  options: {
    encoding: 'utf8'
    // A killed child's signal is one Node names; anything wider does not name one, and node's own
    // `spawnSync` will not take it.
    killSignal: NodeJS.Signals
    stdio: ('ignore' | 'pipe' | 'inherit')[]
    timeout: number
  }
) => SpawnedResult

/** A container Docker reports as absent. */
const ABSENT_CONTAINER = /no such (object|container)/iu

/** A volume Docker reports as absent. */
const ABSENT_VOLUME = /no such volume/iu

/**
 * Runs one command with a bounded lifetime.
 *
 * A child that outlives its bound is killed, and the result says so, so a
 * hung Docker call can never be mistaken for a completed one.
 */
function runBoundedEffect(
  command: string,
  args: readonly string[],
  {
    spawnSync,
    timeoutMs = 120_000,
    killSignal = 'SIGKILL',
  }: {
    spawnSync?: SpawnSyncLike
    timeoutMs?: number
    killSignal?: NodeJS.Signals
  } = {}
): Effect.Effect<BoundedResult, HostOperationFailure> {
  return Effect.gen(function* () {
    if (typeof spawnSync !== 'function') {
      return yield* Effect.fail(
        new HostOperationFailure(new Error('the bounded runner needs a spawn implementation'))
      )
    }
    const result = yield* hostSync(() =>
      spawnSync(command, [...args], {
        encoding: 'utf8',
        killSignal,
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: timeoutMs,
      })
    )
    const error = result?.error
    return {
      status: result?.status ?? 1,
      stdout: result?.stdout ?? '',
      stderr: result?.stderr ?? (error ? (error.message ?? '') : ''),
      timedOut: error?.code === 'ETIMEDOUT' || result?.signal === killSignal,
    }
  })
}

export function runBounded(
  command: string,
  args: readonly string[],
  options: {
    spawnSync?: SpawnSyncLike
    timeoutMs?: number
    killSignal?: NodeJS.Signals
  } = {}
): BoundedResult {
  return runHostSync(runBoundedEffect(command, args, options))
}

/**
 * Reads one resource's state.
 *
 * A confirmed not-found is a state; a failed read is not. A Docker call that
 * could not reach the daemon, or answered something else, leaves the state
 * unknown, and an unknown state is never treated as absent.
 */
export function classifyResource(result: BoundedResult, absentPattern: RegExp): ResourceState {
  if (result.status === 0) return RESOURCE_STATE.present
  if (absentPattern.test(result.stderr ?? '')) return RESOURCE_STATE.absent
  return RESOURCE_STATE.unknown
}

/** Runs one Docker command and reports what it produced. */
export type DockerRunner = (args: readonly string[]) => BoundedResult

/** The argv that removes one owned container. */
export type ContainerRemovalCommand = (name: string) => readonly string[]

function classifyContainerEffect(
  run: DockerRunner,
  name: string
): Effect.Effect<ResourceState, HostOperationFailure> {
  return hostSync(() => run(['inspect', name])).pipe(
    Effect.map((result) => classifyResource(result, ABSENT_CONTAINER))
  )
}

function classifyVolumeEffect(
  run: DockerRunner,
  name: string
): Effect.Effect<ResourceState, HostOperationFailure> {
  return hostSync(() => run(['volume', 'inspect', name])).pipe(
    Effect.map((result) => classifyResource(result, ABSENT_VOLUME))
  )
}

/** The state of one owned container. */
export function classifyContainer(run: DockerRunner, name: string): ResourceState {
  return runHostSync(classifyContainerEffect(run, name))
}

/** The state of one owned volume. */
export function classifyVolume(run: DockerRunner, name: string): ResourceState {
  return runHostSync(classifyVolumeEffect(run, name))
}

/** What one teardown did, and what it could not prove. */
export interface CleanupOutcome {
  absent: string[]
  errors: string[]
  remaining: string[]
  removed: string[]
}

/**
 * Removes every owned resource and proves that it is gone.
 *
 * Every owned container and every owned volume is attempted, even when an
 * earlier attempt failed, so one failure cannot strand the rest. The volume
 * names are the ones tracked before anything was deleted, so a container that
 * is already gone does not take its volume's identity with it.
 *
 * The result carries the failures rather than throwing, so the caller can
 * decide how to report them; an empty `errors` list means every owned
 * resource was confirmed absent afterwards.
 */
function cleanupOwnedResourcesEffect({
  containers = [],
  volumes = [],
  removeContainer,
  run,
}: {
  containers?: readonly string[]
  volumes?: readonly string[]
  removeContainer: ContainerRemovalCommand
  run: DockerRunner
}): Effect.Effect<CleanupOutcome, HostOperationFailure> {
  return Effect.gen(function* () {
    const errors: string[] = []
    const removed: string[] = []
    const absent: string[] = []

    for (const name of containers) {
      const state = yield* classifyContainerEffect(run, name)
      if (state === RESOURCE_STATE.absent) {
        absent.push(name)
        continue
      }
      if (state === RESOURCE_STATE.unknown) {
        // The state could not be read. The container may still be there, and
        // removing it is the only way to take its anonymous volume with it, so
        // the attempt still runs.
        errors.push(`the state of the owned container ${name} could not be read`)
      }
      const result = yield* hostSync(() => run(removeContainer(name)))
      if (result.timedOut) {
        errors.push(`removing the owned container ${name} timed out`)
        continue
      }
      if (result.status !== 0) {
        errors.push(`removing the owned container ${name} failed with exit code ${result.status}`)
        continue
      }
      removed.push(name)
    }

    for (const volume of volumes) {
      const state = yield* classifyVolumeEffect(run, volume)
      if (state === RESOURCE_STATE.absent) {
        absent.push(volume)
        continue
      }
      if (state === RESOURCE_STATE.unknown) {
        // The state could not be read, and the volume may still be there.
        errors.push(`the state of the owned volume ${volume} could not be read`)
      }
      const result = yield* hostSync(() => run(['volume', 'rm', volume]))
      if (result.timedOut) {
        errors.push(`removing the owned volume ${volume} timed out`)
        continue
      }
      if (result.status !== 0) {
        errors.push(`removing the owned volume ${volume} failed with exit code ${result.status}`)
        continue
      }
      removed.push(volume)
    }

    // The teardown is only complete when every owned resource is confirmed gone.
    const remaining: string[] = []
    for (const name of containers) {
      if ((yield* classifyContainerEffect(run, name)) !== RESOURCE_STATE.absent)
        remaining.push(name)
    }
    for (const volume of volumes) {
      if ((yield* classifyVolumeEffect(run, volume)) !== RESOURCE_STATE.absent)
        remaining.push(volume)
    }
    if (remaining.length > 0) {
      errors.push(`owned resources are still present: ${remaining.join(', ')}`)
    }

    return { absent, errors, remaining, removed }
  })
}

export function cleanupOwnedResources(options: {
  containers?: readonly string[]
  volumes?: readonly string[]
  removeContainer: ContainerRemovalCommand
  run: DockerRunner
}): CleanupOutcome {
  return runHostSync(cleanupOwnedResourcesEffect(options))
}
