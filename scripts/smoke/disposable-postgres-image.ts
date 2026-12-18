// Ensure the smoke proof can run independently on a clean Docker host. Pulls
// use the same pinned digest, fallback policy and total budget as provisioning.
import { spawnSync } from 'node:child_process'
import { Effect } from 'effect'
import { HostOperationFailure, hostSync, runHostSync } from '../tooling/host-effect.ts'
import {
  captureProvisioningImage,
  startFromCaptureImage,
  type CaptureImageOptions,
} from './capture-provisioning.ts'

/** The part of a spawned command's result this proof reads. */
export interface ImageCommandResult {
  status: number | null
  stdout: string
  stderr: string
  error?: Error | null
}

/** What the image commands are run with: captured output, a kill signal and a deadline. */
export interface ImageCommandOptions {
  encoding: 'utf8'
  killSignal: 'SIGKILL'
  timeout: number
}

export type ImageSpawn = (
  command: string,
  args: string[],
  options: ImageCommandOptions
) => ImageCommandResult

/** Pulls one image within the remaining budget, and answers what the attempt produced. */
export type ImagePullAttempt = (image: string, remainingMs: number) => ImageCommandResult

/** Runs the fallback sequence: the canonical digest first, then its mirrors. */
export type ImageStart = (
  attempt: ImagePullAttempt,
  options?: CaptureImageOptions
) => ImageCommandResult

/** The image to use: the local canonical one, or the mirror the pull landed on. */
export const ensureSmokeImageEffect = ({
  spawn = spawnSync,
  // The seams read only the status, stderr and error of a spawn result; the real start delivers all of it.
  start = startFromCaptureImage as unknown as ImageStart,
}: { spawn?: ImageSpawn; start?: ImageStart } = {}) =>
  Effect.gen(function* () {
    const inspect = yield* hostSync(() =>
      spawn('docker', ['image', 'inspect', captureProvisioningImage], {
        encoding: 'utf8',
        killSignal: 'SIGKILL',
        timeout: 30_000,
      })
    )
    if (inspect.error) return yield* Effect.fail(new HostOperationFailure(inspect.error))
    if (inspect.status === 0) return captureProvisioningImage

    let selected: string | undefined
    const result = yield* hostSync(() =>
      start((image, remainingMs) => {
        if (remainingMs <= 0)
          return { status: 1, stdout: '', stderr: 'image pull deadline expired' }
        const pulled = spawn('docker', ['pull', image], {
          encoding: 'utf8',
          killSignal: 'SIGKILL',
          timeout: remainingMs,
        })
        if (!pulled.error && pulled.status === 0) selected = image
        return pulled
      })
    )
    if (result.error) return yield* Effect.fail(new HostOperationFailure(result.error))
    if (result.status !== 0 || !selected) {
      return yield* Effect.fail(
        new HostOperationFailure(
          new Error(`smoke image pull failed: ${result.stderr?.trim() || `exit ${result.status}`}`)
        )
      )
    }
    return selected
  })

/** The image to use: the local canonical one, or the mirror the pull landed on. */
export function ensureSmokeImage(options: { spawn?: ImageSpawn; start?: ImageStart } = {}): string {
  return runHostSync(ensureSmokeImageEffect(options))
}
