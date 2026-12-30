import { DurableObject, env, waitUntil } from 'cloudflare:workers'
import handler, { createServerEntry } from '@tanstack/solid-start/server-entry'
import { Effect } from 'effect'

import {
  holdsRuntimeInvokeByControlPlaneId,
  prepareDatabaseMetadata,
  readRuntimeNodeServiceTrust,
} from '@adea-ai/db'
import { PI_DEVICE_RELAY_CONNECT_PATH } from '@adea-ai/types/pi-device-relay'

import { movedRemotePath, OCTY_HOME } from '../lib/remote-navigation'
import { WORKSPACE_LANE } from '../lib/workspace-lane'
import { captureWaitUntil } from '../server/background-task'
import { provideRequestDatabase } from '../server/database'
import {
  registerRunner,
  RunnerCount,
  runInRunner,
  servedByOthers,
  serveOnRunner,
} from '../server/request-runner'
import { ROAM_SPENDING_PERSON_PATH, roamSpendingTrust } from '../server/roam-spending-trust'
import {
  readRemoteEntryAccessEffect,
  readWorkspaceEntryAccessEffect,
} from '../server/workspace-entry-access'
import { productionEntryAccessDependencies } from '../server/workspace-principal-edge'
import {
  type WorkerBindings,
  captureWorkerBindings,
  hydrateSecretStoreBindings,
  workerBindings,
} from '../server/worker-bindings'
import { requestDatabaseOpener } from '../server/effect/database'
import { runtimeEnvironment } from '../server/effect/runtime-config'
import { runEffectRequestStep, runWriteRequest } from '../server/effect/boundary'
import { runWithGateRequest } from '../server/gate-request-context'
import { appLinkAssociation } from './app-links.ts'
import {
  documentGate,
  failure,
  finalizeDynamicResponse,
  guestDocumentPolicy,
  guestLinkOrigin,
  guestOriginRequest,
  remoteDocumentPolicy,
  rootDocumentPolicy,
  sessionUnavailableDocument,
  stripEntryAccessHeader,
  withEntryAccess,
  withoutCookies,
} from './http-policy.ts'

// The router and its route tree are evaluated with this module (adea#292). Start imports them
// lazily, on the first request an isolate serves, which spent tens of milliseconds of that
// request's CPU budget: on Workers Free a cold isolate's first request exceeded the 10 ms limit
// on its own. Evaluated here, the work runs when the isolate starts, which the platform bounds by
// its separate startup limit, and Start's own import then finds the module already evaluated.
import './router'

export { ExternalAgentRelay } from './external-agent-relay-object'
export { PasswordHasher } from './password-hasher-object'
export { PiDeviceRelay } from './pi-device-relay-object'
export { SimAuthorityEntrypoint as SimAuthority } from './sim-authority-entrypoint'

// The database's relational schema config is static metadata derived from code, the same for
// every request; derived here it is ready before the first request opens a client (adea#292).
prepareDatabaseMetadata()

/**
 * Worker entry for the TanStack Start host.
 *
 * Cloudflare bindings are captured here for synchronous Hyperdrive
 * resolution, the migration-era dynamic response policy is applied to every
 * response, and every Octy page is gated: a signed-in account (and the allowlist, when one is
 * configured) decides before anything renders. Signed-out visitors are redirected
 * to sign-in, whatever the path; denied accounts render the early-access notice inside the route
 * (the decision travels on an internal header that inbound requests cannot
 * forge because it is stripped first).
 */
const serverEntry = createServerEntry({
  async fetch(request, opts) {
    captureWorkerBindings(env)
    // Post-response work (Control Plane project-state initialization) keeps
    // the isolate alive through the runtime's own `waitUntil`.
    captureWaitUntil(waitUntil)
    // Secrets Store bindings resolve lazily and must land on the process environment
    // before the gate, the auth boundary, or the marketplace proxy read
    // their values; warm resolved values are reused for at most 30 seconds.
    // Text vars and worker secrets are already strings.
    await hydrateSecretStoreBindings(env)
    // The cookieless guest origin (#409 F4), when one is configured: only the guest page and its
    // routes, with no cookie either way.
    const onGuestOrigin = guestOriginRequest(request, guestLinkOrigin(runtimeEnvironment()))
    if (onGuestOrigin instanceof Response) return onGuestOrigin
    if (onGuestOrigin) return withoutCookies(await handleRequest(onGuestOrigin, opts))
    return handleRequest(request, opts)
  },
})

type ServerEntryOptions = Parameters<Parameters<typeof createServerEntry>[0]['fetch']>[1]

