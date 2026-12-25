import { expect, test } from 'bun:test'
import type { ApiLeadTurnStatus, LeadTurnReasonCode } from '@adea-ai/api-client'
import {
  LEAD_TURN_HELD_COPY,
  LEAD_TURN_NO_MODEL_COPY,
  LEAD_TURN_PROVIDER_UNREACHABLE_COPY,
  LEAD_TURN_PROVIDER_UNREACHABLE_LABEL,
  LEAD_TURN_RUNTIME_CHANGED_COPY,
  LEAD_TURN_UNKNOWN_COPY,
  leadTurnMachineMismatchCopy,
  leadTurnMachineRefusalCopy,
  LEAD_TURN_SPEND_CAP_COPY,
  leadTurnPresentation,
  leadTurnSetupCopy,
} from '../../src/lead-turn-presentation'

const observed = (patch: Partial<ApiLeadTurnStatus> = {}): ApiLeadTurnStatus => ({
  schemaVersion: 'adea-lead-turn/v1',
  intentId: 'intent',
  messageId: 'message',
  state: 'running',
  availability: 'available',
  ...patch,
})

test('a refused requested model says nothing ran and no other model was substituted', () => {
  const value = leadTurnPresentation(
    observed({
      state: 'blocked',
      availability: 'unavailable',
      reasonCode: 'REQUESTED_MODEL_MISMATCH',
    }),
    true
  )
  expect(value.notice).toEqual({
    kind: 'model',
    text: 'Couldn’t prepare that model. Nothing ran.',
  })
  expect(value.label).toBe('Setup blocked')
})

test('unavailable reads preserve a last report without presenting setup or a new action', () => {
  const value = leadTurnPresentation(
    observed({ availability: 'unavailable', reasonCode: 'RUNTIME_UNAVAILABLE' }),
    true
  )
  expect(value.label).toBe('Last seen: Running')
  expect(value.notice).toEqual({ kind: 'read', text: 'Live status unavailable' })
})
test('withheld answer publication preserves completed execution as a separate fact', () => {
  const value = leadTurnPresentation(
    observed({
      state: 'completed',
      availability: 'unavailable',
      reasonCode: 'PUBLICATION_WITHHELD',
    }),
    true
  )
  expect(value.label).toBe('Completed')
  expect(value.notice).toEqual({
    kind: 'publication',
    text: 'Answer withheld by authorization',
  })
})
test('setup, preparation expiry and truthful cancellation have distinct labels', () => {
  expect(leadTurnPresentation(null, false).label).toBe('Workspace lead')
  expect(
    leadTurnPresentation(observed({ state: 'blocked', availability: 'unavailable' }), false).notice
      ?.kind
  ).toBe('setup')
  expect(leadTurnPresentation(observed({ state: 'prepared' }), false)).toEqual({
    label: 'Expired',
    tone: 'neutral',
    notice: null,
    detail: 'Not started in time. Review to try again.',
  })
  expect(leadTurnPresentation(observed({ state: 'prepared' }), true).label).toBe('Ready')
  expect(leadTurnPresentation(observed({ state: 'cancelling' }), true)).toMatchObject({
    label: 'Cancelling',
    detail: 'Charges confirmed once it stops',
  })
  expect(leadTurnPresentation(observed({ state: 'awaiting_input' }), true)).toMatchObject({
    label: 'Needs you',
    detail: 'The lead is waiting for input',
  })
  expect(leadTurnPresentation(observed({ state: 'dispatch_pending' }), true)).toMatchObject({
    label: 'Sending',
    tone: 'live',
    detail: 'Waiting for receipt',
  })
  expect(
    leadTurnPresentation(observed({ state: 'blocked', availability: 'unavailable' }), true).notice
      ?.text
  ).toBe('Nothing ran. Octy hasn’t prepared this turn yet.')
  expect(
    leadTurnPresentation(observed({ state: 'completed', publishedMessageId: 'published' }), true)
      .notice
  ).toBeNull()
})

