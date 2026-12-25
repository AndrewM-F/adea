/**
 * OAuth 2.1 for agents that live with a provider (#387): how a provider's connector (an OpenAI
 * dot's plugin, or a Grok connector set to OAuth) signs in to Adea's MCP server for one link.
 *
 * Clients register themselves (RFC 7591, public clients with PKCE only). The person approves on
 * Adea's own page by pasting the connection key Adea showed when they connected the agent, so the
 * grant is for exactly that link and needs no browser session here. Codes, access and refresh
 * tokens are kept only as their SHA-256; revoking the link removes them.
 */
import {
  EXTERNAL_AGENT_AUTHORIZATION_CODE,
  EXTERNAL_AGENT_OAUTH_CLIENT_ID,
  EXTERNAL_AGENT_REFRESH_TOKEN,
  EXTERNAL_AGENT_TOKEN,
  newExternalAgentAccessToken,
  newExternalAgentAuthorizationCode,
  newExternalAgentRefreshToken,
  sha256Hex,
} from '@adea-ai/api-client/external-agents'
import type { ExternalAgentIssuedTokens, ExternalAgentOAuthClientRecord } from '@adea-ai/db'
import { isRecord } from './is-record'

import { readBoundedText } from './bounded-request-body'
import { readLimitedJson } from './strict-json-body'

export type ExternalAgentOAuthStore = Readonly<{
  registerClient(input: ExternalAgentOAuthClientRecord): Promise<ExternalAgentOAuthClientRecord>
  client(clientId: string): Promise<ExternalAgentOAuthClientRecord | undefined>
  issueCode(
    input: Readonly<{
      connectionTokenDigest: string
      clientId: string
      codeDigest: string
      redirectUri: string
      codeChallenge: string
      expiresAt: Date
    }>
  ): Promise<Readonly<{ connectionId: string; label: string }> | undefined>
  redeemCode(
    input: Readonly<{ codeDigest: string; clientId: string; now: Date }>
  ): Promise<
    Readonly<{ connectionId: string; redirectUri: string; codeChallenge: string }> | undefined
  >
  issueTokens(
    input: Readonly<{ connectionId: string; clientId: string }> & ExternalAgentIssuedTokens
  ): Promise<void>
  rotate(
    input: Readonly<{ refreshDigest: string; clientId: string; now: Date }> &
      Readonly<{ next: ExternalAgentIssuedTokens }>
  ): Promise<Readonly<{ connectionId: string }> | undefined>
}>

const EXTERNAL_AGENT_MCP_PATH = '/api/mcp/external-agents'
const EXTERNAL_AGENT_OAUTH_PATHS = Object.freeze({
  register: '/api/oauth/external-agents/register',
  authorize: '/api/oauth/external-agents/authorize',
  token: '/api/oauth/external-agents/token',
})
const SCOPE = 'adea.external-agent'
const CODE_LIFETIME_MS = 5 * 60 * 1000
const ACCESS_LIFETIME_S = 60 * 60
const REFRESH_LIFETIME_MS = 90 * 24 * 60 * 60 * 1000
const BODY_MAX_BYTES = 16_384
const REDIRECT_URIS_MAX = 5
const REDIRECT_URI_MAX_CHARS = 512
const CLIENT_NAME_MAX_CHARS = 120
const PKCE_VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/
const PKCE_CHALLENGE = /^[A-Za-z0-9_-]{43}$/
const STATE_MAX_CHARS = 1024

const noStore = { 'cache-control': 'no-store', pragma: 'no-cache' }

function oauthError(error: string, description: string, status = 400) {
  return Response.json({ error, error_description: description }, { status, headers: noStore })
}

// ---- Discovery -----------------------------------------------------------------------------

