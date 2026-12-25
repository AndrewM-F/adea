import { describe, expect, test } from 'bun:test'

import {
  externalAgentAuthorizeResponse,
  type ExternalAgentOAuthStore,
  externalAgentRegisterResponse,
  externalAgentTokenResponse,
} from '../src/server/external-agent-oauth'
import { externalAgentMcpResponse } from '../src/server/external-agent-request'
import {
  guestShareFeedbackResponse,
  guestShareOpenResponse,
} from '../src/server/guest-share-request'

// Anyone on the internet can call these routes: no session, no known token. One object serves
// every request of a deployed version, so an upload it buffers without a bound is memory taken
// from everyone. An upload that names no length must be cut off while it arrives.

const CHUNK = 16 * 1024
/** Past every route's own limit (an MCP call may be 256 KB), far below this. */
const ENDLESS_CHUNKS = 256

/** An upload without a content-length that goes on far past any route's limit. */
function upload(contentType: string) {
  const state = { cancelled: false, pulls: 0 }
  const body = new ReadableStream<Uint8Array>(
    {
      cancel() {
        state.cancelled = true
      },
      pull(controller) {
        if (state.pulls === ENDLESS_CHUNKS) return controller.close()
        state.pulls += 1
        controller.enqueue(new Uint8Array(CHUNK).fill(0x20))
      },
    },
    { highWaterMark: 0 }
  )
  const request = new Request('https://adea.invalid/route', {
    method: 'POST',
    headers: {
      'content-type': contentType,
      authorization: `Bearer ${'xat_'}${'a'.repeat(43)}`,
    },
    body,
  })
  expect(request.headers.get('content-length')).toBeNull()
  return { request, state }
}

/** A refused body must never reach what is stored: every access is a failure of the test. */
const untouched = <Store>() =>
  new Proxy(
    {},
    {
      get(_target, name) {
        throw new Error(`the store was asked for ${String(name)}`)
      },
    }
  ) as Store

const oauth = untouched<ExternalAgentOAuthStore>()
const JSON_TYPE = 'application/json'
const FORM_TYPE = 'application/x-www-form-urlencoded'

describe('an endless upload from someone without an account', () => {
  test.each([
    ['guest link open', JSON_TYPE, 404, (r: Request) => guestShareOpenResponse(r, untouched())],
    ['guest feedback', JSON_TYPE, 404, (r: Request) => guestShareFeedbackResponse(r, untouched())],
    [
      'connector registration',
      JSON_TYPE,
      400,
      (r: Request) => externalAgentRegisterResponse(r, oauth),
    ],
    [
      'connector sign-in form',
      FORM_TYPE,
      400,
      (r: Request) => externalAgentAuthorizeResponse(r, oauth),
    ],
    ['connector token', FORM_TYPE, 400, (r: Request) => externalAgentTokenResponse(r, oauth)],
    ['MCP call', JSON_TYPE, 400, (r: Request) => externalAgentMcpResponse(r, untouched())],
  ] as const)('%s is cut off early and refused', async (_name, type, status, handle) => {
    const { request, state } = upload(type)
    expect((await handle(request)).status).toBe(status)
    expect(state.cancelled).toBe(true)
    expect(state.pulls).toBeLessThan(ENDLESS_CHUNKS / 2)
  })
})
