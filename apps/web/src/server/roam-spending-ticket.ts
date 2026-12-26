import { Data, Effect } from 'effect'

import { adminCorrelation, readEnvelope } from './control-plane-client'
import { controlPlaneCredential } from './control-plane-credential'
import { controlPlaneScopeResolver } from './control-plane-scope'
import { provideRequestDatabase } from './database'
import { RequestDatabase } from './effect/database'
import { WorkspaceRouteRefusal } from './effect/error-catalogue'
import type { RequestAuthority } from './effect/request-authority'
import { runtimeEnvironment } from './effect/runtime-config'
import {
  admitWorkspaceRoute,
  type WorkspaceRouteFailure,
  WorkspaceRouteUnavailable,
} from './effect/workspace-route'
import { roamSpendingTrust } from './roam-spending-trust'
import { workspaceJsonResponse } from './workspace-response'

const OPERATION = 'model-endpoint.issue-ticket'
const TIMEOUT_MS = 10_000

type Ticket = Readonly<{
  ticket: string
  expiresAt: string
  alias: string
  maximumInputTokens: number
  maximumOutputTokens: number
}>
class TicketRefused extends Data.TaggedError('TicketRefused')<{
  readonly status: 403 | 404 | 503
}> {}

/** Only 403 says that the workspace pays for its chats and has nothing left for this person now, so
 * that a computer does not go on at somebody else's expense. */
const ANSWERS = {
  403: { status: 403, body: { error: 'workspace_spending_not_approved' } },
  404: { status: 404, body: { error: 'workspace_spending_not_set_up' } },
  503: { status: 503, body: { error: 'workspace_spending_unavailable' } },
} as const

/**
 * A short-lived ticket for the metered model endpoint, for the signed-in member. Roam holds one key
 * for all its chats, so a ticket can't stand for one chat: a person has one allowance in a workspace
 * for each UTC day, on all their computers together. The day is this server's, never the caller's.
 * Control Plane decides whether there is an allowance; the provider key stays there.
 * Not configured, or for a workspace that is not listed, the route does not exist.
 */
export function roamSpendingTicketProgram(
  request: Request,
  workspaceId: string,
  dependencies: Readonly<{
    environment?: Readonly<Record<string, string | undefined>>
    fetch?: typeof fetch
    now?: () => number
  }> = {}
): Effect.Effect<Response, WorkspaceRouteFailure, RequestAuthority> {
  const environment = dependencies.environment ?? runtimeEnvironment()
  return provideRequestDatabase(
    Effect.gen(function* () {
      const trust = roamSpendingTrust(environment)
      if (!trust) return yield* Effect.fail(new WorkspaceRouteUnavailable())
      const resolution = yield* admitWorkspaceRoute(request, 'runtime.invoke', workspaceId)
      const { client } = yield* RequestDatabase
      const issued = yield* Effect.tryPromise({
        try: async () => {
          const credential = await controlPlaneCredential(
            {
              scopes: ['model-endpoint:issue-ticket'],
              resolveScope: controlPlaneScopeResolver(workspaceId, undefined, client),
            },
            environment
          )
          if (!trust.workspaceIds.includes(credential.workspaceId))
            throw new TicketRefused({ status: 404 })
          const now = (dependencies.now ?? Date.now)()
          const correlation = adminCorrelation(request, now)
          const response = await (dependencies.fetch ?? fetch)(
            `${trust.origin}/v1/model-endpoint/tickets`,
            {
              method: 'POST',
              // Workers refuse `redirect: 'error'`; a redirect is refused below as any other answer.
              redirect: 'manual',
              signal: AbortSignal.timeout(TIMEOUT_MS),
              headers: {
                authorization: `Bearer ${credential.token}`,
                'content-type': 'application/json',
              },
              body: JSON.stringify(
                readEnvelope(
                  credential,
                  correlation,
                  OPERATION,
                  { chatId: dayAllowance(now), actorUserId: resolution.principal.userId },
                  now
                )
              ),
            }
          )
          if (response.status !== 200) {
            await response.body?.cancel()
            throw new TicketRefused({ status: response.status === 403 ? 403 : 503 })
          }
          return parseTicket(await response.json())
        },
        // The reason stays here: a person learns only whether the workspace pays at all, and whether
        // asking again can help.
        catch: (cause) =>
          new WorkspaceRouteRefusal({
            resolution,
            ...ANSWERS[cause instanceof TicketRefused ? cause.status : 503],
          }),
      })
      return workspaceJsonResponse(
        { ...issued, endpoint: `${trust.origin}/v1/model-endpoint` },
        resolution,
        request,
        { headers: { 'cache-control': 'private, no-store' } }
      )
    })
  )
}

/** Control Plane gives a person one allowance for each name it is asked with. */
const dayAllowance = (now: number) => `roam-day:${new Date(now).toISOString().slice(0, 10)}`

const isLimit = (value: unknown): value is number =>
  Number.isSafeInteger(value) && Number(value) > 0

function parseTicket(value: unknown): Ticket {
  const { ticket, expiresAt, alias, maximumInputTokens, maximumOutputTokens } = value as Record<
    string,
    unknown
  >
  if (
    typeof ticket !== 'string' ||
    typeof expiresAt !== 'string' ||
    typeof alias !== 'string' ||
    Number.isNaN(Date.parse(expiresAt)) ||
    !isLimit(maximumInputTokens) ||
    !isLimit(maximumOutputTokens)
  )
    throw new TicketRefused({ status: 503 })
  return { ticket, expiresAt, alias, maximumInputTokens, maximumOutputTokens }
}