test('a refused readiness check names its remedy and says nothing ran', () => {
  const cases: Record<string, string> = {
    QUOTA_EXHAUSTED: 'quota',
    CREDENTIAL_EXPIRED: 'valid credential',
    WORKSPACE_GRANT_REVOKED: 'access',
    AUTH_MODE_UNSUPPORTED: 'authentication supported',
  }
  for (const [readinessReason, expected] of Object.entries(cases)) {
    const value = leadTurnPresentation(
      observed({
        state: 'blocked',
        availability: 'unavailable',
        reasonCode: 'MODEL_NOT_READY',
        readinessReason,
      }),
      true
    )
    expect(value.notice?.kind).toBe('readiness')
    expect(value.notice?.text).toStartWith('Nothing ran. ')
    expect(value.notice?.text).toContain(expected)
    expect(value.notice?.text).not.toContain('Model connection unavailable')
  }
})

test('a turn refused for having no usable model asks for a pick and a send again', () => {
  // 2026-12-03 Mac report: an Octy turn sent before any lead model existed kept reading "Choose an
  // available model for this connection" after a model was picked, though the pick only applies to
  // a message sent again.
  const value = leadTurnPresentation(
    observed({
      state: 'blocked',
      availability: 'unavailable',
      reasonCode: 'MODEL_NOT_READY',
      readinessReason: 'MODEL_UNAVAILABLE',
    }),
    true
  )
  expect(value.notice).toEqual({ kind: 'readiness', text: LEAD_TURN_NO_MODEL_COPY })
  expect(LEAD_TURN_NO_MODEL_COPY).toStartWith('Nothing ran. ')
})

test('an unknown or missing readiness reason reads as unverifiable, never as provider text', () => {
  for (const readinessReason of [undefined, 'sk-live-provider-text', 'READY']) {
    const value = leadTurnPresentation(
      observed({
        state: 'blocked',
        availability: 'unavailable',
        reasonCode: 'MODEL_NOT_READY',
        ...(readinessReason ? { readinessReason } : {}),
      }),
      true
    )
    expect(value.notice?.text).toContain('could not be verified')
    expect(value.notice?.text).not.toContain('sk-live')
  }
})

test('a refusal after dispatch does not claim that nothing ran', () => {
  const value = leadTurnPresentation(
    observed({
      state: 'running',
      availability: 'unavailable',
      dispatchId: `dispatch_${'b'.repeat(32)}`,
      reasonCode: 'MODEL_NOT_READY',
      readinessReason: 'CREDENTIAL_REVOKED',
    }),
    true
  )
  expect(value.notice?.text).toContain('changed during this turn')
  expect(value.notice?.text).toContain('Refresh to see the outcome')
  expect(value.notice?.text).not.toContain('Nothing ran')
})

test('a held refusal applies only to an unprepared turn and never overrides a specific reason', () => {
  const blocked = observed({ state: 'blocked', availability: 'unavailable' })
  expect(leadTurnPresentation(blocked, true, 'QUOTA_EXHAUSTED').notice?.kind).toBe('readiness')
  expect(leadTurnPresentation(blocked, true, null).notice?.kind).toBe('setup')
  expect(
    leadTurnPresentation(observed({ state: 'prepared' }), true, 'QUOTA_EXHAUSTED').notice
  ).toBeNull()
  expect(
    leadTurnPresentation(
      { ...blocked, reasonCode: 'REQUESTED_MODEL_MISMATCH' },
      true,
      'QUOTA_EXHAUSTED'
    ).notice?.kind
  ).toBe('model')
})

test('the machine-mismatch copy names the machine the turn is bound to', () => {
  expect(leadTurnMachineMismatchCopy('Desk')).toBe(
    'This turn runs on Desk. It can only continue there, so nothing was sent to another machine. Start a new message to use the machine you picked.'
  )
})

