import { describe, expect, test } from 'bun:test'

import {
  acpErrorFailure,
  boundedProviderText,
  claudeResultFailure,
  HARNESS_PROCESS_ENDED_ERROR,
  isProviderFailure,
  newClaudeLimitState,
  observeClaudeMessage,
  providerFailure,
  redactProviderText,
} from '../shell/src/dev-runtime/harness/provider-failure'

const NOW = Date.parse('2026-12-18T12:00:00.000Z')
// Fake credentials are assembled at run time so no scanner reads them as real ones.
const FAKE_KEY = ['sk', 'abcdefghijklmnop'].join('-')

/** Claude's `resetsAt`: epoch seconds. */
const epoch = (iso: string) => Date.parse(iso) / 1_000

function claudeTurn(messages: readonly unknown[], result: Record<string, unknown>) {
  const state = newClaudeLimitState()
  for (const message of messages) observeClaudeMessage(state, message)
  return claudeResultFailure(state, { type: 'result', ...result }, NOW)
}

function rejected(rateLimitType: string, resetsAt?: string, extra: Record<string, unknown> = {}) {
  return {
    type: 'rate_limit_event',
    rate_limit_info: {
      status: 'rejected',
      rateLimitType,
      ...(resetsAt ? { resetsAt: epoch(resetsAt) } : {}),
      ...extra,
    },
  }
}

describe('provider text (adapted from T3 Code failure.test.ts)', () => {
  test('credentials and URL secrets are redacted', () => {
    const text = redactProviderText(
      `request failed: Authorization: Bearer bearer-secret https://user:pass@example.test/path?access_token=url-secret#fragment {"token":"json-secret"} api_key=key-secret ${FAKE_KEY}`
    )
    expect(text).toContain('[REDACTED]')
    expect(text).toContain('https://example.test/path')
    for (const secret of ['bearer-secret', 'user:pass', 'url-secret', 'json-secret', 'key-secret'])
      expect(text).not.toContain(secret)
    expect(text).not.toContain(FAKE_KEY)
  })

  test('key names that end in a credential word are redacted, others kept', () => {
    expect(
      redactProviderText(
        'oauth refresh failed: client_secret=client-value refresh_token=refresh-value {"client_secret":"json-value"} clientSecret: camel-value X-Auth-Token: header-value max_tokens=4096'
      )
    ).toBe(
      'oauth refresh failed: client_secret=[REDACTED] refresh_token=[REDACTED] {"client_secret":"[REDACTED]"} clientSecret: [REDACTED] X-Auth-Token: [REDACTED] max_tokens=4096'
    )
  })

  test('long text is cut at a whole grapheme cluster', () => {
    const limit = 64
    for (const cluster of ['\u{1F1E9}\u{1F1EA}', '\u{1F469}\u200D\u{1F4BB}', 'e\u0301']) {
      const kept = 'x'.repeat(limit - 1 - cluster.length + 1)
      expect(boundedProviderText(`${kept}${cluster} tail`, limit)).toBe(`${kept}…`)
    }
  })

  test('a provider code is redacted and bounded', () => {
    const failure = providerFailure({
      class: 'provider_error',
      providerCode: `{"refresh_token":"code value"}${'x'.repeat(200)}`,
    })
    expect(failure.providerCode).toStartWith('{"refresh_token":"[REDACTED]"}')
    expect(failure.providerCode!.length).toBeLessThanOrEqual(128)
  })
})

describe('the failure builder', () => {
  test('each class reads as its Dev error code, and only limits are retryable by default', () => {
    expect(
      (
        [
          'rate_limited',
          'usage_limit',
          'auth_required',
          'outcome_unknown',
          'provider_error',
        ] as const
      ).map((kind) => {
        const failure = providerFailure({ class: kind })
        return [failure.code, failure.retryable]
      })
    ).toEqual([
      ['rate_limited', true],
      ['limit_exceeded', true],
      ['auth_required', false],
      ['delivery_ambiguous', false],
      ['unavailable', false],
    ])
  })

  test('a reset and a scope are kept only for the two limit classes, as UTC', () => {
    expect(
      providerFailure({
        class: 'usage_limit',
        resetAt: '2026-12-18T17:00:00+02:00',
        scope: 'account',
      })
    ).toEqual({
      class: 'usage_limit',
      code: 'limit_exceeded',
      retryable: true,
      resetAt: '2026-12-18T15:00:00.000Z',
      scope: 'account',
    })
    expect(
      providerFailure({ class: 'provider_error', resetAt: '2026-12-18T15:00:00Z', scope: 'model' })
    ).toEqual({ class: 'provider_error', code: 'unavailable', retryable: false })
    expect(providerFailure({ class: 'rate_limited', resetAt: 'soon' }).resetAt).toBeUndefined()
  })

  test('only a failure this module would build passes the producer check', () => {
    expect(
      isProviderFailure(providerFailure({ class: 'usage_limit', resetAt: '2026-12-18T15:00:00Z' }))
    ).toBe(true)
    expect(isProviderFailure({ class: 'usage_limit', code: 'unavailable', retryable: true })).toBe(
      false
    )
    expect(
      isProviderFailure({
        class: 'auth_required',
        code: 'auth_required',
        retryable: false,
        resetAt: '2026-12-18T15:00:00.000Z',
      })
    ).toBe(false)
    expect(
      isProviderFailure({ class: 'rate_limited', code: 'rate_limited', retryable: true, extra: 1 })
    ).toBe(false)
    expect(isProviderFailure({ class: 'nope', code: 'unavailable', retryable: false })).toBe(false)
  })
})

