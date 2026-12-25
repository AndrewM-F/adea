import 'server-only'
import { admittedToAnyGroup, resolveDesktopSessionWithMembershipAndScope } from '@adea-ai/db'
import { Effect } from 'effect'

import { desktopSessionCompanion } from './desktop-session-companion'
import { RequestDatabase } from './effect/database'
import {
  authorizeWorkspaceRoute,
  guardWorkspaceRoute,
  resolveWorkspaceRoutePrincipal,
  WorkspaceRouteUnavailable,
} from './effect/workspace-route'
import { isUuidV1ToV8 } from './uuid-input'

/**
 * Admits a request to a route about the member's own machines (adea-ai/adea#388), in the order
 * `admitWorkspaceRoute` checks: the guard, the path, the principal, then the permission. A member
 * with `runtime.invoke` is admitted as before. A member without it is admitted `groupScoped` only
 * when they may read the workspace and are admitted right now to at least one of its active
 * groups, whose agents they may ask and whose turns run on their own machine; the route then
 * limits them to machines they own. Anyone else gets the same unavailable answer as before.
 */
export const admitMachineRoute = (request: Request, workspaceId: string, pathIsValid = true) =>
  Effect.gen(function* () {
    yield* guardWorkspaceRoute(request)
    if (!pathIsValid) return yield* Effect.fail(new WorkspaceRouteUnavailable())
    const companion = isUuidV1ToV8(workspaceId)
      ? desktopSessionCompanion((db, lookup) =>
          resolveDesktopSessionWithMembershipAndScope(db, lookup, workspaceId)
        )
      : undefined
    const resolution = yield* resolveWorkspaceRoutePrincipal(request, companion?.desktopSessionRead)
    const held = companion?.for(resolution.principal)
    const membership = held?.membership
    // The workspace's Control Plane scope, when the session's own statement read it.
    const scope = held?.scope ?? undefined
    const invoke = yield* authorizeWorkspaceRoute(
      resolution,
      'runtime.invoke',
      workspaceId,
      true,
      membership
    ).pipe(
      Effect.as(true),
      Effect.catchTag('WorkspaceRouteUnavailable', () => Effect.succeed(false))
    )
    if (invoke) return { resolution, groupScoped: false, scope }
    yield* authorizeWorkspaceRoute(resolution, 'workspace.read', workspaceId, true, membership)
    const database = yield* (yield* RequestDatabase).client
    const inGroup = yield* Effect.promise(() =>
      admittedToAnyGroup(database, workspaceId, resolution.principal.userId)
    )
    if (!inGroup) return yield* Effect.fail(new WorkspaceRouteUnavailable())
    return { resolution, groupScoped: true, scope }
  })