/** RFC 9728 for the MCP endpoint, and RFC 8414 for this origin as its authorization server. */
export function externalAgentWellKnownResponse(request: Request): Response | null {
  const url = new URL(request.url)
  const origin = url.origin
  const resource = url.pathname.startsWith('/.well-known/oauth-protected-resource')
  const server = url.pathname.startsWith('/.well-known/oauth-authorization-server')
  if (!resource && !server) return null
  if (request.method !== 'GET' && request.method !== 'HEAD')
    return new Response(null, { status: 405, headers: { allow: 'GET, HEAD' } })
  const headers = { 'cache-control': 'public, max-age=300', 'access-control-allow-origin': '*' }
  if (resource) {
    if (
      url.pathname !== '/.well-known/oauth-protected-resource' &&
      url.pathname !== `/.well-known/oauth-protected-resource${EXTERNAL_AGENT_MCP_PATH}`
    )
      return null
    return Response.json(
      {
        resource: `${origin}${EXTERNAL_AGENT_MCP_PATH}`,
        authorization_servers: [origin],
        bearer_methods_supported: ['header'],
        scopes_supported: [SCOPE],
        resource_name: 'ADEA',
      },
      { headers }
    )
  }
  if (url.pathname !== '/.well-known/oauth-authorization-server') return null
  return Response.json(
    {
      issuer: origin,
      authorization_endpoint: `${origin}${EXTERNAL_AGENT_OAUTH_PATHS.authorize}`,
      token_endpoint: `${origin}${EXTERNAL_AGENT_OAUTH_PATHS.token}`,
      registration_endpoint: `${origin}${EXTERNAL_AGENT_OAUTH_PATHS.register}`,
      scopes_supported: [SCOPE],
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      token_endpoint_auth_methods_supported: ['none'],
      code_challenge_methods_supported: ['S256'],
    },
    { headers }
  )
}

// ---- Registration (RFC 7591) ---------------------------------------------------------------

/** A redirect URI a public client may register: https, or http on a loopback address. */
function isRedirectUri(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > REDIRECT_URI_MAX_CHARS) return false
  // The store keeps it as JSON, which cannot hold half a surrogate pair.
  if (/\p{Surrogate}/u.test(value)) return false
  try {
    const url = new URL(value)
    if (url.hash || url.username || url.password) return false
    if (url.protocol === 'https:') return true
    return (
      url.protocol === 'http:' && (url.hostname === '127.0.0.1' || url.hostname === 'localhost')
    )
  } catch {
    return false
  }
}

/** One address registered clients too often; nothing was written. */
export function externalAgentRegisterTooManyResponse(retryAfterSeconds: number): Response {
  const response = oauthError('temporarily_unavailable', 'Too many requests', 429)
  response.headers.set('retry-after', String(Math.max(1, Math.ceil(retryAfterSeconds))))
  return response
}

/** POST /api/oauth/external-agents/register */
export async function externalAgentRegisterResponse(
  request: Request,
  store: ExternalAgentOAuthStore
): Promise<Response> {
  let body: unknown
  try {
    body = await readLimitedJson(request, BODY_MAX_BYTES)
  } catch {
    return oauthError('invalid_client_metadata', 'The body must be JSON client metadata')
  }
  if (!isRecord(body)) return oauthError('invalid_client_metadata', 'Expected an object')
  const uris = body.redirect_uris
  if (
    !Array.isArray(uris) ||
    uris.length === 0 ||
    uris.length > REDIRECT_URIS_MAX ||
    !uris.every(isRedirectUri)
  )
    return oauthError(
      'invalid_redirect_uri',
      `Give 1 to ${REDIRECT_URIS_MAX} https redirect URIs (http only on loopback)`
    )
  const method = body.token_endpoint_auth_method
  if (method !== undefined && method !== 'none')
    return oauthError('invalid_client_metadata', 'Only public clients (none) are supported')
  const grants = body.grant_types
  if (
    grants !== undefined &&
    (!Array.isArray(grants) ||
      !grants.every((grant) => grant === 'authorization_code' || grant === 'refresh_token'))
  )
    return oauthError('invalid_client_metadata', 'Only authorization_code and refresh_token')
  const name =
    typeof body.client_name === 'string' && body.client_name.trim()
      ? body.client_name.trim().slice(0, CLIENT_NAME_MAX_CHARS)
      : 'MCP client'
  const redirectUris = [...new Set(uris as string[])].toSorted()
  const clientId = `xcl_${(await sha256Hex(JSON.stringify([name, redirectUris]))).slice(0, 40)}`
  const client = await store.registerClient({ clientId, clientName: name, redirectUris })
  return Response.json(
    {
      client_id: client.clientId,
      client_name: client.clientName,
      redirect_uris: client.redirectUris,
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      scope: SCOPE,
    },
    { status: 201, headers: noStore }
  )
}

