import {
  CONTROL_PLANE_SERVICE_PRINCIPAL_ID,
  controlPlaneCredentialEffect,
  controlPlaneCredentialMode,
  type ControlPlaneScopeIds,
} from './control-plane-credential'
import { runtimeEnvironment } from './effect/runtime-config'
import { controlPlaneFetch, controlPlaneOriginAllowed } from './control-plane-transport'
import { Effect } from 'effect'
import { runEffectPromise } from './effect/promise-boundary'
import { readHttpResponseJsonEffect, scopedHttpResponse } from './effect/http-response'

/**
 * Control Plane project-state initialization (ADR 0013).
 *
 * Creating an Adea project initializes revision 0 of its Control Plane project
 * state, so a cloud execution for that project can validate. The call runs
 * after the project row has committed and never fails or delays project
 * creation: the route schedules it after the response, it has a short
 * timeout, and every failure is logged and swallowed.
 *
 * The idempotency key is fixed per project (`project-state-init:<prj_>`), so
 * any retry replays the original initialization. Both a fresh or replayed
 * `200` and `409 PROJECT_STATE_ALREADY_INITIALIZED` mean the state exists.
 *
 * A deployment without a signing key has no Control Plane credential, so the
 * call is skipped with a debug line.
 *
 * `ensureControlPlaneProjectState` is the lazy path: any future
 * project-scoped Control Plane call (validate, accept, executions) awaits it
 * first, so a project whose post-create initialization failed or predates
 * this change is initialized on first use. A success is remembered per
 * isolate, so the ensure path costs one round trip per project per isolate.
 *
 * No `server-only` marker: Bun-run unit tests import this module directly,
 * and the compiled client-boundary guard keeps `src/server` out of browsers.
 */

export const PROJECT_STATE_INITIALIZE_PATH = '/v1/project-states/initialize'
/** Short: this runs after the response and must not hold the isolate. */
const PROJECT_STATE_INITIALIZE_TIMEOUT_MS = 5000

const contractVersion = { major: 4, minor: 0 } as const
/**
 * sha256 of the canonical empty payload `{}` the contract requires. A constant,
 * so this module needs no node:crypto (it is reachable from the client route
 * graph); a test pins it to the digest.
 */
const EMPTY_PAYLOAD_HASH = '44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a'

export type ProjectStateInitializationOutcome =
  | 'initialized'
  | 'already-initialized'
  | 'skipped'
  | 'failed'

type Environment = Readonly<Record<string, string | undefined>>

export type ProjectStateInitializationDependencies = Readonly<{
  environment?: Environment
  fetch?: typeof fetch
  now?: () => number
  timeoutMs?: number
  log?: (level: 'debug' | 'warn', entry: Readonly<Record<string, unknown>>) => void
}>

const initializedProjects = new Set<string>()

/** Test seam: forgets which projects this isolate has seen initialized. */
export function resetInitializedProjectsForTests(): void {
  initializedProjects.clear()
}

export function projectStateIdempotencyKey(controlPlaneProjectId: string): string {
  return `project-state-init:${controlPlaneProjectId}`
}

/**
 * Initializes the Control Plane project state for one mapped project. Never
 * throws; the outcome is for logs and tests.
 */
