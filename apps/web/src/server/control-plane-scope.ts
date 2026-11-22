import 'server-only'

import { controlPlaneScopeIds, markWorkspaceControlPlaneUsed } from '@adea-ai/db'
import { Data, Effect } from 'effect'

import { controlPlanePromise, controlPlaneRead } from './control-plane-client'
import type { ControlPlaneScopeIds } from './control-plane-credential'
import { applicationDatabase } from './database'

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
  projectId?: string
): Effect.Effect<ControlPlaneScopeIds, ControlPlaneScopeUnmapped> {
  return controlPlaneRead<ControlPlaneScopeIds | null, ControlPlaneScopeUnmapped>(
    () =>
      controlPlaneScopeIds(applicationDatabase(), {
        workspaceId,
        ...(projectId === undefined ? {} : { projectId }),
      }),
    () => undefined
  ).pipe(
    Effect.flatMap((scope) =>
      scope
        ? Effect.succeed({
            ...scope,
            beforeMutation: () => markWorkspaceControlPlaneUsed(applicationDatabase(), workspaceId),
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
  projectId?: string
): () => Promise<ControlPlaneScopeIds | null> {
  return () =>
    controlPlanePromise(
      controlPlaneScopeEffect(workspaceId, projectId).pipe(
        Effect.catchTag('ControlPlaneScopeUnmapped', () => Effect.succeed(null))
      ),
      () => new Error('unreachable: an unmapped scope is answered as null')
    )
}
