import { Context, Layer } from 'effect'

import { guardDesktopWorkspaceRequest } from '../desktop-workspace'
import type { authorizeWorkspace } from '../workspace-authorization'
import type { AgentHqDatabase } from '@adea-ai/db'

import type { DesktopSessionRead } from '../desktop-auth'
import type { WorkspacePrincipalResolution } from '../workspace-principal'
import type { RuntimeEnvironment } from './runtime-config'

/**
 * The request's authority port (adea#284 C1): the desktop origin guard, the principal and the
 * workspace permission, as one Context service. The Effect routes ask it instead of calling the
 * helpers, so the answer about who the caller is comes from the request the program runs under.
 *
 * Both lookups take the request's database as an explicit argument: the port never opens a
 * connection of its own. A program holds the client through `RequestDatabase` and passes it.
 *
 * The implementations stay `workspace-principal` (which owns the desktop session path through
 * `desktop-auth`) and `workspace-authorization`, and their Promise helpers stay for the Promise
 * callers. They are loaded on first use, so the boundary that provides this port does not pull the
 * server-only auth graph into every module that runs a request (tests and tooling included).
 */
export interface RequestAuthorityShape {
  readonly guardDesktop: typeof guardDesktopWorkspaceRequest
  readonly resolvePrincipal: (
    request: Request,
    options: Readonly<{
      createTemporary?: boolean
      database: AgentHqDatabase
      /**
       * The route's own desktop session lookup (adea#292); an implementation that does not use it
       * resolves the session with its own read, and the route then reads its data separately.
       */
      desktopSessionRead?: DesktopSessionRead
    }>
  ) => Promise<WorkspacePrincipalResolution | null>
  readonly authorize: typeof authorizeWorkspace
}

export class RequestAuthority extends Context.Service<RequestAuthority, RequestAuthorityShape>()(
  '@adea/web/RequestAuthority'
) {}

/**
 * The production implementations: the existing helpers, unchanged, loaded on first call. The
 * environment is the request's `RuntimeConfig` environment, passed by the boundary that builds it.
 */
export function productionRequestAuthority(environment: RuntimeEnvironment): RequestAuthorityShape {
  return {
    guardDesktop: (request) => guardDesktopWorkspaceRequest(request, environment),
    resolvePrincipal: async (request, options) =>
      (await import('../workspace-principal-edge')).resolveWorkspacePrincipalAtEdge(request, {
        ...options,
        environment,
      }),
    authorize: async (principal, permission, workspaceId, options) =>
      (await import('../workspace-authorization')).authorizeWorkspace(
        principal,
        permission,
        workspaceId,
        options
      ),
  }
}

export function requestAuthorityLayer(
  authority: RequestAuthorityShape
): Layer.Layer<RequestAuthority> {
  return Layer.succeed(RequestAuthority, authority)
}
