// Session sleep and wake requests (adea#394). Loaded on first use. Each names the exact session
// generation (and for sleep the run id and version the plan read); the host rechecks and refuses
// anything that moved, and a refusal comes back as a message, never a throw.
import type { HarnessRun, Scope } from '@adea-ai/types/dev-runtime'
import {
  devOperationMetadataFor_dev_session_sleep,
  devOperationMetadataFor_dev_session_wake,
} from '@adea-ai/types/dev-runtime-operation-metadata'

import {
  run,
  sessionResource,
  type DevNavActionResult,
  type Execute,
} from '../sidebar/runtime-actions'
import type { SleepCandidate } from './sleep-planner'

export function sleepSession(
  runtime: Execute,
  scope: Scope,
  candidate: SleepCandidate,
  options: Readonly<{ reason: 'idle'; idleAfterMs: number } | { reason: 'manual' }>
): Promise<DevNavActionResult<unknown>> {
  return run(runtime, devOperationMetadataFor_dev_session_sleep, {
    scope,
    body: {
      runtimeSessionId: candidate.runtimeSessionId,
      expectedGeneration: candidate.generation,
      harnessRunId: candidate.harnessRunId,
      expectedRunVersion: candidate.runVersion,
      reason: options.reason,
      ...(options.reason === 'idle' ? { idleAfterMs: options.idleAfterMs } : {}),
    },
    resource: sessionResource({ id: candidate.runtimeSessionId, generation: candidate.generation }),
  })
}

/**
 * Wakes a sleeping session: its agent reopens the same conversation in a new terminal, or with
 * `fresh` starts a new conversation in the same session (the person's choice after a failed wake).
 */
export function wakeSession(
  runtime: Execute,
  scope: Scope,
  session: Readonly<{ id: string; generation?: number }>,
  fresh = false
): Promise<DevNavActionResult<HarnessRun>> {
  return run(runtime, devOperationMetadataFor_dev_session_wake, {
    scope,
    body: {
      runtimeSessionId: session.id,
      expectedGeneration: session.generation ?? 1,
      ...(fresh ? { fresh: true } : {}),
    },
    resource: sessionResource(session),
  })
}
