import { createHmac } from 'node:crypto'

import { runtimeEnvironment, type RuntimeEnvironment } from './effect/runtime-config'

const REQUEST_KEY = /^[A-Za-z0-9_-]{43}$/

/**
 * The secret, as 43 base64url characters, for a create that answers one and keeps only its digest.
 * A client that names a request key (`Idempotency-Key`, 32 random bytes it chose) and sends the same
 * request again gets the same secret, and so the same record. It is keyed with `AUTH_SECRET`, so the
 * request key alone, in a log for example, gives nobody the secret. Without a key, or on a server
 * without `AUTH_SECRET`, it is `fresh`. Undefined when the key is malformed.
 */
export function repeatableToken(
  request: Request,
  fresh: string,
  content: readonly unknown[],
  environment: RuntimeEnvironment = runtimeEnvironment()
): string | undefined {
  const key = request.headers.get('idempotency-key')
  if (key === null) return fresh
  if (!REQUEST_KEY.test(key)) return undefined
  const secret = environment.AUTH_SECRET
  if (!secret || secret.length < 32) return fresh
  return createHmac('sha256', secret)
    .update(JSON.stringify(['repeatable-token-v1', key, ...content]))
    .digest('base64url')
}