test('a turn saved moments ago reads as preparing until a refusal or the settle time says otherwise', () => {
  const fresh = observed({ state: 'blocked', availability: 'unavailable' })
  expect(leadTurnPresentation(fresh, false, null, true)).toEqual({
    label: 'Preparing',
    tone: 'live',
    notice: null,
  })
  // A refusal it already carries is shown at once.
  expect(
    leadTurnPresentation(
      observed({
        state: 'blocked',
        reasonCode: 'MODEL_NOT_READY',
        readinessReason: 'CONNECTION_MISSING',
      }),
      false,
      null,
      true
    ).notice?.kind
  ).toBe('readiness')
  expect(leadTurnPresentation(fresh, false, 'CONNECTION_MISSING', true).notice?.kind).toBe(
    'readiness'
  )
  expect(
    leadTurnPresentation(
      observed({ state: 'blocked', reasonCode: 'REQUESTED_MODEL_MISMATCH' }),
      false,
      null,
      true
    ).notice?.kind
  ).toBe('model')
  // Once settled, an unprepared turn is blocked setup.
  expect(leadTurnPresentation(fresh, false, null, false).label).toBe('Setup blocked')
})

test('an undecided turn says to check it rather than send again', () => {
  const value = leadTurnPresentation(observed({ state: 'unknown' }), true)
  expect(value.label).toBe('Unknown')
  expect(value.notice).toEqual({ kind: 'unknown', text: LEAD_TURN_UNKNOWN_COPY })
  expect(LEAD_TURN_UNKNOWN_COPY).toBe('Refresh to check. Don’t resend.')
})

test('an undecided turn its model provider could not answer says so, never only "Unknown"', () => {
  // Mac cert G1 (Nov 28): OpenCode Go was cut mid-request and the turn read "Unknown" until its
  // deadline. The machine says the provider failed, so the turn reads as that.
  const value = leadTurnPresentation(
    observed({ state: 'unknown', dispatchId: 'dispatch' }),
    true,
    null,
    false,
    false,
    true
  )
  expect(value).toEqual({
    label: 'Model provider error',
    tone: 'warn',
    notice: { kind: 'provider', text: LEAD_TURN_PROVIDER_UNREACHABLE_COPY },
  })
  expect(LEAD_TURN_PROVIDER_UNREACHABLE_LABEL).toBe('Model provider error')
  expect(LEAD_TURN_PROVIDER_UNREACHABLE_COPY).toContain('Nothing more will run.')
  // Only an undecided turn reads so: the turn that then times out reads as timed out.
  const ended = leadTurnPresentation(
    observed({ state: 'timed_out' }),
    true,
    null,
    false,
    false,
    true
  )
  expect(ended.label).toBe('Timed out')
  // A live status read that failed still says so first.
  expect(
    leadTurnPresentation(
      observed({ state: 'unknown', availability: 'unavailable' }),
      true,
      null,
      false,
      false,
      true
    ).label
  ).toBe('Last seen: Unknown')
})

test("an unprepared turn whose host didn't answer says so at once, not preparing or model setup", () => {
  const blocked = observed({ state: 'blocked', availability: 'available' })
  // The cert run (row 10): settling, with no refusal, used to read "Preparing" for a minute and
  // then "Model connection unavailable".
  for (const settling of [true, false])
    expect(leadTurnPresentation(blocked, false, null, settling, true)).toEqual({
      label: 'Not responding',
      tone: 'warn',
      notice: { kind: 'host', text: 'This computer’s agent host isn’t responding. Nothing ran.' },
    })
  // A turn that was dispatched, or one the host never failed, reads as before.
  expect(
    leadTurnPresentation(observed({ state: 'running', dispatchId: 'd' }), false, null, false, true)
      .label
  ).toBe('Running')
  expect(leadTurnPresentation(blocked, false, null, false, false).notice?.text).toBe(
    'Nothing ran. Octy hasn’t prepared this turn yet.'
  )
})

