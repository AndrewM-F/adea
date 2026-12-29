/**
 * Cloudflare bindings captured by the Worker entry before any request is
 * handled, replacing the OpenNext `getCloudflareContext()` integration. The
 * capture is synchronous so database-connection resolution keeps its existing
 * synchronous contract; outside the Worker (Bun tests, scripts) nothing is
 * captured and resolution falls back to process environment variables.
 *
 * No `server-only` marker here (or in request-scope): both are imported by
 * Bun-run unit tests, where that package's default entry throws. The compiled
 * client-boundary guard keeps these modules out of browser bundles instead.
 */
import type { ExternalAgentRelayNamespace } from './external-agent-relay'
import type { PasswordHasherNamespace } from './password-hasher'
import type { RelayNamespace } from './pi-device-relay'
import type { RequestRunnerNamespace } from './request-runner'
import { Data, Effect } from 'effect'
import { runEffectPromise } from './effect/promise-boundary'

/** A Workers rate-limiting binding (`ratelimits` in wrangler.jsonc). */
export type GuestShareLimiter = {
  limit(options: { key: string }): Promise<{ success: boolean }>
}

export interface WorkerBindings {
  AUTH_HYPERDRIVE?: Pick<Hyperdrive, 'connectionString'>
  /** One relay object per Control Plane workspace (`server/pi-device-relay`). */
  PI_DEVICE_RELAY?: RelayNamespace
  /** One push-nudge relay object per external agent link (`server/external-agent-relay`). */
  EXTERNAL_AGENT_RELAY?: ExternalAgentRelayNamespace
  /** Better Auth's scrypt, off the request's CPU budget (`server/password-hasher`). */
  PASSWORD_HASHER?: PasswordHasherNamespace
  /** The objects that serve requests, off the Worker's CPU budget (`server/request-runner`). */
  REQUEST_RUNNER?: RequestRunnerNamespace
  /** The deployed version, which names its runner object. */
  CF_VERSION_METADATA?: { id?: string }
  AUTH_EMAIL?: SendEmail
  HYPERDRIVE?: { connectionString?: string | undefined }
  /**
   * The per-address budgets of the guest link routes (#409), of registering an external agent's
   * OAuth client and of creating a guest identity (`takeAddressRequest` in `server/effect/guest-shares`).
   */
  GUEST_SHARE_LIMITER?: GuestShareLimiter
  /** The Workers VPC service that reaches the Control Plane privately (`server/control-plane-transport`). */
  CONTROL_PLANE_API?: { fetch: typeof fetch }
}

let bindings: WorkerBindings | undefined

export function captureWorkerBindings(env: unknown): void {
  bindings = env as WorkerBindings
}

export function workerBindings(): WorkerBindings | undefined {
  return bindings
}

type SecretsStoreBinding = { get(): Promise<string> }

/**
 * Secrets Store bindings surface on `env` as lazy clients with `get()`, not
 * as strings, so `process.env` never sees their values on its own. Preview
 * environments use these bindings and hydrate them before handlers run.
 * Production script secrets and text vars are already strings and are left
 * untouched.
 */
function isSecretsStoreBinding(value: unknown): value is SecretsStoreBinding {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { get?: unknown }).get === 'function' &&
    // Durable Object namespaces, KV namespaces and R2 buckets have a `get` too, taking an id or a
    // key. Calling one with no argument only throws, on every request.
    !('idFromName' in value) &&
    !('put' in value)
  )
}

/** Bound secret rotation staleness while avoiding a store read on every request. */
export const SECRET_BINDING_CACHE_MS = 30_000

class SecretBindingReadFailure extends Data.TaggedError('SecretBindingReadFailure')<{}> {}

export function createSecretBindingHydratorEffect(now: () => number = Date.now) {
  // Only resolved configuration strings are shared. Request-owned I/O promises
  // must not be retained across Worker invocations. A new binding object gets a
  // new entry, and a rejected/expired read never falls back to a cached value.
  const cache = new WeakMap<SecretsStoreBinding, { value: string; expiresAt: number }>()
  const latestRead = new WeakMap<SecretsStoreBinding, number>()
  const latestHydration = new Map<string, number>()
  let generation = 0
  // Latest-started read wins each binding's cache; latest-started hydration
  // wins each environment name, even if its binding object was replaced.
  // Only counters and resolved strings survive an invocation, never promises.
  return (env: unknown): Effect.Effect<void> =>
    Effect.suspend(() => {
      if (typeof env !== 'object' || env === null) return Effect.void
      return Effect.forEach(
        Object.entries(env as Record<string, unknown>),
        ([name, binding]) =>
          Effect.suspend(() => {
            if (!isSecretsStoreBinding(binding)) return Effect.void
            const current = ++generation
            latestHydration.set(name, current)
            const invalidate = Effect.sync(() => {
              if (latestRead.get(binding) === current) cache.delete(binding)
              if (latestHydration.get(name) === current) delete process.env[name]
            })
            return Effect.gen(function* () {
              const cached = cache.get(binding)
              if (cached && cached.expiresAt > now()) {
                process.env[name] = cached.value
                return
              }
              latestRead.set(binding, current)
              // Secrets Store has no abort port; its accepted read settles before this invocation closes.
              const value = yield* Effect.uninterruptible(
                Effect.tryPromise({
                  try: () => binding.get(),
                  catch: () => new SecretBindingReadFailure(),
                })
              )
              if (typeof value !== 'string') return yield* new SecretBindingReadFailure()
              if (latestRead.get(binding) === current)
                cache.set(binding, { value, expiresAt: now() + SECRET_BINDING_CACHE_MS })
              if (latestHydration.get(name) === current) process.env[name] = value
            }).pipe(
              // The consuming guard returns its existing "not configured" response;
              // no store error or secret value enters a log or response.
              Effect.onInterrupt(() => invalidate),
              Effect.catch(() => invalidate),
              Effect.catchDefect(() => invalidate)
            )
          }),
        { concurrency: 'unbounded', discard: true }
      )
    })
}

export function createSecretBindingHydrator(now: () => number = Date.now) {
  const hydrate = createSecretBindingHydratorEffect(now)
  return (env: unknown): Promise<void> => runEffectPromise(hydrate(env))
}

export const hydrateSecretStoreBindingsEffect = createSecretBindingHydratorEffect()
export const hydrateSecretStoreBindings = (env: unknown): Promise<void> =>
  runEffectPromise(hydrateSecretStoreBindingsEffect(env))
