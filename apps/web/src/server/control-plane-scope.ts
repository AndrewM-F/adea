import 'server-only'

import {
  type AgentHqDatabase,
  controlPlaneScopeIds,
  markWorkspaceControlPlaneUsed,
} from '@adea-ai/db'
import { Data, Effect, Layer } from 'effect'

import { controlPlanePromise, controlPlaneRead } from './control-plane-client'
import type { ControlPlaneScopeIds } from './control-plane-credential'
import { ControlPlaneScope } from './effect/control-plane-port'
import { RequestDatabase } from './effect/database'

/** The workspace (and project) has no mapped Control Plane scope: the expected absence. */
class ControlPlaneScopeUnmapped extends Data.TaggedError('ControlPlaneScopeUnmapped')<{}> {}

/**
 * The Control Plane scope mapped to an Adea workspace, as an Effect. A lookup that finds nothing
 * is the typed failure; a database fault is a defect. Callers authorize the Adea workspace first;
 * the lookup runs when the scope is read, so a request that fails before signing never touches the
 * database.
 */
function controlPlaneScopeEffect(
  workspaceId: string,
  projectId: string | undefined,
  client: Effect.Effect<AgentHqDatabase>
): Effect.Effect<ControlPlaneScopeIds, ControlPlaneScopeUnmapped> {
  const scoped = () => Effect.runPromise(client)
  return controlPlaneRead<ControlPlaneScopeIds | null, ControlPlaneScopeUnmapped>(
    async () =>
      controlPlaneScopeIds(await scoped(), {
        workspaceId,
        ...(projectId === undefined ? {} : { projectId }),
      }),
    () => undefined
  ).pipe(
    Effect.flatMap((scope) =>
      scope
        ? Effect.succeed({
            ...scope,
            beforeMutation: async () => markWorkspaceControlPlaneUsed(await scoped(), workspaceId),
          })
        : Effect.fail(new ControlPlaneScopeUnmapped())
    )
  )
}

/**
 * A resolver for the Control Plane scope mapped to an Adea workspace (and
 * optionally one of its projects), ADR 0013. Callers authorize the Adea
 * workspace first; this only translates identifiers, lazily, so a request
 * that fails before signing never touches the database.
 */
export function controlPlaneScopeResolver(
  workspaceId: string,
  projectId?: string,
  client?: Effect.Effect<AgentHqDatabase>
): () => Promise<ControlPlaneScopeIds | null> {
  // A caller that does not provide the request's database is refused, never given a default one.
  if (!client)
    return () =>
      Promise.reject(new Error('controlPlaneScopeResolver: the request database is not provided'))
  return () =>
    controlPlanePromise(
      controlPlaneScopeEffect(workspaceId, projectId, client).pipe(
        Effect.catchTag('ControlPlaneScopeUnmapped', () => Effect.succeed(null))
      ),
      () => new Error('unreachable: an unmapped scope is answered as null')
    )
}

/**
 * The explicit layer of the Control Plane scope port: the resolver above, provided as the
 * {@link ControlPlaneScope} service. The request boundary loads it on first use.
 */
const controlPlaneScopeLayer: Layer.Layer<ControlPlaneScope, never, RequestDatabase> = Layer.effect(
  ControlPlaneScope,
  Effect.gen(function* () {
    // The request's client is captured as an effect, not run: it opens only when a scope is read.
    const { client } = yield* RequestDatabase
    return {
      resolveControlPlaneScope: (workspaceId: string, projectId?: string) =>
        controlPlaneScopeResolver(workspaceId, projectId, client),
    }
  })
)

/**
 * Provides the scope port to one program, over the request's database (RequestDatabase, which the
 * route provides with `provideRequestDatabase`). The layer is built for that program only.
 */
export const provideControlPlaneScope = <A, E, R>(
  program: Effect.Effect<A, E, R | ControlPlaneScope>
): Effect.Effect<A, E, Exclude<R, ControlPlaneScope> | RequestDatabase> =>
  Effect.provide(program, controlPlaneScopeLayer) as Effect.Effect<
    A,
    E,
    Exclude<R, ControlPlaneScope> | RequestDatabase
  >
