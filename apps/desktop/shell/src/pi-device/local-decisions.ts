// Launch decisions: the Dev composer asks this machine to resolve a launch, and the shell asks the
// Pi host's Control Plane (`decision.resolve`, `POST /v1/decisions/resolve`). Nothing executes and
// nothing leaves the machine: the cloud never sees the request, and the answer is the Control
// Plane's resolution or one of its diagnostics. Like provider keys, the call needs this machine's
// own desktop session (or, for a call over the shell's own bridge, no session at all), and the host is reached with a short-lived assertion signed by this
// machine's local key, with only the `decision:resolve` scope.
import { PI_DEVICE_PRINCIPAL_ID, piHostAssertionIssuer, signPiDeviceAssertion } from './assertion'
import {
  CONTROL_PLANE_AUDIENCE,
  CREDENTIAL_LIFETIME_MS,
  HOST_TIMEOUT_MS,
  PI_DEVICE_LOCAL_KEY_ID,
  boundedText,
  failure,
  isRecord,
  machineSession,
  parseJson,
  sameText,
  type LocalCredentialContext,
} from './local-credentials'

const ROUTE = /^\/api\/workspaces\/([0-9a-f-]{36})\/decisions\/resolve$/
const WORKSPACE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
/** A diagnostic code is the only part of a refusal the window sees. */
const REQUEST_ID = /^req_[0-9A-HJKMNP-TV-Z]{26}$/
const TRACE_ID = /^trc_[0-9A-HJKMNP-TV-Z]{26}$/
/** The Control Plane refuses a longer objective; the full text rides the launch, not the decision. */
const MAX_OBJECTIVE_CHARS = 4096
/** The Control API version this machine speaks. */
const API_CONTRACT_VERSION = Object.freeze({ major: 4, minor: 0 })
const DIAGNOSTIC = /^[A-Z][A-Z0-9_]{0,63}$/

/**
 * Answers `POST /api/workspaces/:id/decisions/resolve` on this machine; returns undefined only for
 * any other path, which the caller forwards on. The body is the Control API envelope the Decision
 * layer client builds. The shell names the caller and the Control Plane workspace itself, so the
 * window cannot ask as another principal or for another workspace. It drops the window's project
 * id (the device credential holds no project, so any project id is refused), fixes the API
 * version, and cuts the objective to the length the Control Plane accepts.
 */
export async function handlePiDeviceDecisionRequest(
  request: Request,
  context: LocalCredentialContext
): Promise<Response | undefined> {
  const route = ROUTE.exec(new URL(request.url).pathname)
  if (!route) return undefined
  const workspaceId = route[1]!
  if (!WORKSPACE_UUID.test(workspaceId)) return failure(400, 'invalid_request')
  if (request.method !== 'POST') return failure(405, 'method_not_allowed')

  // The shell's own bridge already authenticated a local-owner call as the machine's owner.
  if (context.localOwner !== true) {
    const session = machineSession(context)
    if (session instanceof Response) return session
    if (
      !session ||
      !sameText(request.headers.get('authorization') ?? '', `Desktop ${session.credential}`) ||
      !sameText(request.headers.get('x-adea-desktop-session') ?? '', session.sessionId)
    )
      return failure(401, 'unauthenticated')
  }

  const text = await boundedText(request)
  if (text === null) return failure(413, 'request_too_large')
  const body = parseJson(text)
  if (
    !isRecord(body) ||
    body.operation !== 'decision.resolve' ||
    typeof body.requestId !== 'string' ||
    !REQUEST_ID.test(body.requestId) ||
    !isRecord(body.correlation) ||
    typeof body.correlation.traceId !== 'string' ||
    !TRACE_ID.test(body.correlation.traceId) ||
    typeof body.requestedAt !== 'string' ||
    !isRecord(body.parameters)
  )
    return failure(400, 'invalid_request')
  const parameters =
    typeof body.parameters.objective === 'string' &&
    body.parameters.objective.length > MAX_OBJECTIVE_CHARS
      ? { ...body.parameters, objective: body.parameters.objective.slice(0, MAX_OBJECTIVE_CHARS) }
      : body.parameters

  const running = context.host()
  const host = running && running.workspaceId === workspaceId ? running : undefined
  if (!host || !host.ready()) return failure(503, 'pi_device_unavailable')

  const envelope = {
    caller: { servicePrincipalId: PI_DEVICE_PRINCIPAL_ID },
    contractVersion: API_CONTRACT_VERSION,
    requestId: body.requestId,
    workspaceId: host.pairing.controlPlaneWorkspaceId,
    correlation: body.correlation,
    operation: 'decision.resolve',
    requestedAt: body.requestedAt,
    parameters,
  }
  const { token } = signPiDeviceAssertion({
    audience: CONTROL_PLANE_AUDIENCE,
    keyId: PI_DEVICE_LOCAL_KEY_ID,
    issuer: piHostAssertionIssuer(host.pairing),
    controlPlaneWorkspaceId: host.pairing.controlPlaneWorkspaceId,
    signingKey: host.identity.localServiceKey,
    scopes: ['decision:resolve'],
    now: context.now?.() ?? Date.now(),
    lifetimeMs: CREDENTIAL_LIFETIME_MS,
  })
  let response: Response
  try {
    response = await (context.fetchImpl ?? fetch)(
      new URL('/v1/decisions/resolve', host.hostOrigin),
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          'x-correlation-id': String(body.correlation.traceId),
        },
        body: JSON.stringify(envelope),
        redirect: 'manual',
        signal: AbortSignal.timeout(HOST_TIMEOUT_MS),
      }
    )
  } catch {
    host.recheck()
    return failure(503, 'pi_device_unavailable')
  }
  if (response.status >= 500) host.recheck()
  const answer: unknown = await response.json().catch(() => null)
  if (!isRecord(answer) || answer.requestId !== body.requestId)
    return failure(503, 'pi_device_unavailable')
  const headers = { 'cache-control': 'private, no-store' }
  if (response.ok) {
    if (!isRecord(answer.data)) return failure(503, 'pi_device_unavailable')
    return Response.json({ requestId: answer.requestId, data: answer.data }, { headers })
  }
  // A denial names its diagnostic; nothing else of a refusal is passed on.
  const code = isRecord(answer.error) ? answer.error.code : undefined
  if (response.status === 422 && typeof code === 'string' && DIAGNOSTIC.test(code))
    return Response.json({ requestId: answer.requestId, error: { code } }, { status: 422, headers })
  return failure(503, 'pi_device_unavailable')
}
