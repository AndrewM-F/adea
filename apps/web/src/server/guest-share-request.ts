/**
 * Guest shares of one conversation (#409). The owner's routes sit under the workspace and need the
 * owner's session; the guest's two routes (`/api/guest-shares/open`, `/api/guest-shares/feedback`)
 * need none: the capability token in the link is the guest's only credential, sent in the body,
 * never the URL. The relay stores ciphertext and digests only, answers every guest refusal with
 * the same 404, and the whole feature answers 404 unless `ADEA_GUEST_SHARES=enabled` (production
 * sets it in wrangler.jsonc and cloudflare.config.ts). Handlers answer their own errors; the store
 * is passed in so tests run without a database.
 */
import {
  type ApiGuestFeedback,
  type ApiGuestShare,
  type ApiGuestSharePolicy,
  GUEST_FEEDBACK_MAX_SEALED,
  GUEST_SHARE_LIFETIMES,
  GUEST_SNAPSHOT_MAX_SEALED,
  guestSha256Hex,
  isGuestShareId,
  isGuestShareSecret,
  isSealedText,
} from '@adea-ai/api-client/guest-shares'
import type {
  GuestFeedbackRecord,
  GuestShareOpen,
  GuestSharePolicyRecord,
  GuestShareRecord,
} from '@adea-ai/db'
import type { UserPrincipalRef } from '@adea-ai/types'

import { trustedDesktopWorkspaceRequest } from './desktop-workspace'
import type { WorkspacePrincipalResolution } from './workspace-principal'
import { workspaceJsonResponse } from './workspace-response'
import { isRecord } from './is-record'
import { repeatableToken } from './repeatable-token'
import { onlyKeys, readLimitedJson } from './strict-json-body'

export type GuestShareStore = Readonly<{
  create(
    principal: UserPrincipalRef,
    input: Readonly<{
      workspaceId: string
      channelId: string
      tokenDigest: string
      sealed: string
      expiresAt: Date
      allowFeedback: boolean
    }>
  ): Promise<GuestShareRecord>
  list(
    principal: UserPrincipalRef,
    workspaceId: string,
    channelId: string
  ): Promise<GuestShareRecord[]>
  revoke(
    principal: UserPrincipalRef,
    workspaceId: string,
    shareId: string
  ): Promise<GuestShareRecord | undefined>
  feedback(
    principal: UserPrincipalRef,
    workspaceId: string,
    shareId: string
  ): Promise<GuestFeedbackRecord[] | undefined>
  decide(
    principal: UserPrincipalRef,
    workspaceId: string,
    feedbackId: string,
    decision: 'used' | 'dismissed'
  ): Promise<boolean>
  open(
    input: Readonly<{
      shareId: string
      tokenDigest: string
      bindingDigest: string
      recheck?: boolean
    }>
  ): Promise<GuestShareOpen>
  submit(
    input: Readonly<{ shareId: string; tokenDigest: string; bindingDigest: string; sealed: string }>
  ): Promise<'queued' | 'missing'>
  policy(principal: UserPrincipalRef, workspaceId: string): Promise<GuestSharePolicyRecord>
  setPolicy(
    principal: UserPrincipalRef,
    workspaceId: string,
    enabled: boolean
  ): Promise<GuestSharePolicyRecord>
}>

/** Whether the deployment turned guest shares on. Off unless set to exactly `enabled`. */
export function guestSharesEnabled(environment: Readonly<Record<string, string | undefined>>) {
  return environment.ADEA_GUEST_SHARES === 'enabled'
}

export { guestLinkOrigin } from '../start/http-policy'

/**
 * Guest calls one address may make a minute. The page opens once and asks again every minute while
 * it shows, so a guest stays far below it; a scanner or a script hammering tokens does not.
 */
export const GUEST_REQUESTS_PER_MINUTE = 30

const addressGroups = (part: string | undefined) => (part ? part.split(':') : [])
/** An embedded IPv4 tail (`::ffff:1.2.3.4`) fills two IPv6 groups. */
const groupWidth = (list: string[]) =>
  list.reduce((total, group) => total + (group.includes('.') ? 2 : 1), 0)