// ---- Authorization -------------------------------------------------------------------------

type AuthorizeParams = Readonly<{
  clientId: string
  redirectUri: string
  codeChallenge: string
  state: string | null
  resource: string | null
}>

function escapeHtml(text: string): string {
  // nosemgrep: javascript.audit.detect-replaceall-sanitization.detect-replaceall-sanitization - all five HTML-significant characters, ampersand first; used only in element text and double-quoted attributes
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

const PAGE_STYLE = `
:root{color-scheme:light dark;font-family:system-ui,sans-serif}
body{margin:0;min-height:100vh;display:grid;place-items:center;background:Canvas;color:CanvasText}
main,form:not([hidden]){display:grid;gap:16px}
main{width:min(420px,calc(100vw - 32px))}
h1{font-size:20px;margin:0}
p{margin:0;line-height:1.5;font-size:15px;opacity:.85}
label{display:grid;gap:6px;font-size:14px;font-weight:600}
input{font:inherit;font-weight:400;padding:10px 12px;border-radius:8px;border:1px solid color-mix(in srgb,CanvasText 55%,transparent);background:Canvas;color:CanvasText}
.row{display:flex;gap:8px;justify-content:flex-end}
button{font:inherit;padding:8px 14px;border-radius:8px;border:1px solid color-mix(in srgb,CanvasText 25%,transparent);background:Canvas;color:CanvasText;cursor:pointer}
button.primary{background:CanvasText;color:Canvas;border-color:CanvasText}
.error{color:MarkText;background:Mark}
`

function page(title: string, body: string, formAction: string | null, status = 200): Response {
  const html = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer"><title>${escapeHtml(title)}</title><style>${PAGE_STYLE}</style></head><body><main>${body}</main></body></html>`
  return new Response(html, {
    status,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      ...noStore,
      'content-security-policy': `default-src 'none'; style-src 'unsafe-inline'; form-action 'self'${formAction ? ` ${formAction}` : ''}; frame-ancestors 'none'; base-uri 'none'`,
      'x-frame-options': 'DENY',
      'referrer-policy': 'no-referrer',
    },
  })
}

function problemPage(message: string, status = 400) {
  return page(
    'ADEA',
    `<h1>This sign-in link does not work</h1><p>${escapeHtml(message)}</p>`,
    null,
    status
  )
}

function redirectTo(redirectUri: string, values: Record<string, string | null>) {
  const target = new URL(redirectUri)
  for (const [key, value] of Object.entries(values))
    if (value !== null) target.searchParams.set(key, value)
  return new Response(null, { status: 302, headers: { location: target.toString(), ...noStore } })
}

/** Checks what the client sent; a bad client or redirect URI is shown here, never redirected to. */
async function readAuthorize(
  values: URLSearchParams,
  store: ExternalAgentOAuthStore,
  origin: string
): Promise<
  | Readonly<{ ok: true; params: AuthorizeParams; client: ExternalAgentOAuthClientRecord }>
  | Readonly<{ ok: false; response: Response }>
> {
  const clientId = values.get('client_id') ?? ''
  const redirectUri = values.get('redirect_uri') ?? ''
  const client = EXTERNAL_AGENT_OAUTH_CLIENT_ID.test(clientId)
    ? await store.client(clientId)
    : undefined
  if (!client) return { ok: false, response: problemPage('The app asking to connect is unknown.') }
  if (!client.redirectUris.includes(redirectUri))
    return {
      ok: false,
      response: problemPage('The app sent a return address it did not register.'),
    }
  const state = values.get('state')
  if (state !== null && state.length > STATE_MAX_CHARS)
    return { ok: false, response: problemPage('The request is too long.') }
  const fail = (error: string, description: string) => ({
    ok: false as const,
    response: redirectTo(redirectUri, { error, error_description: description, state }),
  })
  if (values.get('response_type') !== 'code')
    return fail('unsupported_response_type', 'Only response_type=code')
  const codeChallenge = values.get('code_challenge') ?? ''
  if (values.get('code_challenge_method') !== 'S256' || !PKCE_CHALLENGE.test(codeChallenge))
    return fail('invalid_request', 'PKCE with S256 is required')
  const resource = values.get('resource')
  if (resource !== null && resource !== `${origin}${EXTERNAL_AGENT_MCP_PATH}`)
    return fail('invalid_target', 'Unknown resource')
  const scope = values.get('scope')
  if (scope && !scope.split(' ').every((part) => part === SCOPE || part === ''))
    return fail('invalid_scope', `Only ${SCOPE}`)
  return { ok: true, params: { clientId, redirectUri, codeChallenge, state, resource }, client }
}

