import { Effect } from 'effect'

import { readBoundedJsonEffect } from './bounded-request-body'
import { settledStep } from './effect/promise-boundary'
import { createLeadProductServiceVerifierEffect } from './lead-product-service-auth'
import type { RoamSpendingTrust } from './roam-spending-trust'

/** Fixed on both sides: `roam-spending-policy.ts` in Control Plane signs exactly these. */
const AUDIENCE = 'adea-roam-spending'
const PRINCIPAL = 'svc_control-plane'

const noStore = { headers: { 'cache-control': 'no-store' } }
/** Every refusal looks the same, also when nothing is configured. */
const refused = () => new Response(null, { status: 404, ...noStore })

/**
 * Answers Control Plane's question before each paid request of a Roam chat: may this person still
 * use this workspace's agents? The question is signed, for one listed workspace, and lives a minute.
 * A fault is never an answer: Control Plane then spends nothing and asks again on the next request.
 */
export function handleRoamSpendingPersonEffect(
  request: Request,
  dependencies: Readonly<{
    trust: RoamSpendingTrust | undefined
    allowed: (controlPlaneWorkspaceId: string, userId: string) => Promise<boolean>
    now?: () => number
  }>
): Effect.Effect<Response> {
  return Effect.gen(function* () {
    const { trust } = dependencies
    if (!trust || request.method !== 'POST') return refused()
    const read = yield* readBoundedJsonEffect(request, 1_024)
    const question = read.ok ? parseQuestion(read.value) : undefined
    if (!question) return refused()
    const verify = createLeadProductServiceVerifierEffect(
      async (keyId) =>
        keyId === trust.keyId
          ? {
              issuer: trust.issuer,
              keyId,
              publicJwk: { kty: 'OKP', crv: 'Ed25519', x: trust.publicKey },
              principalId: PRINCIPAL,
              workspaceIds: trust.workspaceIds,
              revokedCredentialIds: [],
            }
          : null,
      AUDIENCE,
      dependencies.now
    )
    if (!(yield* verify(request, question.workspaceId, PRINCIPAL))) return refused()
    const allowed = yield* settledStep(() =>
      dependencies.allowed(question.workspaceId, question.userId)
    )
    return Response.json({ allowed }, noStore)
  }).pipe(Effect.catchDefect(() => Effect.succeed(new Response(null, { status: 503, ...noStore }))))
}

function parseQuestion(value: unknown): { workspaceId: string; userId: string } | undefined {
  if (value === null || typeof value !== 'object') return undefined
  const { workspaceId, executionId, principalRef, ...rest } = value as Record<string, unknown>
  if (
    Object.keys(rest).length > 0 ||
    typeof workspaceId !== 'string' ||
    typeof executionId !== 'string' ||
    typeof principalRef !== 'string'
  )
    return undefined
  const userId = /^user:([A-Za-z0-9][A-Za-z0-9._:-]{0,127})$/.exec(principalRef)?.[1]
  return userId === undefined ? undefined : { workspaceId, userId }
}
