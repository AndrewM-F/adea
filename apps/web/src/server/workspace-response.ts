import { withSealedTextPlaceholders } from '@adea-ai/types'

import type { WorkspacePrincipalResolution } from './workspace-principal'
import {
  desktopTrustedOrigins,
  trustedDesktopWorkspaceRequest,
  withDesktopWorkspaceCors,
} from './desktop-workspace'
import { TEMPORARY_SESSION_COOKIE } from './temporary-session'

function temporarySessionCookie(value: string, expires: Date, request: Request): string {
  // Mirrors the Set-Cookie serialization Next's response cookies produced for
  // this attribute set: value, Path, Expires, HttpOnly, SameSite, Secure.
  const attributes = [
    `${TEMPORARY_SESSION_COOKIE}=${value}`,
    'Path=/',
    `Expires=${expires.toUTCString()}`,
    'HttpOnly',
    'SameSite=Lax',
    ...(new URL(request.url).protocol === 'https:' ? ['Secure'] : []),
  ]
  return attributes.join('; ')
}

function expiredTemporarySessionCookie(): string {
  return [
    `${TEMPORARY_SESSION_COOKIE}=`,
    'Path=/',
    'Max-Age=0',
    `Expires=${new Date(0).toUTCString()}`,
  ].join('; ')
}

function withSessionHeaders(
  response: Response,
  resolution: WorkspacePrincipalResolution,
  request: Request
) {
  const desktopRequest = trustedDesktopWorkspaceRequest(request, desktopTrustedOrigins())
  if (resolution.createdCredential && resolution.expiresAt && !desktopRequest) {
    response.headers.append(
      'set-cookie',
      temporarySessionCookie(resolution.createdCredential, resolution.expiresAt, request)
    )
  } else if (resolution.clearTemporaryCredential) {
    response.headers.append('set-cookie', expiredTemporarySessionCookie())
  }
  return withDesktopWorkspaceCors(response, request)
}

/** Whether the client opens sealed names and texts itself (`SEALED_TEXT_ACCEPT`). */
export function readsSealedText(request: Request): boolean {
  return /;\s*adea-sealed-text=1(?:\s*[;,]|\s*$)/.test(request.headers.get('accept') ?? '')
}

/**
 * A JSON answer. A client from before sealed names, such as an older desktop app, would show a
 * sealed text as it is stored, so it is given a placeholder in its place.
 */
function sealedTextAwareJson(payload: unknown, request: Request, init?: ResponseInit) {
  if (readsSealedText(request)) return Response.json(payload, init)
  const { headers } = Response.json(null, init)
  return new Response(withSealedTextPlaceholders(JSON.stringify(payload)), { ...init, headers })
}

export function workspaceJsonResponse<T>(
  payload: T,
  resolution: WorkspacePrincipalResolution,
  request: Request,
  init?: ResponseInit
) {
  return withSessionHeaders(sealedTextAwareJson(payload, request, init), resolution, request)
}

/** A workspace's records exactly as Adea stores them, as its export carries them. */
export function workspaceStoredJsonResponse(
  payload: unknown,
  resolution: WorkspacePrincipalResolution,
  request: Request,
  init?: ResponseInit
) {
  return withSessionHeaders(Response.json(payload, init), resolution, request)
}

/**
 * Streams an upstream body through untouched instead of parsing and
 * re-serializing it in the worker.
 *
 * The marketplace catalog is tens of megabytes; reading it into a value and
 * encoding it again holds both copies at once, which trips Cloudflare's
 * resource limits and reaches the client as a failed read of an otherwise
 * healthy request. The body is deliberately not inspected here.
 */
export function workspaceStreamResponse(
  upstream: Response,
  resolution: WorkspacePrincipalResolution,
  request: Request,
  init?: ResponseInit
) {
  const headers = new Headers(init?.headers)
  headers.set('content-type', upstream.headers.get('content-type') ?? 'application/json')
  // The body is passed on unread, so the headers that describe its bytes and
  // its revalidation travel with it.
  for (const name of ['content-encoding', 'etag', 'vary']) {
    const value = upstream.headers.get(name)
    if (value && !headers.has(name)) headers.set(name, value)
  }
  return withSessionHeaders(
    new Response(upstream.body, { status: upstream.status, headers }),
    resolution,
    request
  )
}

export function workspaceUnavailableResponse(
  request: Request,
  status = 404,
  code = 'workspace_unavailable'
) {
  return withDesktopWorkspaceCors(
    Response.json({ code, message: 'Workspace unavailable' }, { status }),
    request
  )
}

export function workspaceInvalidRequestResponse(request: Request) {
  return withDesktopWorkspaceCors(
    Response.json({ code: 'invalid_request', message: 'Invalid request' }, { status: 400 }),
    request
  )
}

/** A presentation or placement edit opened a superseded Agent revision; nothing was written. */
export function agentRevisionConflictResponse(request: Request) {
  return withDesktopWorkspaceCors(
    Response.json(
      { code: 'AGENT_REVISION_CONFLICT', message: 'Agent changed; refresh and retry' },
      { status: 409 }
    ),
    request
  )
}

export function projectConflictResponse(request: Request) {
  return withDesktopWorkspaceCors(
    Response.json(
      { code: 'project_conflict', message: 'Project id already used with different fields' },
      { status: 409 }
    ),
    request
  )
}