test('a follow-up held behind the running turn reads as queued, not blocked or refused', () => {
  const held = observed({ state: 'blocked', reasonCode: 'CONVERSATION_BUSY' })
  expect(leadTurnPresentation(held, false, 'MODEL_UNAVAILABLE')).toEqual({
    label: 'Queued',
    tone: 'neutral',
    notice: null,
    detail: LEAD_TURN_HELD_COPY,
  })
  // Once it went to its host, the hold no longer describes it.
  expect(
    leadTurnPresentation({ ...held, state: 'running', dispatchId: 'dsp' }, true).label
  ).not.toBe('Queued')
})

test('a turn an update left unservable reads as failed, says why in plain words, and is final', () => {
  // adea#392: after a Pi host upgrade changed the lead profile, a turn started before it could
  // never be served again, and its waiting question held the conversation.
  const value = leadTurnPresentation(
    observed({ state: 'failed', dispatchId: 'dispatch', reasonCode: 'RUNTIME_CHANGED' }),
    true
  )
  expect(value).toEqual({
    label: 'Failed',
    tone: 'bad',
    notice: { kind: 'version', text: LEAD_TURN_RUNTIME_CHANGED_COPY },
  })
  expect(LEAD_TURN_RUNTIME_CHANGED_COPY).toBe(
    'This turn was started by an older version of Octy and can’t continue. Send your message again.'
  )
  // Any other failure reads as before.
  expect(leadTurnPresentation(observed({ state: 'failed', dispatchId: 'dispatch' }), true)).toEqual(
    { label: 'Failed', tone: 'bad', notice: null }
  )
})

const unpreparedTurn = (reasonCode?: LeadTurnReasonCode) =>
  observed({ state: 'blocked', availability: 'unavailable', ...(reasonCode ? { reasonCode } : {}) })
const setupText = (turn: ApiLeadTurnStatus, setupFailure: string | null = null) =>
  leadTurnPresentation(turn, true, null, false, false, false, setupFailure).notice?.text

test('an unprepared turn names what is missing, never a bare "model connection unavailable" (adea#454)', () => {
  // The Dec 19 Mac run: in the signed-in Home the machine pill showed the Mac and models loaded,
  // yet every Octy turn read "Setup blocked · Model connection unavailable".
  const byReason: Record<string, string> = {
    ADMISSION_SERVICE_UNAVAILABLE: 'didn’t hand the turn to the machine',
    FUNDING_CONFIRMATION_REQUIRED: 'No payer was confirmed',
    RUNTIME_RESPONSE_INVALID: 'answer couldn’t be checked',
    AUTHORITY_CHANGED: 'access to this workspace changed',
    RUNTIME_UNAVAILABLE: 'machine didn’t answer',
  }
  for (const [reason, expected] of Object.entries(byReason)) {
    expect(setupText(unpreparedTurn(reason as LeadTurnReasonCode))).toContain(expected)
    expect(setupText(unpreparedTurn(reason as LeadTurnReasonCode))).toStartWith('Nothing ran. ')
  }
  // What this window knows beats Adea's "runtime unavailable".
  expect(setupText(unpreparedTurn('RUNTIME_UNAVAILABLE'), 'MACHINE_NOT_CONNECTED')).toBe(
    'Nothing ran. This window isn’t connected to the workspace’s machine yet.'
  )
  expect(setupText(unpreparedTurn('RUNTIME_UNAVAILABLE'), 'RELAY_SESSION_NOT_APPROVED')).toContain(
    'approved this window, or it was removed'
  )
  expect(
    setupText(unpreparedTurn('RUNTIME_UNAVAILABLE'), 'PI_LEAD_WORKSPACE_SCOPE_UNSUPPORTED')
  ).toBe('Nothing ran. The machine doesn’t serve Octy for this workspace.')
  expect(setupText(unpreparedTurn(), 'PREPARE_FAILED')).toBe(
    'Nothing ran. Octy couldn’t prepare this turn. Try again. (PREPARE_FAILED)'
  )
  expect(setupText(unpreparedTurn('ADMISSION_SERVICE_UNAVAILABLE'), 'RELAY_INTENT_EXPIRED')).toBe(
    'Nothing ran. This turn expired before it reached the machine. Send again.'
  )
  expect(setupText(unpreparedTurn('ADMISSION_SERVICE_UNAVAILABLE'), 'PREPARE_NOT_RECORDED')).toBe(
    'Nothing ran. The prepare finished, but ADEA didn’t record the turn as prepared.'
  )
  // A code with no copy of its own never becomes the text: it stays in the console.
  expect(setupText(unpreparedTurn(), 'RELAY_INTENT_DELIVERY_TIMEOUT')).toBe(
    'Nothing ran. Octy couldn’t prepare this turn. Review to try again.'
  )
  // Adea's own reads stamp this on any turn nobody prepared: never "ADEA can't prepare turns".
  expect(setupText(unpreparedTurn('ADMISSION_SERVICE_UNAVAILABLE'))).toBe(
    'Nothing ran. This window didn’t hand the turn to the machine. Review to try again.'
  )
  for (const reason of [undefined, ...Object.keys(byReason)])
    for (const failure of [null, 'MACHINE_NOT_CONNECTED', 'PI_LEAD_UNAVAILABLE'])
      expect(setupText(unpreparedTurn(reason as LeadTurnReasonCode), failure)).not.toContain(
        'Model connection unavailable'
      )
  // A failed prepare says so at once, not "Preparing" for the settle wait.
  expect(
    leadTurnPresentation(unpreparedTurn(), true, null, true, false, false, 'MACHINE_NOT_CONNECTED')
      .label
  ).toBe('Setup blocked')
  expect(leadTurnPresentation(unpreparedTurn(), true, null, true).label).toBe('Preparing')
  expect(leadTurnSetupCopy(undefined)).toBe('Nothing ran. Octy hasn’t prepared this turn yet.')
})

