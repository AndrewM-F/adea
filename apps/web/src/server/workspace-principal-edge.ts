import 'server-only'

import type { AgentHqDatabase } from '@adea-ai/db'
import type { WorkspacePermission } from '@adea-ai/types'
import { Effect } from 'effect'
import { runEffectPromise, settledStep } from './effect/promise-boundary'

import { readAuthConnectionString } from './effect/auth-database'
import type { DesktopSessionRead } from './desktop-auth'
import type { RuntimeEnvironment } from './effect/runtime-config'
import type { EntryAccessDependencies } from './workspace-entry-access'
import {
  resolveWorkspacePrincipalEffect,
  type WorkspacePrincipalDependencies,
  type WorkspacePrincipalResolution,
} from './workspace-principal'

/**
 * The principal resolver's production dependencies, assembled at the edge (adea#284 C1). This is
 * the one module that reads the auth connection for a Promise caller; the resolver itself reads
 * none of it. The request's database and environment are the caller's: an Effect caller passes the
 * client it holds through `RequestDatabase` and the environment of its `RuntimeConfig`, a Promise
 * route entry passes the client it opened and `runtimeEnvironment()`. Nothing here opens a
 * connection or reads the process environment, so a caller that has neither cannot call it.
 */
function productionWorkspacePrincipalDependencies(
  inputs: Readonly<{ database: () => AgentHqDatabase; environment: RuntimeEnvironment }>
): WorkspacePrincipalDependencies {
  return {
    database: inputs.database,
    authConnectionString: () => readAuthConnectionString(inputs.environment),
    environment: inputs.environment,
    now: () => Date.now(),
    // Loaded only when a guest would be created: the guest link module is not part of startup.
    takeGuestCreation: (request) =>
      Effect.gen(function* () {
        const { takeAddressRequest } = yield* settledStep(() => import('./effect/guest-shares'))
        return yield* takeAddressRequest(request, 'guest-identity')
      }),
  }
}

/** The principal of a request, with the production dependencies provided at the edge. */
export function resolveWorkspacePrincipalAtEdgeEffect(
  request: Request,
  options: Readonly<{
    auditGrant?: WorkspacePermission
    createTemporary?: boolean
    database: AgentHqDatabase
    desktopSessionRead?: DesktopSessionRead
    environment: RuntimeEnvironment
    workspaceEventsAfter?: number
  }>
): Effect.Effect<WorkspacePrincipalResolution | null> {
  return resolveWorkspacePrincipalEffect(request, {
    ...(options.auditGrant ? { auditGrant: options.auditGrant } : {}),
    createTemporary: options.createTemporary,
    desktopSessionRead: options.desktopSessionRead,
    workspaceEventsAfter: options.workspaceEventsAfter,
    dependencies: productionWorkspacePrincipalDependencies({
      database: () => options.database,
      environment: options.environment,
    }),
  })
}

export function resolveWorkspacePrincipalAtEdge(
  ...args: Parameters<typeof resolveWorkspacePrincipalAtEdgeEffect>
): Promise<WorkspacePrincipalResolution | null> {
  return runEffectPromise(resolveWorkspacePrincipalAtEdgeEffect(...args))
}

/** The entry access dependencies at the Worker entry and the entry route, read at the edge. */
export function productionEntryAccessDependencies(
  environment: RuntimeEnvironment
): EntryAccessDependencies {
  return {
    environment,
    authConnectionString: () => readAuthConnectionString(environment),
  }
}
