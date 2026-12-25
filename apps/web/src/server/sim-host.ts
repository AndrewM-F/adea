import type {
  SimEntitlementVerdict,
  SimSessionExchangeResponse,
  SimSessionRecord,
  SimSurface,
} from '@adea-ai/spatial/sim-bridge'
import { Cause, Effect } from 'effect'

import { keepAliveUntil } from './background-task'
import { runEffectPromise, settledStep } from './effect/promise-boundary'
import {
  createSimHostConfiguration,
  entrySurface,
  isRetiredEntry,
  type SimHostConfigurationInput,
} from './sim-host-config'
import { simJsonBodyEffect } from './sim-http'

export type SimPrivateAsset = { body: BodyInit; contentType: string }

/**
 * The trusted context of a live session row. The store resolves it from the stored row after the digest,
 * expiry and revocation checks. Nothing in the request can supply or change it.
 */
export type SimTrustedSession = SimSessionRecord & Readonly<{ workspaceId: string }>

/** The context every private asset read carries, so a read cannot target another workspace or surface. */
export type SimAssetContext = Readonly<{ workspaceId: string; surface: SimSurface }>

/**
 * Separately hosted HTTP boundary. Asset storage never has a public bypass. The configuration is validated
 * before anything is served; a missing or malformed value throws instead of falling back to a default.
 */
/** The public frame document's stylesheet: layout, plus a colour scheme that follows the host. */
const SIM_FRAME_CSS =
  ':root{color-scheme:light dark}:root[data-theme=light]{color-scheme:light}:root[data-theme=dark]{color-scheme:dark}html,body,#sim{width:100%;height:100%;margin:0;overflow:hidden}body{color:var(--foreground,CanvasText)}'