export function initializeControlPlaneProjectStateEffect(
  resolveScope: () => Promise<ControlPlaneScopeIds | null>,
  dependencies: ProjectStateInitializationDependencies = {}
): Effect.Effect<ProjectStateInitializationOutcome> {
  return Effect.suspend(() => {
    const environment = dependencies.environment ?? runtimeEnvironment()
    const log = dependencies.log ?? defaultLog
    if (controlPlaneCredentialMode(environment) !== 'scoped') {
      log('debug', {
        event: 'control_plane.project_state.initialize_skipped',
        reason: 'unconfigured',
      })
      return Effect.succeed('skipped' as const)
    }
    let projectId: string | undefined
    return Effect.gen(function* () {
      const credential = yield* controlPlaneCredentialEffect(
        { resolveScope, scopes: ['project-state:initialize'] },
        environment,
        dependencies.now?.()
      )
      projectId = credential.projectId
      if (!projectId) {
        log('warn', { event: 'control_plane.project_state.initialize_failed', reason: 'unmapped' })
        return 'failed'
      }
      if (initializedProjects.has(projectId)) return 'already-initialized'
      const origin = controlPlaneUrl(environment)
      if (!origin) {
        log('warn', {
          event: 'control_plane.project_state.initialize_failed',
          projectId,
          reason: 'unconfigured',
        })
        return 'failed'
      }
      const requestId = identifier('req')
      const initializedProjectId = projectId
      return yield* Effect.scoped(
        Effect.gen(function* () {
          const { response } = yield* scopedHttpResponse((signal) =>
            (dependencies.fetch ?? controlPlaneFetch())(origin, {
              body: JSON.stringify({
                caller: { servicePrincipalId: CONTROL_PLANE_SERVICE_PRINCIPAL_ID },
                commandId: identifier('cmd'),
                contractVersion,
                correlation: { traceId: identifier('trc') },
                idempotencyKey: projectStateIdempotencyKey(initializedProjectId),
                issuedAt: new Date(dependencies.now?.() ?? Date.now()).toISOString(),
                operation: 'project-state.initialize',
                payload: {},
                payloadHash: EMPTY_PAYLOAD_HASH,
                projectId: initializedProjectId,
                requestId,
                workspaceId: credential.workspaceId,
              }),
              headers: {
                Accept: 'application/json',
                Authorization: `Bearer ${credential.token}`,
                'Content-Type': 'application/json',
                'X-Request-ID': requestId,
              },
              method: 'POST',
              signal,
            })
          )
          if (response.ok) {
            initializedProjects.add(initializedProjectId)
            return 'initialized'
          }
          const code = yield* errorCodeEffect(response)
          if (response.status === 409 && code === 'PROJECT_STATE_ALREADY_INITIALIZED') {
            initializedProjects.add(initializedProjectId)
            return 'already-initialized'
          }
          log('warn', {
            event: 'control_plane.project_state.initialize_failed',
            projectId,
            requestId,
            status: response.status,
            ...(code ? { code } : {}),
          })
          return 'failed'
        })
      ).pipe(
        Effect.timeoutOrElse({
          duration: dependencies.timeoutMs ?? PROJECT_STATE_INITIALIZE_TIMEOUT_MS,
          orElse: () =>
            Effect.fail(new DOMException('Project initialization timed out', 'TimeoutError')),
        })
      )
    }).pipe(
      Effect.orDie,
      Effect.catchDefect((error) => {
        // Never the credential or the error body: only what an operator needs to
        // tell a timeout from a misconfigured signer.
        log('warn', {
          event: 'control_plane.project_state.initialize_failed',
          ...(projectId ? { projectId } : {}),
          reason:
            error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')
              ? 'timeout'
              : error instanceof Error && error.name === 'ControlPlaneCredentialError'
                ? 'credential'
                : 'unavailable',
        })
        return Effect.succeed('failed' as const)
      })
    )
  })
}

export function initializeControlPlaneProjectState(
  ...args: Parameters<typeof initializeControlPlaneProjectStateEffect>
): Promise<ProjectStateInitializationOutcome> {
  return runEffectPromise(initializeControlPlaneProjectStateEffect(...args))
}

/**
 * The lazy path for project-scoped Control Plane calls: resolves once the
 * project's state exists. Callers treat `failed` as the Control Plane being
 * unavailable for that project.
 */
export async function ensureControlPlaneProjectState(
  resolveScope: () => Promise<ControlPlaneScopeIds | null>,
  dependencies: ProjectStateInitializationDependencies = {}
): Promise<ProjectStateInitializationOutcome> {
  return initializeControlPlaneProjectState(resolveScope, dependencies)
}

function controlPlaneUrl(environment: Environment): URL | undefined {
  const origin = environment.CONTROL_PLANE_ORIGIN?.trim()
  if (!origin) return undefined
  try {
    const url = new URL(PROJECT_STATE_INITIALIZE_PATH, origin.endsWith('/') ? origin : `${origin}/`)
    if (!controlPlaneOriginAllowed(url, environment)) return undefined
    return url
  } catch {
    return undefined
  }
}

function errorCodeEffect(response: Response): Effect.Effect<string | undefined> {
  return readHttpResponseJsonEffect(response).pipe(
    Effect.map((value) => {
      const body = value as { error?: { code?: unknown }; code?: unknown }
      const code = body?.error?.code ?? body?.code
      return typeof code === 'string' && /^[A-Z0-9_]{1,96}$/u.test(code) ? code : undefined
    }),
    Effect.catch(() => Effect.succeed(undefined))
  )
}

function identifier(prefix: 'cmd' | 'req' | 'trc'): string {
  const bytes = crypto.getRandomValues(new Uint8Array(13))
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
  return `${prefix}_${hex.toUpperCase()}`
}

function defaultLog(level: 'debug' | 'warn', entry: Readonly<Record<string, unknown>>): void {
  const line = JSON.stringify(entry)
  if (level === 'debug') console.debug(line)
  else console.warn(line)
}