function consentPage(
  params: AuthorizeParams,
  client: ExternalAgentOAuthClientRecord,
  error: string | null,
  status = 200
) {
  const hidden = (name: string, value: string | null) =>
    value === null ? '' : `<input type="hidden" name="${name}" value="${escapeHtml(value)}">`
  const redirectOrigin = new URL(params.redirectUri).origin
  const request = `${hidden('client_id', params.clientId)}${hidden('redirect_uri', params.redirectUri)}${hidden('response_type', 'code')}${hidden('code_challenge', params.codeChallenge)}${hidden('code_challenge_method', 'S256')}${hidden('state', params.state)}${hidden('resource', params.resource)}`
  // Cancel has a form of its own: in the key's form it was the first button, so Enter in the key
  // pressed it, and it waited for a key itself.
  return page(
    'Connect to ADEA',
    `<h1>Connect ${escapeHtml(client.clientName)} to ADEA</h1>
<p>Paste the connection key ADEA showed when you connected this agent (Agents › Connect agent). The agent can then answer the chats you send it from ADEA, and nothing else.</p>
<form method="post">
${request}
<label>Connection key<input name="connection_key" type="password" autocomplete="off" spellcheck="false" placeholder="xat_…" required${error ? ' autofocus aria-invalid="true" aria-describedby="key-error"' : ''}></label>
${error ? `<p class="error" id="key-error">${escapeHtml(error)}</p>` : ''}
<p>You return to ${escapeHtml(redirectOrigin)} afterwards.</p>
<div class="row"><button type="submit" form="cancel" name="decision" value="deny">Cancel</button><button class="primary" type="submit" name="decision" value="allow">Connect</button></div>
</form>
<form method="post" id="cancel" hidden>${request}</form>`,
    redirectOrigin,
    status
  )
}

/** GET and POST /api/oauth/external-agents/authorize */
export async function externalAgentAuthorizeResponse(
  request: Request,
  store: ExternalAgentOAuthStore,
  now: Date = new Date()
): Promise<Response> {
  const origin = new URL(request.url).origin
  if (request.method === 'GET') {
    const read = await readAuthorize(new URL(request.url).searchParams, store, origin)
    if (!read.ok) return read.response
    return consentPage(read.params, read.client, null)
  }
  if (request.method !== 'POST')
    return new Response(null, { status: 405, headers: { allow: 'GET, POST' } })
  let form: URLSearchParams
  try {
    form = new URLSearchParams(await readBoundedText(request, BODY_MAX_BYTES))
  } catch {
    return problemPage('The request is too long.')
  }
  const read = await readAuthorize(form, store, origin)
  if (!read.ok) return read.response
  const { params, client } = read
  if (form.get('decision') !== 'allow')
    return redirectTo(params.redirectUri, {
      error: 'access_denied',
      error_description: 'The person cancelled',
      state: params.state,
    })
  const key = (form.get('connection_key') ?? '').trim()
  const refused = () =>
    consentPage(
      params,
      client,
      'That key does not match a connected agent. Copy it again from ADEA.',
      400
    )
  if (!EXTERNAL_AGENT_TOKEN.test(key)) return refused()
  const code = newExternalAgentAuthorizationCode()
  const issued = await store.issueCode({
    connectionTokenDigest: await sha256Hex(key),
    clientId: params.clientId,
    codeDigest: await sha256Hex(code),
    redirectUri: params.redirectUri,
    codeChallenge: params.codeChallenge,
    expiresAt: new Date(now.getTime() + CODE_LIFETIME_MS),
  })
  if (!issued) return refused()
  return redirectTo(params.redirectUri, { code, state: params.state, iss: origin })
}