export function createSimHostEffect(
  options: SimHostConfigurationInput & {
    frameScript: string
    exchange: (body: unknown) => Promise<SimSessionExchangeResponse>
    session: (value: string) => Promise<SimTrustedSession | null>
    /** Explicit entitlement for the workspace and surface. Anything but 'entitled' serves no private asset. */
    entitlement: (
      context: SimAssetContext
    ) =>
      | Promise<SimEntitlementVerdict>
      | SimEntitlementVerdict
      | Effect.Effect<SimEntitlementVerdict>
    readAsset: (
      path: string,
      context: SimAssetContext
    ) => Promise<SimPrivateAsset | null> | Effect.Effect<SimPrivateAsset | null>
    readAuthorizedAsset?: (
      sessionValue: string,
      path: string,
      context: SimAssetContext
    ) => Promise<SimPrivateAsset | null> | Effect.Effect<SimPrivateAsset | null>
    now?: () => number
  }
) {
  const config = createSimHostConfiguration(options)
  if (typeof options.frameScript !== 'string') throw new Error('Hosted Sim needs a frame script')
  if (typeof options.entitlement !== 'function')
    throw new Error('Hosted Sim needs an entitlement boundary')
  const origin = config.origin
  const parents = config.parentOrigins
  const headers = {
    'cache-control': 'private, no-store',
    'referrer-policy': 'no-referrer',
    'x-content-type-options': 'nosniff',
    'content-security-policy': `default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self'; img-src 'self' blob: data:; connect-src 'self' blob:; worker-src 'self' blob:; frame-ancestors ${parents.join(' ')}`,
  }
  const json = (body: unknown, status = 200) => Response.json(body, { status, headers })
  return (request: Request): Effect.Effect<Response> =>
    Effect.scoped(
      Effect.gen(function* () {
        const url = new URL(request.url)
        if (url.origin !== origin) return new Response(null, { status: 403, headers })
        if (request.method === 'POST' && url.pathname === '/session') {
          if (request.headers.get('origin') !== origin)
            return new Response(null, { status: 403, headers })
          const body = yield* simJsonBodyEffect(request)
          return yield* Effect.gen(function* () {
            // The SDK can atomically spend a code and persist a session, but has no abort port.
            // Finish that durable operation before the Worker is allowed to close its stores.
            const exchanged = yield* Effect.uninterruptible(
              Effect.promise(() => options.exchange(body))
            )
            const response = json(exchanged.body)
            if (exchanged.setCookie) response.headers.set('set-cookie', exchanged.setCookie)
            return response
          }).pipe(
            Effect.catchCause((cause) =>
              Cause.hasInterrupts(cause)
                ? Effect.failCause(cause)
                : Effect.succeed(json({ status: 'unavailable' }, 503))
            )
          )
        }
        if (request.method !== 'GET') return new Response(null, { status: 405, headers })
        if (url.pathname === '/frame')
          return new Response(
            // UI SDK treats this empty marker as a request to use constructable stylesheets.
            // The frame policy continues to forbid inline style elements.
            '<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark"><meta property="csp-nonce"><title>Agent Sim</title><link rel="stylesheet" href="/frame.css"></head><body><div id="sim"></div><script type="module" src="/frame.js"></script></body></html>',
            { headers: { ...headers, 'content-type': 'text/html; charset=utf-8' } }
          )
        if (url.pathname === '/frame.css')
          // The frame bootstrap sets the host's theme (`.dark`, `data-theme`, `color-scheme`) on the
          // root; until it does, the system preference decides. The engine's own stylesheet carries
          // the design tokens that key on `.dark`.
          return new Response(SIM_FRAME_CSS, {
            headers: { ...headers, 'content-type': 'text/css' },
          })
        if (url.pathname === '/frame.js')
          return new Response(options.frameScript, {
            headers: { ...headers, 'content-type': 'text/javascript' },
          })
        if (url.pathname === '/configuration')
          return json({
            parentOrigins: parents,
            allowLoopbackHttp: config.allowLoopbackHttp,
            assetPrefix: config.assetPrefix,
            entryFiles: config.entryFiles,
          })
        if (!url.pathname.startsWith(config.assetPrefix))
          return new Response(null, { status: 404, headers })
        const cookies = (request.headers.get('cookie') ?? '')
          .split(';')
          .map((value) => value.trim())
        const values = cookies
          .filter((value) => value.startsWith('__Host-adea-sim='))
          .map((value) => value.slice('__Host-adea-sim='.length))
        if (values.length !== 1 || !/^[A-Za-z0-9_-]{32,128}$/.test(values[0]!))
          return new Response(null, { status: 401, headers })
        return yield* Effect.gen(function* () {
          const session = yield* Effect.uninterruptible(
            Effect.promise(() => options.session(values[0]!))
          )
          const at = (options.now ?? Date.now)()
          if (
            !session ||
            typeof session.workspaceId !== 'string' ||
            session.workspaceId.length === 0 ||
            !Number.isFinite(at) ||
            !Number.isFinite(session.expiresAt) ||
            session.expiresAt <= at
          )
            return new Response(null, { status: 401, headers })
          // Only the stored row decides the workspace and surface. Query strings and headers are never consulted.
          const context: SimAssetContext = {
            workspaceId: session.workspaceId,
            surface: session.surface,
          }
          const path = decodeURIComponent(url.pathname.slice(config.assetPrefix.length))
          if (
            !path ||
            path.includes('\\') ||
            path.includes('\0') ||
            path.split('/').some((part) => part === '.' || part === '..' || part === '')
          )
            return new Response(null, { status: 404, headers })
          const surface = entrySurface(config, path)
          if (surface && surface !== session.surface)
            return new Response(null, { status: 403, headers })
          // A renamed surface's old entry must not stay reachable as an ordinary shared asset.
          if (isRetiredEntry(config, path)) return new Response(null, { status: 404, headers })
          // No private read happens unless the injected entitlement says the workspace and surface may launch.
          const verdict = yield* simPort(() => options.entitlement(context))
          if (verdict !== 'entitled')
            return new Response(null, {
              status: verdict === 'not_entitled' ? 403 : verdict === 'unauthenticated' ? 401 : 503,
              headers,
            })
          // The entitlement check can outlast the session, so the clock is read again before any private read.
          const confirmed = (options.now ?? Date.now)()
          if (!Number.isFinite(confirmed) || session.expiresAt <= confirmed)
            return new Response(null, { status: 401, headers })
          const delivery = yield* Effect.acquireRelease(
            simPort(() =>
              options.readAuthorizedAsset
                ? options.readAuthorizedAsset(values[0]!, path, context)
                : options.readAsset(path, context)
            ).pipe(Effect.map((asset) => ({ asset, transferred: false }))),
            (owned) =>
              Effect.sync(() => {
                if (owned.asset && !owned.transferred) {
                  try {
                    const cancelled = new Response(owned.asset.body).body?.cancel()
                    if (cancelled) keepAliveUntil(cancelled.catch(() => undefined))
                  } catch {
                    // An unusable body is already refused by the private-delivery program.
                  }
                }
              })
          )
          const answer = delivery.asset
            ? new Response(delivery.asset.body, {
                headers: { ...headers, 'content-type': delivery.asset.contentType },
              })
            : new Response(null, { status: 404, headers })
          delivery.transferred = true
          return answer
        }).pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterrupts(cause)
              ? Effect.failCause(cause)
              : Effect.succeed(new Response(null, { status: 503, headers }))
          )
        )
      })
    )
}

/** Owned programs compose directly; native SDK and storage ports settle before scope closure. */
function simPort<A>(evaluate: () => A | PromiseLike<A> | Effect.Effect<A>): Effect.Effect<A> {
  return Effect.suspend(() => {
    const program = evaluate()
    return Effect.isEffect(program) ? program : settledStep(async () => program)
  })
}

/** Fetch and framework callers keep their Promise handler. */
export function createSimHost(options: Parameters<typeof createSimHostEffect>[0]) {
  const handle = createSimHostEffect(options)
  return (request: Request): Promise<Response> => runEffectPromise(handle(request))
}