describe('Claude results', () => {
  test('a finished turn is no failure, and clears what the turn said for the next one', () => {
    const state = newClaudeLimitState()
    observeClaudeMessage(state, rejected('five_hour', '2026-12-18T15:00:00Z'))
    expect(claudeResultFailure(state, { type: 'result', subtype: 'success' }, NOW)).toBeUndefined()
    expect(
      claudeResultFailure(state, { type: 'result', is_error: true, result: 'boom' }, NOW)
    ).toEqual({
      class: 'provider_error',
      code: 'unavailable',
      providerCode: 'sdk_result_error',
      retryable: false,
    })
  })

  test('an exhausted five-hour window is a usage limit on the account with its reset', () => {
    expect(
      claudeTurn([rejected('five_hour', '2026-12-18T15:00:00Z')], {
        subtype: 'success',
        is_error: true,
        api_error_status: 429,
        result: 'Claude AI usage limit reached',
      })
    ).toEqual({
      class: 'usage_limit',
      code: 'limit_exceeded',
      providerCode: 'api_error_429',
      retryable: true,
      resetAt: '2026-12-18T15:00:00.000Z',
      scope: 'account',
    })
  })

  test('a window allowed again, or covered by overage, no longer counts', () => {
    expect(
      claudeTurn(
        [
          rejected('five_hour', '2026-12-18T15:00:00Z'),
          {
            type: 'rate_limit_event',
            rate_limit_info: { status: 'allowed', rateLimitType: 'five_hour' },
          },
        ],
        { is_error: true, result: 'Something else failed' }
      )?.class
    ).toBe('provider_error')
    expect(
      claudeTurn([rejected('five_hour', '2026-12-18T15:00:00Z', { overageStatus: 'allowed' })], {
        is_error: true,
        result: 'Something else failed',
      })?.class
    ).toBe('provider_error')
  })

  test("a model's weekly window parks that model only, until the later reset", () => {
    expect(
      claudeTurn(
        [
          rejected('seven_day_opus', '2026-12-20T00:00:00Z'),
          rejected('five_hour', '2026-12-18T15:00:00Z'),
        ],
        { is_error: true, terminal_reason: 'api_error' }
      )
    ).toMatchObject({ class: 'usage_limit', resetAt: '2026-12-20T00:00:00.000Z', scope: 'model' })
    expect(
      claudeTurn([rejected('seven_day_sonnet', '2026-12-20T00:00:00Z')], { is_error: true })
    ).toMatchObject({ class: 'usage_limit', scope: 'model' })
  })

  test('a window that named no reset leaves the reset unknown', () => {
    const failure = claudeTurn(
      [rejected('five_hour', '2026-12-18T15:00:00Z'), rejected('seven_day')],
      { is_error: true }
    )
    expect(failure).toMatchObject({ class: 'usage_limit', scope: 'account' })
    expect(failure?.resetAt).toBeUndefined()
  })

  test('a blocked assistant message names the window when no event did', () => {
    expect(
      claudeTurn(
        [
          {
            type: 'assistant',
            error: 'rate_limit',
            api_error_params: {
              rate_limit_info: {
                status: 'rejected',
                rateLimitType: 'seven_day',
                resetsAt: epoch('2026-12-21T00:00:00Z'),
              },
            },
          },
        ],
        { is_error: true }
      )
    ).toMatchObject({ class: 'usage_limit', resetAt: '2026-12-21T00:00:00.000Z', scope: 'account' })
  })

  test('a 429 with no window is a cooldown, with the reset its text names', () => {
    expect(
      claudeTurn([], {
        is_error: true,
        api_error_status: 429,
        result: 'API Error: 429 rate_limit_error (retry after 1m 30s)',
      })
    ).toEqual({
      class: 'rate_limited',
      code: 'rate_limited',
      providerCode: 'api_error_429',
      retryable: true,
      resetAt: new Date(NOW + 90_000).toISOString(),
    })
  })

  test("a proxy's cooldown for one model's credentials is scoped to that model", () => {
    const failure = claudeTurn([], {
      is_error: true,
      api_error_status: 429,
      result:
        'API Error: Request rejected (429) · All credentials for model claude-opus-4 are cooling down via provider claude (last error: upstream said (reset after 9h)) (reset after 2h)',
    })
    expect(failure).toMatchObject({
      class: 'rate_limited',
      scope: 'model',
      resetAt: new Date(NOW + 2 * 3_600_000).toISOString(),
    })
  })

  test("a gateway's 503 that wraps a 429 is a cooldown", () => {
    expect(
      claudeTurn([], {
        is_error: true,
        api_error_status: 503,
        terminal_reason: 'api_error',
        result:
          'API Error: 503 [gateway] [429]: {"type":"error","error":{"type":"rate_limit_error","message":"slow down"}} (reset after 45s)',
      })
    ).toMatchObject({
      class: 'rate_limited',
      providerCode: 'api_error_429',
      resetAt: new Date(NOW + 45_000).toISOString(),
    })
  })

  test('a failed sign-in needs a sign-in; a 403 does not, since signing in cannot grant access', () => {
    expect(
      claudeTurn([{ type: 'assistant', error: 'authentication_failed' }], {
        is_error: true,
        result: 'Invalid API key · Please run /login',
      })
    ).toEqual({
      class: 'auth_required',
      code: 'auth_required',
      providerCode: 'sdk_result_error',
      retryable: false,
    })
    expect(
      claudeTurn([{ type: 'assistant', error: 'authentication_failed' }], {
        is_error: true,
        api_error_status: 403,
      })
    ).toEqual({
      class: 'provider_error',
      code: 'unavailable',
      providerCode: 'api_error_403',
      retryable: false,
    })
  })

  test('overloaded and server errors may pass; an oversized request does not', () => {
    expect(claudeTurn([], { is_error: true, api_error_status: 529 })?.retryable).toBe(true)
    expect(claudeTurn([], { is_error: true, api_error_status: 413 })?.retryable).toBe(false)
    expect(claudeTurn([], { subtype: 'error_max_turns', errors: ['too many turns'] })).toEqual({
      class: 'provider_error',
      code: 'unavailable',
      providerCode: 'error_max_turns',
      retryable: false,
    })
  })
})