/**
 * The part of a client address the guest routes count against. An IPv4 address is one bucket; an
 * IPv6 address counts by its /64 prefix, since one subscriber is routinely handed a whole /64 and
 * could otherwise step through it to dodge the budget. An IPv4-mapped IPv6 address counts as the
 * IPv4 address. Anything unreadable is its own bucket.
 */
export function guestAddressBucket(address: string): string {
  const raw = address.trim().toLowerCase()
  if (!raw.includes(':')) return raw
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/u.exec(raw)
  if (mapped) return mapped[1]!
  const bare = raw.split('%')[0]!
  const halves = bare.split('::')
  if (halves.length > 2) return raw
  const head = addressGroups(halves[0])
  const tail = addressGroups(halves[1])
  const missing = 8 - groupWidth(head) - groupWidth(tail)
  if (halves.length === 1 ? missing !== 0 : missing < 1) return raw
  const full = [...head, ...Array.from({ length: Math.max(missing, 0) }, () => '0'), ...tail]
  const prefix = full.slice(0, 4)
  if (!prefix.every((group) => /^[0-9a-f]{1,4}$/u.test(group))) return raw
  return `${prefix.map((group) => Number.parseInt(group, 16).toString(16)).join(':')}::/64`
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const BODY_MAX_BYTES = GUEST_SNAPSHOT_MAX_SEALED + 1024
/** Headers on every answer: never cached, never a Referer to anywhere. */
const PRIVATE = {
  'cache-control': 'private, no-store',
  'referrer-policy': 'no-referrer',
}

/**
 * The owner's writes (create, revoke, decide) answer only the app itself: a desktop window from a
 * trusted origin, or a browser page of this origin. A browser's cross-site request is refused before
 * the session is read, so a cookie cannot be ridden from another site, and a body must be JSON,
 * which a plain cross-site form cannot send. Reads and non-browser clients (no Origin, no
 * Sec-Fetch-Site) pass, as on the other cookie-authenticated destructive routes.
 */
const writeRefused = () =>
  Response.json(
    { code: 'workspace_unavailable', message: 'Workspace unavailable' },
    { status: 403, headers: { ...PRIVATE, vary: 'Origin' } }
  )

export function guestShareWriteRefusal(
  request: Request,
  trustedOrigins: readonly string[]
): Response | null {
  if (request.method === 'GET' || request.method === 'HEAD' || request.method === 'OPTIONS')
    return null
  if (!trustedDesktopWorkspaceRequest(request, trustedOrigins)) {
    const origin = request.headers.get('origin')
    if (request.headers.get('sec-fetch-site') === 'cross-site') return writeRefused()
    if (origin && origin !== new URL(request.url).origin) return writeRefused()
  }
  if (request.method === 'POST') {
    const type = request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase()
    if (type !== 'application/json')
      return Response.json(
        { code: 'unsupported_media_type', message: 'Send JSON' },
        { status: 415, headers: PRIVATE }
      )
  }
  return null
}

const errorName = (error: unknown) => (error instanceof Error ? error.name : '')

const readBody = (request: Request, max = BODY_MAX_BYTES) => readLimitedJson(request, max)

function answer(
  resolution: WorkspacePrincipalResolution,
  request: Request,
  status: number,
  body: unknown
) {
  return workspaceJsonResponse(body, resolution, request, { status, headers: PRIVATE })
}
const invalid = (resolution: WorkspacePrincipalResolution, request: Request) =>
  answer(resolution, request, 400, { code: 'invalid_request', message: 'Invalid request' })
const missing = (resolution: WorkspacePrincipalResolution, request: Request) =>
  answer(resolution, request, 404, { code: 'not_found', message: 'Not found' })

/** A guest route's answer: no session, nothing cached, no Referer. */
function guestAnswer(status: number, body: unknown, headers: Record<string, string> = {}) {
  return Response.json(body, { status, headers: { ...PRIVATE, ...headers } })
}
/** One address asked too often; says nothing about any share. */
export const guestTooManyRequests = (retryAfterSeconds: number) =>
  guestAnswer(
    429,
    { code: 'too_many_requests', message: 'Too many requests' },
    { 'retry-after': String(Math.max(1, Math.ceil(retryAfterSeconds))) }
  )
/** The one refusal a guest ever sees, whatever the reason. */
export const guestMissing = () => guestAnswer(404, { code: 'not_found', message: 'Not found' })

function shareView(row: GuestShareRecord): ApiGuestShare {
  return {
    id: row.id,
    allowFeedback: row.allowFeedback,
    expiresAt: row.expiresAt.toISOString(),
    revokedAt: row.revokedAt?.toISOString() ?? null,
    firstOpenedAt: row.firstOpenedAt?.toISOString() ?? null,
    lastOpenedAt: row.lastOpenedAt?.toISOString() ?? null,
    openCount: row.openCount,
    bound: row.bound,
    createdAt: row.createdAt.toISOString(),
  }
}

function feedbackView(row: GuestFeedbackRecord): ApiGuestFeedback {
  return { id: row.id, sealed: row.sealed, createdAt: row.createdAt.toISOString() }
}

/** A store refusal that means the owner cannot reach the conversation: answered as missing. */
const unreachable = (error: unknown) =>
  error instanceof Error &&
  (error.message === 'Channel unavailable' || error.message === 'Project read-only')

/** GET …/channels/:channelId/guest-shares: the owner's shares of this conversation. */
export async function guestShareListResponse(
  request: Request,
  store: GuestShareStore,
  resolution: WorkspacePrincipalResolution,
  workspaceId: string,
  channelId: string
): Promise<Response> {
  if (!UUID.test(workspaceId) || !UUID.test(channelId)) return missing(resolution, request)
  try {
    const rows = await store.list(resolution.principal, workspaceId, channelId)
    return answer(resolution, request, 200, { shares: rows.map(shareView) })
  } catch (error) {
    if (unreachable(error)) return missing(resolution, request)
    throw error
  }
}

/** A temporary (unclaimed) session may not publish anything outside the workspace. */
export const guestShareAccountRequired = (
  resolution: WorkspacePrincipalResolution,
  request: Request
) =>
  answer(resolution, request, 403, {
    code: 'guest_share_account_required',
    message: 'Sign in to share with a guest',
  })

/**
 * POST …/channels/:channelId/guest-shares: the owner shares a snapshot their window already sealed.
 * The capability token is made here, answered once, and kept only as its digest; the same request
 * sent again under its `Idempotency-Key` is answered with the link it made. The route has already refused a temporary session and checked that the owner can write the conversation.
 */
export async function guestShareCreateResponse(
  request: Request,
  store: GuestShareStore,
  resolution: WorkspacePrincipalResolution,
  workspaceId: string,
  channelId: string,
  freshToken: string,
  now = new Date(),
  linkOrigin?: string
): Promise<Response> {
  if (!UUID.test(workspaceId) || !UUID.test(channelId)) return missing(resolution, request)
  if (resolution.temporary) return guestShareAccountRequired(resolution, request)
  let body: unknown
  try {
    body = await readBody(request)
  } catch {
    return invalid(resolution, request)
  }
  if (
    !isRecord(body) ||
    !onlyKeys(body, ['sealed', 'lifetime', 'allowFeedback']) ||
    !isSealedText(body.sealed, GUEST_SNAPSHOT_MAX_SEALED) ||
    typeof body.lifetime !== 'string' ||
    !Object.hasOwn(GUEST_SHARE_LIFETIMES, body.lifetime) ||
    (body.allowFeedback !== undefined && typeof body.allowFeedback !== 'boolean')
  )
    return invalid(resolution, request)
  const seconds = GUEST_SHARE_LIFETIMES[body.lifetime as keyof typeof GUEST_SHARE_LIFETIMES]
  const token = repeatableToken(request, freshToken, [
    'guest-share',
    resolution.principal.userId,
    workspaceId,
    channelId,
    body.sealed,
    body.lifetime,
    body.allowFeedback === true,
  ])
  if (!token) return invalid(resolution, request)
  try {
    const row = await store.create(resolution.principal, {
      workspaceId,
      channelId,
      tokenDigest: await guestSha256Hex(token),
      sealed: body.sealed,
      expiresAt: new Date(now.getTime() + seconds * 1000),
      allowFeedback: body.allowFeedback === true,
    })
    return answer(resolution, request, 201, {
      share: shareView(row),
      token,
      ...(linkOrigin ? { linkOrigin } : {}),
    })
  } catch (error) {
    if (unreachable(error)) return missing(resolution, request)
    if (errorName(error) === 'GuestSharesDisabledError') return guestSharesOff(resolution, request)
    if (errorName(error) === 'GuestShareLimitError') {
      const limit = (error as { limit?: string }).limit
      if (limit === 'shares')
        return answer(resolution, request, 409, {
          code: 'guest_share_limit',
          message: 'Too many live guest links for this conversation',
        })
      if (limit === 'owner_live')
        return answer(resolution, request, 409, {
          code: 'guest_share_live_limit',
          message: 'Too many live guest links',
        })
      return answer(resolution, request, 429, {
        code: 'guest_share_rate_limit',
        message: 'Too many guest links were made recently',
      })
    }
    throw error
  }
}

/** The workspace's owners or admins turned guest links off (#409 F5). */
const guestSharesOff = (resolution: WorkspacePrincipalResolution, request: Request) =>
  answer(resolution, request, 403, {
    code: 'guest_shares_disabled',
    message: 'Guest links are turned off in this workspace',
  })

function policyView(record: GuestSharePolicyRecord): ApiGuestSharePolicy {
  return {
    enabled: record.enabled,
    events: record.events.map((event) => ({
      id: event.id,
      kind: event.kind,
      shareId: event.shareId,
      ownerName: event.ownerName,
      actorName: event.actorName,
      at: event.createdAt.toISOString(),
    })),
  }
}

const notAdmin = (error: unknown) =>
  error instanceof Error && error.message === 'Workspace unavailable'

/**
 * GET …/guest-share-policy: whether the workspace allows guest links, and its recent audit trail.
 * Owners and admins only; anyone else gets the same 404 as a workspace that does not exist.
 */
export async function guestSharePolicyResponse(
  request: Request,
  store: GuestShareStore,
  resolution: WorkspacePrincipalResolution,
  workspaceId: string
): Promise<Response> {
  if (!UUID.test(workspaceId)) return missing(resolution, request)
  try {
    return answer(resolution, request, 200, {
      policy: policyView(await store.policy(resolution.principal, workspaceId)),
    })
  } catch (error) {
    if (notAdmin(error)) return missing(resolution, request)
    throw error
  }
}

/**
 * POST …/guest-share-policy `{ enabled }`: an owner or admin switches guest links off or on. Off
 * stops every live link in the workspace at once.
 */
export async function guestSharePolicyUpdateResponse(
  request: Request,
  store: GuestShareStore,
  resolution: WorkspacePrincipalResolution,
  workspaceId: string
): Promise<Response> {
  if (!UUID.test(workspaceId)) return missing(resolution, request)
  let body: unknown
  try {
    body = await readBody(request, 1024)
  } catch {
    return invalid(resolution, request)
  }
  if (!isRecord(body) || !onlyKeys(body, ['enabled']) || typeof body.enabled !== 'boolean')
    return invalid(resolution, request)
  try {
    return answer(resolution, request, 200, {
      policy: policyView(await store.setPolicy(resolution.principal, workspaceId, body.enabled)),
    })
  } catch (error) {
    if (notAdmin(error)) return missing(resolution, request)
    throw error
  }
}

/** DELETE …/guest-shares/:shareId: stops the share at once and drops its snapshot. */
export async function guestShareRevokeResponse(
  request: Request,
  store: GuestShareStore,
  resolution: WorkspacePrincipalResolution,
  workspaceId: string,
  shareId: string
): Promise<Response> {
  if (!UUID.test(workspaceId) || !isGuestShareId(shareId)) return missing(resolution, request)
  const row = await store.revoke(resolution.principal, workspaceId, shareId)
  if (!row) return missing(resolution, request)
  return answer(resolution, request, 200, { share: shareView(row) })
}

/** GET …/guest-shares/:shareId/feedback: suggestions waiting for the owner, still sealed. */
export async function guestShareFeedbackListResponse(
  request: Request,
  store: GuestShareStore,
  resolution: WorkspacePrincipalResolution,
  workspaceId: string,
  shareId: string
): Promise<Response> {
  if (!UUID.test(workspaceId) || !isGuestShareId(shareId)) return missing(resolution, request)
  const rows = await store.feedback(resolution.principal, workspaceId, shareId)
  if (!rows) return missing(resolution, request)
  return answer(resolution, request, 200, { feedback: rows.map(feedbackView) })
}

/** POST …/guest-feedback/:feedbackId `{ decision }`: the owner used or dismissed a suggestion. */
export async function guestFeedbackDecisionResponse(
  request: Request,
  store: GuestShareStore,
  resolution: WorkspacePrincipalResolution,
  workspaceId: string,
  feedbackId: string
): Promise<Response> {
  if (!UUID.test(workspaceId) || !UUID.test(feedbackId)) return missing(resolution, request)
  let body: unknown
  try {
    body = await readBody(request, 1024)
  } catch {
    return invalid(resolution, request)
  }
  if (
    !isRecord(body) ||
    !onlyKeys(body, ['decision']) ||
    (body.decision !== 'used' && body.decision !== 'dismissed')
  )
    return invalid(resolution, request)
  const decided = await store.decide(resolution.principal, workspaceId, feedbackId, body.decision)
  if (!decided) return missing(resolution, request)
  return answer(resolution, request, 200, { decided: true })
}

type GuestCredentials = Readonly<{ shareId: string; tokenDigest: string; bindingDigest: string }>

async function guestCredentials(
  body: Record<string, unknown>
): Promise<GuestCredentials | undefined> {
  if (!isGuestShareId(body.shareId)) return undefined
  if (!isGuestShareSecret(body.token) || !isGuestShareSecret(body.binding)) return undefined
  return {
    shareId: body.shareId,
    tokenDigest: await guestSha256Hex(body.token),
    bindingDigest: await guestSha256Hex(body.binding),
  }
}

/**
 * POST /api/guest-shares/open `{ shareId, token, binding, recheck? }`: the sealed snapshot, or 404.
 * `recheck` is the open page asking again while it shows: it never binds and is not counted.
 */
export async function guestShareOpenResponse(
  request: Request,
  store: Pick<GuestShareStore, 'open'>
): Promise<Response> {
  let body: unknown
  try {
    body = await readBody(request, 1024)
  } catch {
    return guestMissing()
  }
  if (
    !isRecord(body) ||
    !onlyKeys(body, ['shareId', 'token', 'binding', 'recheck']) ||
    (body.recheck !== undefined && typeof body.recheck !== 'boolean')
  )
    return guestMissing()
  const credentials = await guestCredentials(body)
  if (!credentials) return guestMissing()
  const opened = await store.open(
    body.recheck === true ? { ...credentials, recheck: true } : credentials
  )
  if (opened.status !== 'open') return guestMissing()
  return guestAnswer(200, {
    sealed: opened.sealed,
    expiresAt: opened.expiresAt.toISOString(),
    allowFeedback: opened.allowFeedback,
  })
}

/** POST /api/guest-shares/feedback `{ shareId, token, binding, sealed }`: queued for the owner. */
export async function guestShareFeedbackResponse(
  request: Request,
  store: Pick<GuestShareStore, 'submit'>
): Promise<Response> {
  let body: unknown
  try {
    body = await readBody(request, GUEST_FEEDBACK_MAX_SEALED + 1024)
  } catch {
    return guestMissing()
  }
  if (!isRecord(body) || !onlyKeys(body, ['shareId', 'token', 'binding', 'sealed']))
    return guestMissing()
  const credentials = await guestCredentials(body)
  if (!credentials || !isSealedText(body.sealed, GUEST_FEEDBACK_MAX_SEALED)) return guestMissing()
  try {
    const outcome = await store.submit({ ...credentials, sealed: body.sealed })
    if (outcome !== 'queued') return guestMissing()
    return guestAnswer(202, { queued: true })
  } catch (error) {
    if (errorName(error) === 'GuestShareLimitError')
      return guestAnswer(429, { code: 'guest_feedback_limit', message: 'Too many suggestions' })
    throw error
  }
}
