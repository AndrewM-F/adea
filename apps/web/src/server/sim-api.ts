import { Effect } from 'effect'

import { runRequest, runWriteRequest } from './effect/boundary'
import { runtimeEnvironment } from './effect/runtime-config'
import { applyDesktopWorkspaceCors, desktopTrustedOrigins } from './desktop-workspace'
import { createSimDatabaseLaunchIssuer } from './sim-launch-service'
import { isSimAllowedEmail } from './sim-email-allowlist'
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
  const [
    { provideRequestDatabase },
    { requestDatabaseClient },
    { resolveWorkspacePrincipalAtEdge },
    { authorizeWorkspace },
  ] = await Promise.all([
    import('./database'),
    import('./effect/database'),
    import('./workspace-principal-edge'),
    import('./workspace-authorization'),
  ])
  // The launch's client is the request's RequestDatabase service: a launch runs inside
  // runWriteRequest, so the scope the client is closed with is the request's.
  const database = await Effect.runPromise(provideRequestDatabase(requestDatabaseClient))
  const environment = runtimeEnvironment()
  // The verified email of the principal this request resolved; null until it resolves.
  let email: string | null = null
  const issue = await createSimDatabaseLaunchIssuer({
    frameOrigin,
    database,
    resolvePrincipal: async (incoming) => {
      const resolution = await resolveWorkspacePrincipalAtEdge(incoming, {
        createTemporary: false,
        database,
        environment,
      })
      if (!resolution || resolution.temporary) return null
      email = resolution.email ?? null
      return resolution.principal
    },
    authorizeWorkspace: async (principal, action, workspaceId) =>
      (await authorizeWorkspace(principal, action, workspaceId, { database })).allowed,
    emailAllowlisted: () => isSimAllowedEmail(email, environment),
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
      const program: Effect.Effect<Response, never, never> = Effect.sync(() =>
        applyDesktopWorkspaceCors(api.configuration(), request, corsOrigins)
      )
      return runRequest(program, { request, mapping: noTypedFailure })
    },
    async launch(request: Request): Promise<Response> {
      const { api, corsOrigins } = boundary(request)
      // A launch stores a single-use code, so it runs to its end even if the client goes away.
      const program: Effect.Effect<Response, never, never> = Effect.promise(async () =>
        applyDesktopWorkspaceCors(await api.launch(request), request, corsOrigins)
      )
      return runWriteRequest(program, { request, mapping: noTypedFailure })
    },
  }
}

const productionRoutes = createSimApiRouteHandlers({
  frameOrigin: () => runtimeEnvironment().ADEA_SIM_ORIGIN,
  trustedHostOrigins: (request) => [new URL(request.url).origin, ...desktopTrustedOrigins()],
  desktopOrigins: () => desktopTrustedOrigins(),
  issue: issueConfiguredSimLaunch,
})

export const simConfiguration = productionRoutes.configuration
export const simLaunch = productionRoutes.launch
