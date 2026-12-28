import { Data, Effect } from 'effect'

import { adminCorrelation, readEnvelope } from './control-plane-client'
import { controlPlaneCredential, type ControlPlaneServiceScope } from './control-plane-credential'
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

const TIMEOUT_MS = 10_000

export type RoamSpendingDependencies = Readonly<{
  environment?: Readonly<Record<string, string | undefined>>
  fetch?: typeof fetch
  now?: () => number
}>

export class RoamSpendingRefused extends Data.TaggedError('RoamSpendingRefused')<{
  readonly status: 400 | 403 | 404 | 409 | 503
}> {}

type Asked = Readonly<{
  scope: ControlPlaneServiceScope
  operation: string
  /** Below `/v1/model-endpoint/`. */
  path: string
  parameters: Readonly<Record<string, unknown>>
}>

/**
 * One question to the Control Plane that pays for a workspace's Roam chats, for the signed-in member.
 * It always names that member, never one the caller gives. Not configured, or for a workspace that is
 * not listed, the route does not exist.
 */
export function roamSpendingProgram(
  request: Request,
  workspaceId: string,
  dependencies: RoamSpendingDependencies,
  asks: (now: number) => Asked | Promise<Asked>,
  /** What the member gets of the answer. Throws for one that is not as it should be. */
  take: (answer: unknown, endpoint: string) => object,
  /** The word for each refusal. One that is not named is `unavailable`, as every fault is. */
  words: Readonly<Partial<Record<RoamSpendingRefused['status'], string>>>
): Effect.Effect<Response, WorkspaceRouteFailure, RequestAuthority> {
  const environment = dependencies.environment ?? runtimeEnvironment()
  return provideRequestDatabase(
    Effect.gen(function* () {
      const trust = roamSpendingTrust(environment)
      if (!trust) return yield* Effect.fail(new WorkspaceRouteUnavailable())
      const resolution = yield* admitWorkspaceRoute(request, 'runtime.invoke', workspaceId)
      const { client } = yield* RequestDatabase
      const body = yield* Effect.tryPromise({
        try: async () => {
          const now = (dependencies.now ?? Date.now)()
          const { scope, operation, path, parameters } = await asks(now)
          const credential = await controlPlaneCredential(
            {
              scopes: [scope],
              resolveScope: controlPlaneScopeResolver(workspaceId, undefined, client),
            },
            environment
          )
          if (!trust.workspaceIds.includes(credential.workspaceId))
            throw new RoamSpendingRefused({ status: 404 })
          const endpoint = `${trust.origin}/v1/model-endpoint`
          const response = await (dependencies.fetch ?? fetch)(`${endpoint}/${path}`, {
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
                adminCorrelation(request, now),
                operation,
                { ...parameters, actorUserId: resolution.principal.userId },
                now
              )
            ),
          })
          if (response.status !== 200) {
            await response.body?.cancel()
            throw new RoamSpendingRefused({
              status:
                ([403, 409] as const).find((no) => no === response.status && words[no]) ?? 503,
            })
          }
          return take(await response.json(), endpoint)
        },
        // The reason stays here: a person learns only what they can do about it.
        catch: (cause) => {
          const status = cause instanceof RoamSpendingRefused ? cause.status : 503
          return new WorkspaceRouteRefusal({
            resolution,
            status,
            body: { error: words[status] ?? 'workspace_spending_unavailable' },
          })
        },
      })
      return workspaceJsonResponse(body, resolution, request, {
        headers: { 'cache-control': 'private, no-store' },
      })
    })
  )
}
