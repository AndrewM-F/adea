// When a run stopped by a usage limit may continue on its own (adea-ai/adea#420).
//
// A turn that failed with `usage_limit` or `rate_limited` and a reset the provider named can be
// continued once that reset has passed: the host arms a recovery when the failure lands and,
// once the reset is reached, sends the run one "continue" prompt. This module is the decision
// only, a pure function of the run, its sign-in, what was armed and resumed before, and the time.
// Nothing here schedules a timer or sends a prompt: limit-recovery-host.ts does, only when the
// person opted in, under the run's own account (adea-ai/adea#403).
//
// The guard resumes a run at most once, never on a reset that is not later than the failure
// (a stale reset would loop), never more than a day after the reset (the person has moved on),
// never after a cancel, and never while the run's profile cannot sign in. Every decision carries a
// key built only from the run, its harness generation and the reset, so a repeated decision is
// the same decision and a sender can drop the second copy.
//
// Adapted from T3 Code (MIT, Copyright (c) 2026 T3 Tools Inc.) at a4eb11a6:
// `apps/server/src/orchestration-v2/usageLimitRecovery.ts` (`limitRecoveryCommand`). Plain
// TypeScript over Adea's run, generation and profile; T3's thread commands and snooze are left
// out, and the sign-in, offline and cancel cases are Adea's own.
import type { RuntimeProviderFailure } from '../../../../../../packages/types/src/dev-runtime-assistant'

/** A reset more than this long ago is not acted on: the person has moved on. */
const LIMIT_RECOVERY_MAX_OVERDUE_MS = 24 * 60 * 60 * 1_000

/** The prompt a resumed run is sent. */
export const LIMIT_RECOVERY_PROMPT = 'Continue where you left off.'

type LimitRecoveryRun = Readonly<{
  /** The Adea run. */
  runId: string
  /** The harness run generation the failure belongs to; a newer generation is a new attempt. */
  generation: number
  /** The provider profile the run signs in with. */
  profileId: string
  /** Only a run whose last turn failed and that nobody settled since qualifies. */
  status: 'failed' | 'running' | 'awaiting_input' | 'cancelled' | 'completed'
  /** The failed turn's class, as its `turn.result` recorded it. */
  failure?: RuntimeProviderFailure | undefined
  /** When the failed turn ended (UTC). */
  failedAt: string
  /** The person asked something of the run (an approval, a question) that is still open. */
  pendingRequest?: boolean | undefined
}>

/** What the host knows of the run's profile now. */
type LimitRecoveryProfile = Readonly<{
  id: string
  /** `signed_in`, or why it cannot be used: signed out, a token that expired, revoked access. */
  state: 'signed_in' | 'signed_out' | 'expired' | 'revoked'
}>

/** What this guard decided for the run before, as the host stored it. */
type LimitRecoveryRecord = Readonly<{
  /** The key of the recovery armed last, if any. */
  armedKey?: string | undefined
  /** Set once the run has been resumed after a limit; it is never resumed twice. */
  resumedKey?: string | undefined
}>

export type LimitRecoveryInput = Readonly<{
  run: LimitRecoveryRun
  profile: LimitRecoveryProfile
  record: LimitRecoveryRecord
  /** The person allowed runs to continue on their own after a limit resets. */
  autoResume: boolean
  /** The host can reach the provider. */
  online: boolean
  now: number
}>

type LimitRecoveryDecision =
  | Readonly<{ action: 'arm'; key: string; resetAt: string }>
  | Readonly<{ action: 'resume'; key: string; resetAt: string; prompt: string }>
  | Readonly<{ action: 'wait'; reason: 'before_reset' | 'offline'; resetAt: string }>
  | Readonly<{ action: 'none'; reason: LimitRecoveryRefusal }>

type LimitRecoveryRefusal =
  | 'not_failed'
  | 'not_a_limit'
  | 'no_reset'
  | 'stale_reset'
  | 'overdue'
  | 'cancelled'
  | 'pending_request'
  | 'auto_resume_off'
  | 'profile_changed'
  | 'sign_in_needed'
  | 'already_resumed'

/** Decides whether a run stopped by a limit is armed, resumed, left waiting or left alone. */
export function limitRecovery(input: LimitRecoveryInput): LimitRecoveryDecision {
  const { run, profile, record, now } = input
  if (run.status === 'cancelled') return { action: 'none', reason: 'cancelled' }
  if (run.status !== 'failed') return { action: 'none', reason: 'not_failed' }
  const failure = run.failure
  if (!failure || (failure.class !== 'usage_limit' && failure.class !== 'rate_limited'))
    return { action: 'none', reason: 'not_a_limit' }
  if (failure.resetAt === undefined) return { action: 'none', reason: 'no_reset' }
  const resetMs = Date.parse(failure.resetAt)
  const failedMs = Date.parse(run.failedAt)
  if (!Number.isFinite(resetMs)) return { action: 'none', reason: 'no_reset' }
  // A reset that is not after the failure is the one that already failed: resuming would loop.
  if (!Number.isFinite(failedMs) || resetMs <= failedMs)
    return { action: 'none', reason: 'stale_reset' }
  const identity = `${run.runId}:${run.generation}:${resetMs}`
  const armKey = `limit-arm:${identity}`
  const resumeKey = `limit-resume:${identity}`
  if (record.resumedKey !== undefined) return { action: 'none', reason: 'already_resumed' }
  if (now - resetMs > LIMIT_RECOVERY_MAX_OVERDUE_MS) return { action: 'none', reason: 'overdue' }
  if (!input.autoResume) return { action: 'none', reason: 'auto_resume_off' }
  if (run.pendingRequest) return { action: 'none', reason: 'pending_request' }
  if (profile.id !== run.profileId) return { action: 'none', reason: 'profile_changed' }
  if (profile.state !== 'signed_in') return { action: 'none', reason: 'sign_in_needed' }
  // A recovery not yet armed for this reset is armed first, a changed reset included.
  if (record.armedKey !== armKey) return { action: 'arm', key: armKey, resetAt: failure.resetAt }
  if (resetMs > now) return { action: 'wait', reason: 'before_reset', resetAt: failure.resetAt }
  if (!input.online) return { action: 'wait', reason: 'offline', resetAt: failure.resetAt }
  return {
    action: 'resume',
    key: resumeKey,
    resetAt: failure.resetAt,
    prompt: LIMIT_RECOVERY_PROMPT,
  }
}