test('a reason the prepare answered with reads as that reason, with its code (adea#454)', () => {
  expect(leadTurnSetupCopy('ADMISSION_SERVICE_UNAVAILABLE', 'RUNTIME_UNAVAILABLE')).toBe(
    'Nothing ran. The workspace’s machine didn’t answer. (RUNTIME_UNAVAILABLE)'
  )
  expect(leadTurnSetupCopy('ADMISSION_SERVICE_UNAVAILABLE', null)).toContain(
    'didn’t hand the turn to the machine'
  )
  expect(leadTurnSetupCopy(undefined, null)).toBe(
    'Nothing ran. Octy hasn’t prepared this turn yet.'
  )
})

test('a turn waiting on Octy’s access says what is needed in plain words, never the code', () => {
  const byCode: Record<string, string> = {
    CONTROL_GRANT_PENDING: 'Octy needs your OK to use this computer. Approve the request',
    CONTROL_GRANT_REQUIRED: 'Turn it on in Settings › Octy',
    CONTROL_GRANT_REVOKED: 'Octy’s access to this computer is off',
    CONTROL_GRANT_VIEW_ONLY: 'Give it full access in Settings › Octy',
  }
  for (const [code, expected] of Object.entries(byCode)) {
    const text = setupText(unpreparedTurn(), code)
    expect(text).toStartWith('Nothing ran. ')
    expect(text).toContain(expected)
    expect(text).toEndWith('Review to try again.')
    expect(text).not.toContain(code)
    expect(text).not.toContain('CONTROL_GRANT')
  }
})

test('the machine’s spend cap refusal reads first, in plain words (Dec 20 omarchy run)', () => {
  // Adea records the cap as "runtime unavailable"; the machine's code is the reason.
  const turn = unpreparedTurn('RUNTIME_UNAVAILABLE')
  for (const lastRefusal of [null, 'READINESS_UNAVAILABLE']) {
    const shown = leadTurnPresentation(
      turn,
      true,
      lastRefusal,
      false,
      false,
      false,
      'PI_LEAD_SPEND_CAP_REACHED'
    )
    expect(shown.label).toBe('Spend limit reached')
    expect(shown.notice).toEqual({ kind: 'spend', text: LEAD_TURN_SPEND_CAP_COPY })
  }
  expect(LEAD_TURN_SPEND_CAP_COPY).toBe(
    'Nothing ran. This turn would go past the workspace spend cap.'
  )
  // The host's own record of the cap reads the same.
  expect(leadTurnPresentation(unpreparedTurn('SPEND_CAP_REACHED'), true).notice?.kind).toBe('spend')
})