describe('ACP errors (Codex and other ACP harnesses)', () => {
  test('a process that ended is an unknown outcome, never a sign-in', () => {
    expect(acpErrorFailure(HARNESS_PROCESS_ENDED_ERROR, NOW)).toEqual({
      class: 'outcome_unknown',
      code: 'delivery_ambiguous',
      providerCode: 'process_ended',
      retryable: false,
    })
    expect(acpErrorFailure({ code: -32000, message: 'the harness process ended' }, NOW).class).toBe(
      'auth_required'
    )
  })

  test("Codex's usage cap and rate limit are told apart", () => {
    expect(
      acpErrorFailure(
        {
          code: -32603,
          message: 'Usage limit reached',
          data: { codexErrorInfo: 'usageLimitExceeded', resetsAt: epoch('2026-12-19T00:00:00Z') },
        },
        NOW
      )
    ).toEqual({
      class: 'usage_limit',
      code: 'limit_exceeded',
      providerCode: 'usageLimitExceeded',
      retryable: true,
      resetAt: '2026-12-19T00:00:00.000Z',
    })
    expect(
      acpErrorFailure(
        {
          code: -32603,
          message: 'stream failed',
          data: { codexErrorInfo: { responseTooManyFailedAttempts: { httpStatusCode: 429 } } },
        },
        NOW
      )
    ).toMatchObject({ class: 'rate_limited', providerCode: 'responseTooManyFailedAttempts' })
    expect(
      acpErrorFailure({ code: -32603, message: "You've hit your usage limit." }, NOW).class
    ).toBe('usage_limit')
    expect(acpErrorFailure({ code: -32603, message: '429 Too Many Requests' }, NOW).class).toBe(
      'rate_limited'
    )
  })

  test('a disconnect may pass; anything else is a provider error with its code', () => {
    expect(
      acpErrorFailure(
        {
          code: -32603,
          message: 'x',
          data: { codexErrorInfo: { responseStreamDisconnected: {} } },
        },
        NOW
      ).retryable
    ).toBe(true)
    expect(acpErrorFailure({ code: -32603, message: 'Internal error' }, NOW)).toEqual({
      class: 'provider_error',
      code: 'unavailable',
      providerCode: 'acp_-32603',
      retryable: false,
    })
  })
})
