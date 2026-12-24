import { runtimeEnvironment } from './effect/runtime-config'
const DESKTOP_CLIENT = 'desktop'
// The Electrobun shell serves the client from a fixed loopback port; that page
// origin is the live desktop origin. The Vite dev-server origin stays trusted
// for local development.
const DESKTOP_SHELL_ORIGIN = 'http://127.0.0.1:4789'
const PRODUCTION_DESKTOP_ORIGINS = Object.freeze([DESKTOP_SHELL_ORIGIN])
const DEVELOPMENT_DESKTOP_ORIGIN = 'http://127.0.0.1:1420'
// The live development desktop (`bun run desktop:live`, Adea (Dev)) runs its
// shell on its own fixed loopback port so it can sit beside an installed Adea.
const LIVE_DESKTOP_ORIGIN = 'http://127.0.0.1:4799'

// The parsed list for the last configured value (adea#324): a request asks for it about three
// times, and the value only changes with a deploy. An invalid value throws and is never kept.
let parsedOrigins:
  | Readonly<{ configured: string | undefined; origins: readonly string[] }>
  | undefined

export function desktopTrustedOrigins(environment: NodeJS.ProcessEnv = runtimeEnvironment()) {
  const value = environment.DESKTOP_AUTH_TRUSTED_ORIGINS
  if (parsedOrigins && parsedOrigins.configured === value) return parsedOrigins.origins
  const origins = parseTrustedOrigins(value)
  parsedOrigins = Object.freeze({ configured: value, origins })
  return origins
}

function parseTrustedOrigins(value: string | undefined) {
  const configured = value
    ?.split(',')
    .map((origin) => origin.trim())
    .filter(Boolean)
  const origins = configured?.length
    ? [...configured, DEVELOPMENT_DESKTOP_ORIGIN, LIVE_DESKTOP_ORIGIN]
    : [...PRODUCTION_DESKTOP_ORIGINS, DEVELOPMENT_DESKTOP_ORIGIN, LIVE_DESKTOP_ORIGIN]
  if (
    origins.some(
      (origin) =>
        origin.includes('*') ||
        origin.includes('@') ||
        origin.endsWith('/') ||
        !/^https?:\/\/[A-Za-z0-9.:[\]-]+$/u.test(origin)
    )
  ) {
    throw new Error('Desktop auth trusted origins are invalid')
  }
  return Object.freeze([...new Set(origins)])
}

function markedDesktopRequest(request: Request) {
  return request.headers.get('x-adea-client') === DESKTOP_CLIENT
}

export function trustedDesktopWorkspaceRequest(
  request: Request,
  trustedOrigins: readonly string[]
) {
  return (
    markedDesktopRequest(request) && trustedOrigins.includes(request.headers.get('origin') ?? '')
  )
}

export function rejectUntrustedDesktopWorkspaceRequest(
  request: Request,
  trustedOrigins: readonly string[]
): Response | null {
  if (!markedDesktopRequest(request) || trustedDesktopWorkspaceRequest(request, trustedOrigins)) {
    return null
  }
  return Response.json(
    { code: 'workspace_unavailable', message: 'Workspace unavailable' },
    { headers: { 'cache-control': 'no-store', vary: 'Origin' }, status: 403 }
  )
}

export function desktopWorkspacePreflight(request: Request, trustedOrigins: readonly string[]) {
  const origin = request.headers.get('origin') ?? ''
  if (!trustedOrigins.includes(origin)) {
    return Response.json(
      { code: 'workspace_unavailable', message: 'Workspace unavailable' },
      { headers: { 'cache-control': 'no-store', vary: 'Origin' }, status: 403 }
    )
  }
  return new Response(null, {
    status: 204,
    headers: {
      'access-control-allow-headers':
        'Adea-Sync-Signature, Authorization, Content-Type, Idempotency-Key, If-None-Match, X-Adea-Client, X-Adea-Desktop-Session, X-Adea-Temporary-Session',
      'access-control-allow-methods': 'GET, POST, OPTIONS',
      'access-control-allow-origin': origin,
      'access-control-max-age': '600',
      'cache-control': 'no-store',
      vary: 'Origin',
    },
  })
}

export function applyDesktopWorkspaceCors(
  response: Response,
  request: Request,
  trustedOrigins: readonly string[]
) {
  if (!trustedDesktopWorkspaceRequest(request, trustedOrigins)) return response
  response.headers.set('access-control-allow-origin', request.headers.get('origin')!)
  const vary = response.headers.get('vary')
  response.headers.set('vary', vary ? `${vary}, Origin` : 'Origin')
  // The desktop reads across origins, where a script sees `Retry-After` only when it is exposed.
  if (response.headers.has('retry-after'))
    response.headers.set('access-control-expose-headers', 'Retry-After')
  return response
}

/** The desktop origin guard. The Effect authority passes the request's `RuntimeConfig` environment. */
export function guardDesktopWorkspaceRequest(request: Request, environment?: NodeJS.ProcessEnv) {
  return rejectUntrustedDesktopWorkspaceRequest(request, desktopTrustedOrigins(environment))
}

export function handleDesktopWorkspacePreflight(request: Request) {
  return desktopWorkspacePreflight(request, desktopTrustedOrigins())
}

export function withDesktopWorkspaceCors(response: Response, request: Request) {
  return applyDesktopWorkspaceCors(response, request, desktopTrustedOrigins())
}
