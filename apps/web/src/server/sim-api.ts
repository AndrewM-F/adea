import { Effect } from 'effect'

import { runRequest, runWriteRequest, settledStep } from './effect/boundary'
import { runtimeEnvironment } from './effect/runtime-config'
import { applyDesktopWorkspaceCors, desktopTrustedOrigins } from './desktop-workspace'
import { createSimDatabaseLaunchIssuerEffect } from './sim-launch-service'
import { isSimAllowedEmail } from './sim-email-allowlist'
import { createSimApiEffect } from './sim-http'
import type { SimLaunchIssueResult } from '@adea-ai/spatial/sim-bridge'

type SimApiIssuer = (
  request: Request,
  body: unknown,
  frameOrigin: string | null | undefined
) => Promise<SimLaunchIssueResult>

/** Production adapters are loaded only after createSimApi admits the request. */
function issueConfiguredSimLaunchEffect(
  request: Request,
  body: unknown,
  frameOrigin: string | null | undefined
): Effect.Effect<SimLaunchIssueResult> {
  return Effect.gen(function* () {
    const [
      { provideRequestDatabase },
      { requestDatabaseClient },
      { resolveWorkspacePrincipalAtEdgeEffect },
      { authorizeWorkspaceEffect },
    ] = yield* Effect.all(
      [
        settledStep(() => import('./database')),
        settledStep(() => import('./effect/database')),
        settledStep(() => import('./workspace-principal-edge')),
        settledStep(() => import('./workspace-authorization')),
      ],
      { concurrency: 'unbounded' }
    )
    // The launch's client is the request's RequestDatabase service: a launch runs inside
    // runWriteRequest, so the scope the client is closed with is the request's.
    const database = yield* provideRequestDatabase(requestDatabaseClient)
    const environment = runtimeEnvironment()
    // The verified email of the principal this request resolved; null until it resolves.
    let email: string | null = null
    const issue = yield* createSimDatabaseLaunchIssuerEffect({
      frameOrigin,
      database,
      resolvePrincipal: (incoming) =>
        Effect.gen(function* () {
          const resolution = yield* resolveWorkspacePrincipalAtEdgeEffect(incoming, {
            createTemporary: false,
            database,
            environment,
          })
          if (!resolution || resolution.temporary) return null
          email = resolution.email ?? null
          return resolution.principal
        }),
      authorizeWorkspace: (principal, action, workspaceId) =>
        authorizeWorkspaceEffect(principal, action, workspaceId, { database }).pipe(
          Effect.map((decision) => decision.allowed)
        ),
      emailAllowlisted: () => isSimAllowedEmail(email, environment),
    })
    return yield* issue(request, body)
  })
}

/**
 * The Sim routes answer every outcome with a response built by `createSimApi`, so their programs have
 * no typed failure. The mapping is therefore unreachable; `never` keeps that checked by the types.
 */
const noTypedFailure = (error: never): Response => error

/** Request handlers for the browser launch boundary, with authority kept behind an injected composition. */
type SimApiRouteOptions = {
  frameOrigin: () => string | null | undefined
  trustedHostOrigins: (request: Request) => readonly string[]
  /** The desktop origins whose CORS echo is allowed. Read at the boundary, before any program runs. */
  desktopOrigins?: () => readonly string[]
  issue: SimApiIssuer
  /** Only disposable loopback fixtures may set this. Production leaves it false. */
  allowLoopbackHttp?: boolean
}

function createSimApiRouteHandlersEffect(
  options: Omit<SimApiRouteOptions, 'issue'> & {
    issue: (
      request: Request,
      body: unknown,
      frameOrigin: string | null | undefined
    ) => Effect.Effect<SimLaunchIssueResult>
  }
) {
  // Every environment read happens here, synchronously, before the request's program starts.
  const boundary = (request: Request) => {
    const frameOrigin = options.frameOrigin()
    const trustedHostOrigins = options.trustedHostOrigins(request)
    const corsOrigins = (options.desktopOrigins ?? (() => desktopTrustedOrigins()))()
    const api = createSimApiEffect({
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
    launch(request: Request): Promise<Response> {
      const { api, corsOrigins } = boundary(request)
      // A launch stores a single-use code, so it runs to its end even if the client goes away.
      const program = api
        .launch(request)
        .pipe(Effect.map((answer) => applyDesktopWorkspaceCors(answer, request, corsOrigins)))
      return runWriteRequest(program, { request, mapping: noTypedFailure })
    },
  }
}

export function createSimApiRouteHandlers(options: SimApiRouteOptions) {
  return createSimApiRouteHandlersEffect({
    ...options,
    issue: (request, body, origin) => settledStep(() => options.issue(request, body, origin)),
  })
}

const productionRoutes = createSimApiRouteHandlersEffect({
  frameOrigin: () => runtimeEnvironment().ADEA_SIM_ORIGIN,
  trustedHostOrigins: (request) => [new URL(request.url).origin, ...desktopTrustedOrigins()],
  desktopOrigins: () => desktopTrustedOrigins(),
  issue: issueConfiguredSimLaunchEffect,
})

export const simConfiguration = productionRoutes.configuration
export const simLaunch = productionRoutes.launch
