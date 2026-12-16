/**
 * Guest shares of one conversation (#409). The owner's routes sit under the workspace and need the
 * owner's session; the guest's two routes (`/api/guest-shares/open`, `/api/guest-shares/feedback`)
 * need none: the capability token in the link is the guest's only credential, sent in the body,
 * never the URL. The relay stores ciphertext and digests only, answers every guest refusal with
 * the same 404, and the whole feature answers 404 unless `ADEA_GUEST_SHARES=enabled`, which stays
 * off until the design passes its security review. Handlers answer their own errors; the store is
 * passed in so tests run without a database.
 */
import {
  type ApiGuestFeedback,
  type ApiGuestShare,
  GUEST_FEEDBACK_MAX_SEALED,
  GUEST_SHARE_LIFETIMES,
  GUEST_SNAPSHOT_MAX_SEALED,
  guestSha256Hex,
  isGuestShareId,
  isGuestShareSecret,
  isSealedText,
} from '@adea-ai/api-client/guest-shares'
import type { GuestFeedbackRecord, GuestShareOpen, GuestShareRecord } from '@adea-ai/db'
import type { UserPrincipalRef } from '@adea-ai/types'

import type { WorkspacePrincipalResolution } from './workspace-principal'
import { workspaceJsonResponse } from './workspace-response'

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
    input: Readonly<{ shareId: string; tokenDigest: string; bindingDigest: string }>
  ): Promise<GuestShareOpen>
  submit(
    input: Readonly<{ shareId: string; tokenDigest: string; bindingDigest: string; sealed: string }>
  ): Promise<'queued' | 'missing'>
}>

/** Whether the deployment turned guest shares on. Off unless set to exactly `enabled`. */
export function guestSharesEnabled(environment: Readonly<Record<string, string | undefined>>) {
  return environment.ADEA_GUEST_SHARES === 'enabled'
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const BODY_MAX_BYTES = GUEST_SNAPSHOT_MAX_SEALED + 1024
/** Headers on every answer: never cached, never a Referer to anywhere. */
const PRIVATE = {
  'cache-control': 'private, no-store',
  'referrer-policy': 'no-referrer',
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
const onlyKeys = (value: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(value).every((key) => keys.includes(key))
const errorName = (error: unknown) => (error instanceof Error ? error.name : '')

async function readBody(request: Request, max = BODY_MAX_BYTES): Promise<unknown> {
  if (Number(request.headers.get('content-length') ?? 0) > max) throw new RangeError()
  const text = await request.text()
  if (text.length > max) throw new RangeError()
  return JSON.parse(text)
}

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
function guestAnswer(status: number, body: unknown) {
  return Response.json(body, { status, headers: PRIVATE })
}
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

/**
 * POST …/channels/:channelId/guest-shares: the owner shares a snapshot their window already sealed.
 * The capability token is made here, answered once, and kept only as its digest.
 */
export async function guestShareCreateResponse(
  request: Request,
  store: GuestShareStore,
  resolution: WorkspacePrincipalResolution,
  workspaceId: string,
  channelId: string,
  token: string,
  now = new Date()
): Promise<Response> {
  if (!UUID.test(workspaceId) || !UUID.test(channelId)) return missing(resolution, request)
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
  try {
    const row = await store.create(resolution.principal, {
      workspaceId,
      channelId,
      tokenDigest: await guestSha256Hex(token),
      sealed: body.sealed,
      expiresAt: new Date(now.getTime() + seconds * 1000),
      allowFeedback: body.allowFeedback === true,
    })
    return answer(resolution, request, 201, { share: shareView(row), token })
  } catch (error) {
    if (unreachable(error)) return missing(resolution, request)
    if (errorName(error) === 'GuestShareLimitError')
      return answer(resolution, request, 409, {
        code: 'guest_share_limit',
        message: 'Too many live guest links for this conversation',
      })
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

/** POST /api/guest-shares/open `{ shareId, token, binding }`: the sealed snapshot, or 404. */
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
  if (!isRecord(body) || !onlyKeys(body, ['shareId', 'token', 'binding'])) return guestMissing()
  const credentials = await guestCredentials(body)
  if (!credentials) return guestMissing()
  const opened = await store.open(credentials)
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
