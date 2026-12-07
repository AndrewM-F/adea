// The contract each prerequisite (Git, GitButler, Docker Sandboxes) implements for the service.
// A provider only detects and installs; the service owns jobs, deferral, outcomes and readiness.
import type {
  PrerequisiteId,
  PrerequisiteInstall,
  PrerequisiteJobPhase,
  PrerequisiteReason,
  PrerequisiteState,
} from '../../../../../packages/types/src/dev-runtime-prerequisites'
import { GitButlerInstallError, type RunProcess } from '../gitbutler/install'

export type ProbeResult = Readonly<{
  state: PrerequisiteState
  reason?: PrerequisiteReason
  message?: string
  version?: string
  install: PrerequisiteInstall
}>

type InstallProgressUpdate = Readonly<{
  phase: PrerequisiteJobPhase
  percent?: number
  line?: string
}>

export type InstallContext = Readonly<{
  signal: AbortSignal
  progress: (update: InstallProgressUpdate) => void
}>

/**
 * `installed`: the installer finished and the tool should now be found.
 * `handed_off`: the installer handed over to an OS dialog (Apple's Command Line Tools) that the
 * person finishes; the service then reports `action_required` until a recheck finds the tool.
 */
export type InstallResult = 'installed' | 'handed_off'

export type PrerequisiteProvider = Readonly<{
  id: PrerequisiteId
  minimumVersion?: string
  /** Detects the prerequisite on this machine. `refresh` skips any cache the provider keeps. */
  probe(refresh: boolean): Promise<ProbeResult>
  /** Runs the approved install. Rejects with `PrerequisiteInstallError`. */
  install(context: InstallContext): Promise<InstallResult>
}>

export type PrerequisiteInstallErrorCode = 'install_failed' | 'install_timeout' | 'cancelled'

export class PrerequisiteInstallError extends Error {
  constructor(
    readonly code: PrerequisiteInstallErrorCode,
    message: string
  ) {
    super(message)
    this.name = 'PrerequisiteInstallError'
  }
}

/** The last three lines of a process's output, for an error message; at most 400 characters. */
export const lastLines = (output: string): string =>
  output.trim().split(/\r?\n/).slice(-3).join(' ').slice(0, 400)

/** Runs one installer step; maps timeouts and cancellation onto the service's codes. */
export async function runInstallStep(
  run: RunProcess,
  command: string,
  args: readonly string[],
  options: Readonly<{
    env: Record<string, string>
    timeoutMs: number
    context: InstallContext
    name: string
  }>
): Promise<Readonly<{ exitCode: number; output: string }>> {
  try {
    return await run(command, args, {
      env: options.env,
      timeoutMs: options.timeoutMs,
      signal: options.context.signal,
      onLine: (line) => options.context.progress({ phase: 'installing', line: line.slice(0, 512) }),
    })
  } catch (error) {
    if (error instanceof GitButlerInstallError) {
      if (error.code === 'gitbutler_install_cancelled')
        throw new PrerequisiteInstallError('cancelled', 'install cancelled')
      if (error.code === 'gitbutler_install_timeout')
        throw new PrerequisiteInstallError(
          'install_timeout',
          `the ${options.name} installer did not finish in time`
        )
    }
    throw new PrerequisiteInstallError(
      'install_failed',
      `the ${options.name} installer could not start`
    )
  }
}

/** Runs a version or readiness probe; undefined when the program could not run at all. */
export async function runProbe(
  run: RunProcess,
  command: string,
  args: readonly string[],
  env: Record<string, string>,
  timeoutMs: number
): Promise<Readonly<{ exitCode: number; output: string }> | undefined> {
  try {
    return await run(command, args, { env, timeoutMs })
  } catch {
    return undefined
  }
}

/** The first dotted version anywhere in the output (`git version 2.39.3 (Apple Git-145)`). */
export function versionIn(output: string): string | undefined {
  return output.match(/\d+\.\d+(?:\.\d+)?/)?.[0]
}