async function handleRequest(request: Request, opts: ServerEntryOptions): Promise<Response> {
  if (request.headers.get('x-adea-production-probe') === '1') {
    const { handleProductionProbe } = await import('../server/production-private-probe')
    return handleProductionProbe(request, { environment: runtimeEnvironment() })
  }
  // A machine's Pi relay socket: verified here, then handed to the workspace's relay object. It
  // is a WebSocket upgrade, so it bypasses the document policy and response finalization.
  // The connect path's verifier pulls in the Control Plane contract schemas, which every other
  // request would otherwise evaluate at isolate startup; it loads on the first relay connect.
  if (new URL(request.url).pathname === PI_DEVICE_RELAY_CONNECT_PATH) {
    const { handlePiDeviceRelayConnectEffect } = await import('../server/pi-device-relay-connect')
    // The trust read uses the request's database service, opened on the first read.
    return runWriteRequest(
      provideRequestDatabase(
        Effect.gen(function* () {
          const openDatabase = yield* requestDatabaseOpener
          return yield* handlePiDeviceRelayConnectEffect(request, {
            namespace: workerBindings()?.PI_DEVICE_RELAY,
            readTrust: (keyId) => readRuntimeNodeServiceTrust(openDatabase(), keyId),
          })
        })
      ),
      { request, mapping: (error: never): Response => error }
    )
  }
  // Control Plane asks whether a person may still spend for a workspace. Its verifier loads the same
  // heavy schemas as the relay's. Not configured, it answers 404 like any unknown path.
  if (new URL(request.url).pathname === ROAM_SPENDING_PERSON_PATH) {
    const { handleRoamSpendingPersonEffect } = await import('../server/roam-spending-person')
    return runWriteRequest(
      provideRequestDatabase(
        Effect.gen(function* () {
          const openDatabase = yield* requestDatabaseOpener
          return yield* handleRoamSpendingPersonEffect(request, {
            trust: roamSpendingTrust(runtimeEnvironment()),
            allowed: (workspaceId, userId) =>
              holdsRuntimeInvokeByControlPlaneId(openDatabase(), workspaceId, userId),
          })
        })
      ),
      { request, mapping: (error: never): Response => error }
    )
  }
  // A desktop's push-nudge WebSocket for an external agent link (#387): verified via the same
  // account principal gate as /replies, then handed to the link's Durable Object. Bypasses document
  // policy and response finalization because it returns a 101 WebSocket upgrade.
  if (request.method === 'GET' && request.headers.get('upgrade')?.toLowerCase() === 'websocket') {
    const { matchExternalAgentStreamPath } = await import('../server/external-agent-relay')
    const connectionId = matchExternalAgentStreamPath(new URL(request.url).pathname)
    if (connectionId) {
      const { externalAgentRouteMapping, externalAgentStreamProgram } =
        await import('../server/effect/external-agents')
      return runWriteRequest(externalAgentStreamProgram(request, connectionId), {
        request,
        mapping: externalAgentRouteMapping(request),
      })
    }
  }
  const appLinks = appLinkAssociation(request, runtimeEnvironment())
  if (appLinks) return appLinks
  // OAuth discovery for provider connectors signing in to Adea's MCP server (#387). Loaded on
  // first use so the relay's crypto stays out of isolate startup.
  if (new URL(request.url).pathname.startsWith('/.well-known/oauth-')) {
    const { externalAgentWellKnownResponse } = await import('../server/external-agent-oauth')
    const known = externalAgentWellKnownResponse(request)
    if (known) return known
  }
  try {
    const remote = remoteDocumentPolicy(request)
    if (remote) return remote
    const rejected = rootDocumentPolicy(request)
    if (rejected) return rejected

    const stripped = stripEntryAccessHeader(request)
    const { pathname, search } = new URL(stripped.url)
    let forwarded = stripped
    let gateCookies: string[] = []
    const readable = stripped.method === 'GET' || stripped.method === 'HEAD'
    // Links in mail, bookmarks and older desktop versions name Octy's earlier paths.
    const moved = readable ? movedRemotePath(pathname) : null
    if (moved)
      return new Response(null, {
        status: 307,
        headers: { 'Cache-Control': 'private, no-store', Location: `${moved}${search}` },
      })
    const gated = readable ? documentGate(pathname, WORKSPACE_LANE) : null
    if (gated) {
      // Start's request storage does not exist yet at entry time, so the gate
      // reads the session through its own request-bound context and returns
      // any refreshed session cookie for this response.
      const gate = await runWithGateRequest(stripped, () =>
        runEffectRequestStep(
          gated === 'workspace'
            ? readWorkspaceEntryAccessEffect(
                productionEntryAccessDependencies(runtimeEnvironment())
              )
            : readRemoteEntryAccessEffect(productionEntryAccessDependencies(runtimeEnvironment()))
        )
      )
      gateCookies = gate.cookies
      if (gate.result === 'unavailable') return sessionUnavailableDocument(stripped, gateCookies)
      // On octy.ink the root is only a way in: it opens Home.
      const octyRoot = gated === 'octy' && pathname === '/'
      if (gate.result === 'sign-in' || octyRoot) {
        // Carry the requested page and search through sign-in so a deep link
        // still resolves after authenticating. Only same-origin documents are
        // gated, so the target is same-origin by construction and the sign-in
        // page re-validates it anyway.
        const target = octyRoot ? OCTY_HOME : `${pathname}${search}`
        const headers = new Headers({
          'Cache-Control': 'private, no-store',
          Location:
            gate.result === 'sign-in'
              ? `/auth/sign-in?returnTo=${encodeURIComponent(target)}`
              : target,
        })
        for (const cookie of gateCookies) headers.append('Set-Cookie', cookie)
        return new Response(null, { status: 307, headers })
      }
      forwarded = withEntryAccess(stripped, gate.result)
    }

    // The guest link page (#409) gets its own strict CSP and is never framed.
    const rendered = guestDocumentPolicy(await handler.fetch(forwarded, opts), stripped)
    if (gateCookies.length) {
      // A rotated provider session must still reach the browser: append the
      // gate's cookies alongside whatever the document render set.
      const headers = new Headers(rendered.headers)
      for (const cookie of gateCookies) headers.append('Set-Cookie', cookie)
      const rebuilt = new Response(rendered.body, {
        status: rendered.status,
        statusText: rendered.statusText,
        headers,
      })
      return await finalizeDynamicResponse(rebuilt, stripped)
    }
    return await finalizeDynamicResponse(rendered, stripped)
  } catch (error) {
    // Fail closed, but keep the cause in Workers observability: an operator
    // needs the stack to tell a provider outage from a code defect.
    console.error(
      JSON.stringify({
        event: 'workspace_entry_failure',
        message: error instanceof Error ? error.message : String(error),
        stack: error instanceof Error ? error.stack : undefined,
      })
    )
    return failure(503, 'Workspace entry is temporarily unavailable')
  }
}

