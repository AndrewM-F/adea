import type { ApiRuntimeNodeConnectionsResponse } from '@adea-ai/api-client'
import type { AgentHqDatabase } from '@adea-ai/db'
import { Context } from 'effect'

import { type AdminCorrelation, adminCorrelation } from '../control-plane-client'
import {
  listNodeRuntimeConnections,
  listNodeRuntimeConnectionsEffect,
  type RuntimeDiscoveryDependencies,
} from '../control-plane-discovery'
import type { ControlPlaneScopeIds } from '../control-plane-credential'

/**
 * The Control Plane ports of the Effect request boundary (adea#284 C1). Server routes reach the
 * Control Plane through these two services instead of importing the client, so the mapping from an
 * Adea workspace to its Control Plane scope is provided per request, and a test can replace it.
 *
 * - {@link ControlPlaneClient}: the correlation of an admin hop and the runtime-connection listing.
 * - {@link ControlPlaneScope}: the lazy resolver of the scope mapped to an Adea workspace. Its
 *   explicit layer is `controlPlaneScopeLayer` in `control-plane-scope.ts` (server-only, reads the
 *   database), so only the routes that resolve a scope provide it (`provideControlPlaneScope`).
 *   The request boundary provides the client, which has no server-only dependency.
 */
export interface ControlPlaneClientShape {
  readonly listNodeRuntimeConnectionsEffect: typeof listNodeRuntimeConnectionsEffect
  readonly adminCorrelation: (request: Request | undefined, now: number) => AdminCorrelation
  readonly listNodeRuntimeConnections: (
    input: Readonly<{ cursor?: string }>,
    correlation: AdminCorrelation,
    dependencies: RuntimeDiscoveryDependencies
  ) => Promise<ApiRuntimeNodeConnectionsResponse>
}

export class ControlPlaneClient extends Context.Service<
  ControlPlaneClient,
  ControlPlaneClientShape
>()('@adea/web/ControlPlaneClient') {}

export interface ControlPlaneScopeShape {
  /** The lazy scope lookup of one Adea workspace (and project), run when the scope is read. */
  readonly resolveControlPlaneScope: (
    workspaceId: string,
    projectId?: string,
    /** The request's database (`RequestDatabase`); the request's scoped client when omitted. */
    database?: AgentHqDatabase
  ) => () => Promise<ControlPlaneScopeIds | null>
}

export class ControlPlaneScope extends Context.Service<ControlPlaneScope, ControlPlaneScopeShape>()(
  '@adea/web/ControlPlaneScope'
) {}

/** The production client composes native Effects and retains the public Promise port. */
export const productionControlPlaneClient: ControlPlaneClient['Service'] = {
  adminCorrelation,
  listNodeRuntimeConnections,
  listNodeRuntimeConnectionsEffect,
}