// ---- Token ---------------------------------------------------------------------------------

async function pkceMatches(verifier: string, challenge: string): Promise<boolean> {
  if (!PKCE_VERIFIER.test(verifier)) return false
  const digest = new Uint8Array(
    await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))
  )
  let binary = ''
  for (const byte of digest) binary += String.fromCharCode(byte)
  const encoded = btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
  return encoded === challenge
}

async function newTokens(now: Date) {
  const access = newExternalAgentAccessToken()
  const refresh = newExternalAgentRefreshToken()
  return {
    access,
    refresh,
    issued: {
      accessDigest: await sha256Hex(access),
      accessExpiresAt: new Date(now.getTime() + ACCESS_LIFETIME_S * 1000),
      refreshDigest: await sha256Hex(refresh),
      refreshExpiresAt: new Date(now.getTime() + REFRESH_LIFETIME_MS),
    } satisfies ExternalAgentIssuedTokens,
  }
}

function tokenAnswer(access: string, refresh: string) {
  return Response.json(
    {
      access_token: access,
      token_type: 'Bearer',
      expires_in: ACCESS_LIFETIME_S,
      refresh_token: refresh,
      scope: SCOPE,
    },
    { headers: noStore }
  )
}

/** POST /api/oauth/external-agents/token */
export async function externalAgentTokenResponse(
  request: Request,
  store: ExternalAgentOAuthStore,
  now: Date = new Date()
): Promise<Response> {
  let form: URLSearchParams
  try {
    form = new URLSearchParams(await readBoundedText(request, BODY_MAX_BYTES))
  } catch {
    return oauthError('invalid_request', 'The body must be form-encoded')
  }
  const clientId = form.get('client_id') ?? ''
  if (!EXTERNAL_AGENT_OAUTH_CLIENT_ID.test(clientId) || !(await store.client(clientId)))
    return oauthError('invalid_client', 'Unknown client', 401)
  const resource = form.get('resource')
  if (resource !== null && resource !== `${new URL(request.url).origin}${EXTERNAL_AGENT_MCP_PATH}`)
    return oauthError('invalid_target', 'Unknown resource')
  const grant = form.get('grant_type')
  if (grant === 'authorization_code') {
    const code = form.get('code') ?? ''
    if (!EXTERNAL_AGENT_AUTHORIZATION_CODE.test(code))
      return oauthError('invalid_grant', 'Unknown code')
    const redeemed = await store.redeemCode({
      codeDigest: await sha256Hex(code),
      clientId,
      now,
    })
    if (!redeemed) return oauthError('invalid_grant', 'The code is unknown, used or expired')
    if (form.get('redirect_uri') !== redeemed.redirectUri)
      return oauthError('invalid_grant', 'redirect_uri does not match')
    if (!(await pkceMatches(form.get('code_verifier') ?? '', redeemed.codeChallenge)))
      return oauthError('invalid_grant', 'code_verifier does not match')
    const tokens = await newTokens(now)
    await store.issueTokens({ connectionId: redeemed.connectionId, clientId, ...tokens.issued })
    return tokenAnswer(tokens.access, tokens.refresh)
  }
  if (grant === 'refresh_token') {
    const refresh = form.get('refresh_token') ?? ''
    if (!EXTERNAL_AGENT_REFRESH_TOKEN.test(refresh))
      return oauthError('invalid_grant', 'Unknown refresh token')
    const tokens = await newTokens(now)
    const rotated = await store.rotate({
      refreshDigest: await sha256Hex(refresh),
      clientId,
      now,
      next: tokens.issued,
    })
    if (!rotated) return oauthError('invalid_grant', 'The refresh token is unknown or expired')
    return tokenAnswer(tokens.access, tokens.refresh)
  }
  return oauthError('unsupported_grant_type', 'Use authorization_code or refresh_token')
}