test('every machine refusal reads in plain words, never as its code', () => {
  for (const code of [
    'PI_LEAD_SPEND_CAP_REACHED',
    'PI_LEAD_MODEL_NOT_READY',
    'PI_HOST_SELECTION_REQUIRED',
    'PI_LEAD_FUNDING_CONFIRMATION_STALE',
    'PI_LEAD_PREPARATION_REQUIRED',
    'PI_CONVERSATION_BUSY',
    'PI_LEAD_DEADLINE_EXPIRED',
    'PI_LEAD_SCOPE_REJECTED',
    'PI_LEAD_WORKSPACE_SCOPE_UNSUPPORTED',
    'PI_LEAD_MISSING',
    'PI_LEAD_INVALID',
    'PI_LEAD_NOT_CONFIGURED',
    'PI_LEAD_UNAVAILABLE',
    'RELAY_LEAD_REFUSED',
    'PREPARE_ANSWER_UNKNOWN_FIELD',
    'PI_SOMETHING_NEW',
  ]) {
    const text = setupText(unpreparedTurn('RUNTIME_UNAVAILABLE'), code)!
    expect(text).toStartWith('Nothing ran. ')
    expect(text).not.toContain(code)
    expect(text).not.toMatch(/[A-Z]{2,}_[A-Z_]+/)
    expect(text).not.toContain('—')
  }
  expect(leadTurnMachineRefusalCopy('PREPARE_ANSWER_FUNDING_BLOCKED')).toBe(
    'Nothing ran. The machine’s answer couldn’t be checked.'
  )
  expect(leadTurnMachineRefusalCopy('PI_SOMETHING_NEW')).toBeUndefined()
})

const failed = (reasonCode?: LeadTurnReasonCode) =>
  leadTurnPresentation(
    observed({ state: 'failed', dispatchId: 'dispatch', ...(reasonCode ? { reasonCode } : {}) }),
    true
  )

test('a failed turn says why it failed, in words a person can act on', () => {
  expect(
    (
      ['RUN_INTERRUPTED', 'PROVIDER_BUSY', 'PROVIDER_UNREACHABLE', 'SPEND_CAP_REACHED'] as const
    ).map((reason) => [failed(reason).label, failed(reason).notice])
  ).toEqual([
    [
      'Interrupted',
      { kind: 'failure', text: 'Octy closed during this reply. Part of it may have run.' },
    ],
    [
      'Model provider busy',
      {
        kind: 'failure',
        text: 'It had too many requests. Wait a few minutes, then send again.',
      },
    ],
    [
      'Model provider error',
      {
        kind: 'failure',
        text: 'It refused the request or didn’t answer. Send again, or check its key in Settings › Octy.',
      },
    ],
    // Not the refusal before a run, which says that nothing ran.
    [
      'Spend limit reached',
      {
        kind: 'failure',
        text: 'Octy stopped at the workspace spend cap. Raise it in Settings › Octy.',
      },
    ],
  ])
  // Host 10.23.0 names no reason ADEA knows.
  expect(failed()).toMatchObject({ label: 'Failed', notice: null })
})

test('a turn that may have been sent never says nothing ran', () => {
  for (const code of ['PI_LEAD_DISPATCH_CONFLICT', 'LEAD_TURN_MAYBE_SENT'])
    expect(leadTurnMachineRefusalCopy(code)).toBe(
      'This turn may already be running. Refresh to check. Don’t resend.'
    )
  const lapsed = leadTurnPresentation(
    observed({ state: 'prepared' }),
    false,
    null,
    false,
    false,
    false,
    'LEAD_TURN_MAYBE_SENT'
  )
  expect(lapsed.label).toBe('Expired')
  expect(lapsed.notice?.text).not.toContain('Nothing ran')
})
