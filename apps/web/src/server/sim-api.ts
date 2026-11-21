import { Effect } from 'effect'

import { runRequest, runWriteRequest } from './effect/boundary'
import { applyDesktopWorkspaceCors, desktopTrustedOrigins } from './desktop-workspace'
import { createSimDatabaseLaunchIssuer } from './sim-launch-service'
import { createSimApi } from './sim-http'
import type { SimLaunchIssueResult } from '@adea-ai/spatial/sim-bridge'

type SimApiIssuer = (
  request: Request,
  body: unknown,
  frameOrigin: string | null | undefined
) => Promise<SimLaunchIssueResult>

/** Production adapters are loaded only after createSimApi admits the request. */
async function issueConfiguredSimLaunch(
  request: Request,
  body: unknown,
  frameOrigin: string | null | undefined
): Promise<SimLaunchIssueResult> {
  const [{ applicationDatabase }, { resolveWorkspacePrincipal }, { authorizeWorkspace }] =
    await Promise.all([
      import('./database'),
      import('./workspace-principal'),
      import('./workspace-authorization'),
    ])
  const issue = await createSimDatabaseLaunchIssuer({
    frameOrigin,
    database: applicationDatabase(),
    resolvePrincipal: async (incoming) => {
      const resolution = await resolveWorkspacePrincipal(incoming, { createTemporary: false })
      return resolution && !resolution.temporary ? resolution.principal : null
    },
    authorizeWorkspace: async (principal, action, workspaceId) =>
      (await authorizeWorkspace(principal, action, workspaceId)).allowed,
  })
  return issue(request, body)
}

/**
 * The Sim routes answer every outcome with a response built by `createSimApi`, so their programs have
 * no typed failure. The mapping is therefore unreachable; `never` keeps that checked by the types.
 */
const noTypedFailure = (error: never): Response => error

/** Request handlers for the browser launch boundary, with authority kept behind an injected composition. */
export function createSimApiRouteHandlers(options: {
  frameOrigin: () => string | null | undefined
  trustedHostOrigins: (request: Request) => readonly string[]
  /** The desktop origins whose CORS echo is allowed. Read at the boundary, before any program runs. */
  desktopOrigins?: () => readonly string[]
  issue: SimApiIssuer
  /** Only disposable loopback fixtures may set this. Production leaves it false. */
  allowLoopbackHttp?: boolean
}) {
  // Every environment read happens here, synchronously, before the request's program starts.
  const boundary = (request: Request) => {
    const frameOrigin = options.frameOrigin()
    const trustedHostOrigins = options.trustedHostOrigins(request)
    const corsOrigins = (options.desktopOrigins ?? (() => desktopTrustedOrigins()))()
    const api = createSimApi({
      frameOrigin,
      allowLoopbackHttp: options.allowLoopbackHttp === true,
      trustedHostOrigins,
      issue: (incoming, body) => options.issue(incoming, body, frameOrigin),
    })
    return { api, corsOrigins }
  }

  return {
    configuration(request: Request): Promise<Response> {
      const { api, corsOrigins } = boundary(request)
      return runRequest(
        Effect.sync(() => applyDesktopWorkspaceCors(api.configuration(), request, corsOrigins)),
        { request, mapping: noTypedFailure }
      )
    },
    async launch(request: Request): Promise<Response> {
      const { api, corsOrigins } = boundary(request)
      // A launch stores a single-use code, so it runs to its end even if the client goes away.
      return runWriteRequest(
        Effect.promise(async () =>
          applyDesktopWorkspaceCors(await api.launch(request), request, corsOrigins)
        ),
        { request, mapping: noTypedFailure }
      )
    },
  }
}

const productionRoutes = createSimApiRouteHandlers({
  frameOrigin: () => process.env.ADEA_SIM_ORIGIN,
  trustedHostOrigins: (request) => [new URL(request.url).origin, ...desktopTrustedOrigins()],
  desktopOrigins: () => desktopTrustedOrigins(),
  issue: issueConfiguredSimLaunch,
})

export const simConfiguration = productionRoutes.configuration
export const simLaunch = productionRoutes.launch
