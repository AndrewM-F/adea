import { ApiClientError } from '@adea-ai/api-client'

import { offlineNow } from './status'

/** A send that never got an answer; the server's own refusal is one. */
export const isUnsent = (error: unknown) => offlineNow() && !(error instanceof ApiClientError)

/** The server already has a message under this key: an earlier send arrived and its answer did not. */
export const alreadyArrived = (error: unknown) =>
  error instanceof ApiClientError &&
  error.status === 409 &&
  error.message === 'Message idempotency conflict'
