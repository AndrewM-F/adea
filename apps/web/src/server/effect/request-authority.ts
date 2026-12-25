import { Context, Effect, Layer } from 'effect'
import { runEffectPromise, settledStep } from './promise-boundary'

import { guardDesktopWorkspaceRequest } from '../desktop-workspace'
import type { authorizeWorkspace } from '../workspace-authorization'
import type { AgentHqDatabase } from '@adea-ai/db'
import type { WorkspacePermission } from '@adea-ai/types'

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
      /** The audited permission the route checks next (`workspace-principal.ts`). */
      auditGrant?: WorkspacePermission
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
  readonly resolvePrincipalEffect?: (
    ...args: Parameters<RequestAuthorityShape['resolvePrincipal']>
  ) => Effect.Effect<WorkspacePrincipalResolution | null>
  readonly authorizeEffect?: (
    ...args: Parameters<typeof authorizeWorkspace>
  ) => Effect.Effect<Awaited<ReturnType<typeof authorizeWorkspace>>>
}

export class RequestAuthority extends Context.Service<RequestAuthority, RequestAuthorityShape>()(
  '@adea/web/RequestAuthority'
) {}

const productionAuthorizationEffect: NonNullable<RequestAuthorityShape['authorizeEffect']> = (
  ...args
) =>
  Effect.gen(function* () {
    const authorization = yield* settledStep(() => import('../workspace-authorization'))
    return yield* authorization.authorizeWorkspaceEffect(...args)
  })

/**
 * Production composes the native authority programs, loaded on first use. Promise methods remain
 * adapters for external callers and injected legacy ports. The environment comes from the
 * request's `RuntimeConfig`, passed by the boundary that builds it.
 */
export function productionRequestAuthority(environment: RuntimeEnvironment): RequestAuthorityShape {
  const resolvePrincipalEffect: NonNullable<RequestAuthorityShape['resolvePrincipalEffect']> = (
    request,
    options
  ) =>
    Effect.gen(function* () {
      const principal = yield* settledStep(() => import('../workspace-principal-edge'))
      return yield* principal.resolveWorkspacePrincipalAtEdgeEffect(request, {
        ...options,
        environment,
      })
    })
  return {
    guardDesktop: (request) => guardDesktopWorkspaceRequest(request, environment),
    resolvePrincipalEffect,
    authorizeEffect: productionAuthorizationEffect,
    resolvePrincipal: (...args) => runEffectPromise(resolvePrincipalEffect(...args)),
    authorize: (...args) => runEffectPromise(productionAuthorizationEffect(...args)),
  }
}

export function requestPrincipalEffect(
  authority: RequestAuthorityShape,
  ...args: Parameters<RequestAuthorityShape['resolvePrincipal']>
) {
  return Effect.suspend(() =>
    authority.resolvePrincipalEffect
      ? authority.resolvePrincipalEffect(...args)
      : settledStep(() => authority.resolvePrincipal(...args))
  )
}

export function requestAuthorizationEffect(
  authority: RequestAuthorityShape,
  ...args: Parameters<RequestAuthorityShape['authorize']>
) {
  return Effect.suspend(() =>
    authority.authorizeEffect
      ? authority.authorizeEffect(...args)
      : settledStep(() => authority.authorize(...args))
  )
}

export function requestAuthorityLayer(
  authority: RequestAuthorityShape
): Layer.Layer<RequestAuthority> {
  return Layer.succeed(RequestAuthority, authority)
}
