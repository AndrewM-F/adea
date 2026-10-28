import { createSimApi } from './sim-http'
import { desktopTrustedOrigins, withDesktopWorkspaceCors } from './desktop-workspace'
import { createSimDatabaseLaunchIssuer } from './sim-launch-service'
import { withRequestScope } from './request-scope'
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

/** Request handlers for the browser launch boundary, with authority kept behind an injected composition. */
export function createSimApiRouteHandlers(options: {
  frameOrigin: () => string | null | undefined
  trustedHostOrigins: (request: Request) => readonly string[]
  issue: SimApiIssuer
  /** Only disposable loopback fixtures may set this. Production leaves it false. */
  allowLoopbackHttp?: boolean
}) {
  const api = (request: Request) => {
    const frameOrigin = options.frameOrigin()
    return createSimApi({
      frameOrigin,
      allowLoopbackHttp: options.allowLoopbackHttp === true,
      trustedHostOrigins: options.trustedHostOrigins(request),
      issue: (incoming, body) => options.issue(incoming, body, frameOrigin),
    })
  }

  return {
    configuration(request: Request) {
      return withDesktopWorkspaceCors(api(request).configuration(), request)
    },
    async launch(request: Request) {
      return withRequestScope(async () =>
        withDesktopWorkspaceCors(await api(request).launch(request), request)
      )
    },
  }
}

const productionRoutes = createSimApiRouteHandlers({
  frameOrigin: () => process.env.ADEA_SIM_ORIGIN,
  trustedHostOrigins: (request) => [new URL(request.url).origin, ...desktopTrustedOrigins()],
  issue: issueConfiguredSimLaunch,
})

export const simConfiguration = productionRoutes.configuration
export const simLaunch = productionRoutes.launch
