import { describe, expect, test } from 'bun:test'
import { encodeBase64Url } from '@adea-ai/runtime-gateway-protocol/device-relay'
import { publicationReadOutcome } from '../../src/relay-publication'

const refusalId = `sha256:${'a'.repeat(64)}`
const refusedAt = '2026-11-13T00:00:00.000Z'

/** A machine's signed answer, as a `RelayLeadError` keeps it: base64url of `{ status, body }`. */
function answer(status: number, error: Record<string, unknown>) {
  return {
    operation: 'pi-durable.lead.publication.current',
    result: {},
    plaintext: encodeBase64Url(
      new TextEncoder().encode(JSON.stringify({ status, body: { error } }))
    ),
  }
}

function refused(code: string, details: Record<string, unknown>) {
  return {
    code,
    status: 409,
    answer: answer(409, { code, class: 'conflict', retryable: false, details }),
  }
}

describe('publication-current refusals', () => {
  test('a 409 refusal is final and keeps its refusal id, reason and time', () => {
    for (const [code, reasonCode] of [
      ['PI_LEAD_PUBLICATION_REFUSED', 'RUN_NOT_COMPLETED'],
      ['PI_LEAD_PUBLICATION_REFUSED', 'RESULT_NOT_PUBLISHABLE'],
      ['PI_CHILD_PUBLICATION_REFUSED', 'DELEGATION_NOT_IN_TURN'],
      ['PI_CHILD_PUBLICATION_REFUSED', 'CHILD_NEVER_STARTED'],
    ] as const)
      expect(
        publicationReadOutcome(refused(code, { reasonCode, diagnostics: { refusalId, refusedAt } }))
      ).toEqual({ state: 'refused', refusal: { code, refusalId, reasonCode, refusedAt } })
  })
  test('a refusal without a well-formed id or reason is still final, with nothing kept', () => {
    for (const details of [
      {},
      { reasonCode: 'RUN_NOT_COMPLETED' },
      { reasonCode: 'RUN_NOT_COMPLETED', diagnostics: { refusalId: 'sha256:xyz' } },
      { reasonCode: 'lowercase', diagnostics: { refusalId } },
    ])
      expect(publicationReadOutcome(refused('PI_LEAD_PUBLICATION_REFUSED', details))).toEqual({
        state: 'final',
        code: 'PI_LEAD_PUBLICATION_REFUSED',
        status: 409,
      })
    expect(
      publicationReadOutcome({ code: 'PI_LEAD_PUBLICATION_REFUSED', status: 409 })
    ).toMatchObject({ state: 'final' })
  })
  test('400, 403 and any other 4xx are final', () => {
    for (const status of [400, 403, 404, 409, 422])
      expect(publicationReadOutcome({ code: 'SOMETHING_ELSE', status })).toEqual({
        state: 'final',
        code: 'SOMETHING_ELSE',
        status,
      })
  })
  test('an outage, an offline machine or no answer is asked again', () => {
    for (const failure of [
      { code: 'PI_LEAD_PUBLICATION_UNAVAILABLE', status: 503 },
      { code: 'PI_CHILD_PUBLICATION_UNAVAILABLE', status: 503 },
      { code: 'RELAY_DEVICE_OFFLINE', status: 409 },
      { code: 'RELAY_UNAVAILABLE', status: 0 },
      { code: 'RATE_LIMITED', status: 429 },
      { code: 'REQUEST_TIMEOUT', status: 408 },
      { code: 'RELAY_LEAD_REFUSED', status: 502 },
      {},
    ])
      expect(publicationReadOutcome(failure)).toEqual({ state: 'retry' })
  })
})
