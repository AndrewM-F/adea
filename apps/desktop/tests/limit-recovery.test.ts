import { describe, expect, test } from 'bun:test'

import {
  LIMIT_RECOVERY_PROMPT,
  limitRecovery,
  type LimitRecoveryInput,
} from '../shell/src/dev-runtime/harness/limit-recovery'
import { providerFailure } from '../shell/src/dev-runtime/harness/provider-failure'

const FAILED_AT = '2026-12-18T10:00:00.000Z'
const RESET_AT = '2026-12-18T15:00:00.000Z'
const RESET_MS = Date.parse(RESET_AT)
const IDENTITY = `run-1:3:${RESET_MS}`

function input(overrides: Partial<LimitRecoveryInput> = {}): LimitRecoveryInput {
  return {
    run: {
      runId: 'run-1',
      generation: 3,
      profileId: 'claude-personal',
      status: 'failed',
      failure: providerFailure({ class: 'usage_limit', resetAt: RESET_AT, scope: 'account' }),
      failedAt: FAILED_AT,
    },
    profile: { id: 'claude-personal', state: 'signed_in' },
    record: {},
    autoResume: true,
    online: true,
    now: Date.parse('2026-12-18T11:00:00.000Z'),
    ...overrides,
  }
}

const armed = { armedKey: `limit-arm:${IDENTITY}` }

describe('resuming a run after a confirmed reset (#420, adapted from T3 Code)', () => {
  test('a failure with a reset is armed first, with a key built from the run and the reset', () => {
    expect(limitRecovery(input())).toEqual({
      action: 'arm',
      key: `limit-arm:${IDENTITY}`,
      resetAt: RESET_AT,
    })
    // The same facts give the same decision, so a repeated one is dropped by its key.
    expect(limitRecovery(input())).toEqual(limitRecovery(input()))
  })

  test('an armed run waits for its reset, then resumes once', () => {
    expect(limitRecovery(input({ record: armed }))).toEqual({
      action: 'wait',
      reason: 'before_reset',
      resetAt: RESET_AT,
    })
    const after = input({ record: armed, now: RESET_MS + 1 })
    expect(limitRecovery(after)).toEqual({
      action: 'resume',
      key: `limit-resume:${IDENTITY}`,
      resetAt: RESET_AT,
      prompt: LIMIT_RECOVERY_PROMPT,
    })
    expect(
      limitRecovery({ ...after, record: { ...armed, resumedKey: `limit-resume:${IDENTITY}` } })
    ).toEqual({ action: 'none', reason: 'already_resumed' })
  })

  test('a run resumed once is never resumed again, even for a later reset', () => {
    const later = '2026-12-19T15:00:00.000Z'
    expect(
      limitRecovery(
        input({
          run: {
            ...input().run,
            failure: providerFailure({ class: 'usage_limit', resetAt: later }),
          },
          record: { resumedKey: `limit-resume:${IDENTITY}` },
          now: Date.parse(later) + 1,
        })
      )
    ).toEqual({ action: 'none', reason: 'already_resumed' })
  })

  test('a reset that is not after the failure is stale and never resumed', () => {
    for (const resetAt of [FAILED_AT, '2026-12-18T09:00:00.000Z'])
      expect(
        limitRecovery(
          input({
            run: { ...input().run, failure: providerFailure({ class: 'usage_limit', resetAt }) },
          })
        )
      ).toEqual({ action: 'none', reason: 'stale_reset' })
  })

  test('a reset more than a day ago is left alone, armed or not', () => {
    const overdue = RESET_MS + 24 * 3_600_000 + 1
    expect(limitRecovery(input({ now: overdue }))).toEqual({ action: 'none', reason: 'overdue' })
    expect(limitRecovery(input({ now: overdue, record: armed }))).toEqual({
      action: 'none',
      reason: 'overdue',
    })
    expect(limitRecovery(input({ now: RESET_MS + 24 * 3_600_000, record: armed }))).toMatchObject({
      action: 'resume',
    })
  })

  test('a changed reset is armed again under its own key; the old arm never resumes it early', () => {
    const moved = '2026-12-18T18:00:00.000Z'
    const changed = input({
      run: { ...input().run, failure: providerFailure({ class: 'usage_limit', resetAt: moved }) },
      record: armed,
      now: RESET_MS + 1,
    })
    expect(limitRecovery(changed)).toEqual({
      action: 'arm',
      key: `limit-arm:run-1:3:${Date.parse(moved)}`,
      resetAt: moved,
    })
  })

  test('a newer harness generation is a new attempt with its own key', () => {
    const next = input({ run: { ...input().run, generation: 4 }, record: armed })
    expect(limitRecovery(next)).toMatchObject({
      action: 'arm',
      key: `limit-arm:run-1:4:${RESET_MS}`,
    })
  })

  test('a cancel before the reset, or a run that moved on, is left alone', () => {
    expect(
      limitRecovery(
        input({ run: { ...input().run, status: 'cancelled' }, record: armed, now: RESET_MS + 1 })
      )
    ).toEqual({ action: 'none', reason: 'cancelled' })
    expect(limitRecovery(input({ run: { ...input().run, status: 'running' } }))).toEqual({
      action: 'none',
      reason: 'not_failed',
    })
    expect(
      limitRecovery(
        input({ run: { ...input().run, pendingRequest: true }, record: armed, now: RESET_MS + 1 })
      )
    ).toEqual({ action: 'none', reason: 'pending_request' })
  })

  test('a profile that needs signing in again, expired or was revoked is never resumed', () => {
    for (const state of ['signed_out', 'expired', 'revoked'] as const)
      expect(
        limitRecovery(
          input({ profile: { id: 'claude-personal', state }, record: armed, now: RESET_MS + 1 })
        )
      ).toEqual({ action: 'none', reason: 'sign_in_needed' })
    expect(
      limitRecovery(
        input({
          profile: { id: 'claude-work', state: 'signed_in' },
          record: armed,
          now: RESET_MS + 1,
        })
      )
    ).toEqual({ action: 'none', reason: 'profile_changed' })
  })

  test('offline at the reset, the run waits rather than resuming into a failed send', () => {
    expect(limitRecovery(input({ record: armed, online: false, now: RESET_MS + 1 }))).toEqual({
      action: 'wait',
      reason: 'offline',
      resetAt: RESET_AT,
    })
  })

  test('only a limit with a reset the provider named qualifies, and only with auto-resume on', () => {
    expect(
      limitRecovery(
        input({ run: { ...input().run, failure: providerFailure({ class: 'usage_limit' }) } })
      )
    ).toEqual({ action: 'none', reason: 'no_reset' })
    expect(
      limitRecovery(
        input({ run: { ...input().run, failure: providerFailure({ class: 'auth_required' }) } })
      )
    ).toEqual({ action: 'none', reason: 'not_a_limit' })
    expect(
      limitRecovery(
        input({
          run: {
            ...input().run,
            failure: providerFailure({ class: 'rate_limited', resetAt: RESET_AT }),
          },
        })
      )
    ).toMatchObject({ action: 'arm' })
    expect(limitRecovery(input({ autoResume: false }))).toEqual({
      action: 'none',
      reason: 'auto_resume_off',
    })
  })
})