/**
 * Serves requests with the same handler as the Worker, on a Durable Object's own CPU budget
 * (`src/server/request-runner.ts`). It is reached only through the Worker's binding, and it stores
 * nothing but the day's request count and version names: every request is authenticated, authorized
 * and answered as the Worker would.
 */
export class RequestRunner extends DurableObject {
  readonly #count = new RunnerCount(this.ctx.storage, (day) => {
    const { runners, name } = this.#runner()
    return runners && name ? servedByOthers(runners, name, day) : Promise.resolve(0)
  })

  constructor(ctx: DurableObjectState, workerEnv: Cloudflare.Env) {
    super(ctx, workerEnv)
    void ctx.blockConcurrencyWhile(() => this.#count.load())
  }

  #runner() {
    const { REQUEST_RUNNER: runners, CF_VERSION_METADATA: version } = runnerBindings(this.env)
    return { runners, version, name: this.ctx.id.name }
  }

  override fetch(request: Request): Promise<Response> {
    const { name, version } = this.#runner()
    return runInRunner({ name, version, count: this.#count }, () => serverEntry.fetch(request))
  }

  registerToday(day: number, name: string): Promise<readonly string[]> {
    return registerRunner(this.ctx.storage, day, name)
  }

  servedOn(day: number): number {
    return this.#count.on(day)
  }
}

const runnerBindings = (bindings: unknown) =>
  bindings as Pick<WorkerBindings, 'REQUEST_RUNNER' | 'CF_VERSION_METADATA'>

/** Hands the request to a runner object, or serves it here when no runner does. */
async function fetchOnRunner(request: Request): Promise<Response> {
  // The guest origin never touches a Durable Object (docs/specs/guest-access-threat-model.md).
  const guestOrigin = guestLinkOrigin(runtimeEnvironment())
  if (guestOrigin && new URL(request.url).host === new URL(guestOrigin).host)
    return serverEntry.fetch(request)
  const { REQUEST_RUNNER: runners, CF_VERSION_METADATA: version } = runnerBindings(env)
  let served: Response | Request
  try {
    served = await serveOnRunner(request, runners, version)
  } catch {
    // The runner may have run this write, or its body is gone; it is never sent twice.
    return failure(503, 'Workspace entry is temporarily unavailable')
  }
  return served instanceof Response ? served : serverEntry.fetch(served)
}

export default {
  fetch: fetchOnRunner,
  /**
   * The hourly cron (`triggers` in wrangler.jsonc and cloudflare.config.ts): sweeps ended guest
   * links so their ciphertext does not outlive expiry on an idle relay (adea#409, F1), and sends the
   * notification summaries that quiet hours held back (adea#431). Loaded on
   * first use, like the relay connect path, so it adds nothing to isolate startup.
   */
  async scheduled(_controller: unknown, workerEnv: unknown): Promise<void> {
    captureWorkerBindings(workerEnv)
    await hydrateSecretStoreBindings(workerEnv)
    const [{ runScheduledGuestShareSweep }, { runScheduledPush }, files] = await Promise.all([
      import('../server/guest-share-sweep'),
      import('../server/push/notify'),
      import('../server/external-agent-files-sweep'),
    ])
    // Each runs whatever becomes of the other; a failure still fails the run, so it shows.
    const runs = await Promise.allSettled([
      runScheduledGuestShareSweep(),
      runScheduledPush(),
      files.runScheduledExternalAgentFileSweep(),
    ])
    for (const run of runs) if (run.status === 'rejected') throw run.reason
  },
}
