// Standing rules (#448): what an agent may do without asking, kept by this machine's Pi host's
// Control Plane (`standing-rule.*`, `POST /v1/standing-rules/...`) under its tool policy, which
// reads them each time an action is admitted. The window lists, grants, edits and revokes them for
// an agent (the Rules section of its Customize dialog, and Always allow on its approvals). Nothing
// reaches the cloud. The call comes over the shell's own authenticated bridge, so it is the
// machine's owner asking: the host is reached with a short-lived assertion signed by this
// machine's local key, carrying only the one `standing-rule:*` scope the operation needs. The shell
// builds the whole envelope (caller, workspace, ids, payload hash); the window names only the
// operation and its fields.
//
// A host from before the capability answers the list route with 404; `available` reports that,
// and the window then shows no Rules section and no Always allow.
import { createHash } from 'node:crypto'

import { DEVICE_LEAD_PROFILE_PIN } from '@adea-ai/types'

import { PI_DEVICE_PRINCIPAL_ID, piHostAssertionIssuer, signPiDeviceAssertion } from './assertion'
import { canonicalJson } from './local-automations'
import {
  CONTROL_PLANE_AUDIENCE,
  CREDENTIAL_LIFETIME_MS,
  HOST_TIMEOUT_MS,
  MAX_BODY_BYTES,
  PI_DEVICE_LOCAL_KEY_ID,
  isRecord,
  opaqueId,
  type PiDeviceLocalHost,
} from './local-credentials'

const CONTRACT_VERSION = Object.freeze({ major: 4, minor: 0 })
const PROFILE_ID = /^prf_[0-9A-HJKMNP-TV-Z]{26}$/
const RULE_ID = /^rul_[0-9A-HJKMNP-TV-Z]{26}$/
const INTERACTION_ID = /^int_[0-9A-HJKMNP-TV-Z]{26}$/
const SLUG = /^[a-z][a-z0-9._-]{0,127}$/
const SCOPE = /^(\*|[a-z][a-z0-9._-]*:([^\s*]+\*?|\*))$/
const DIAGNOSTIC = /^[A-Z][A-Z0-9_]{0,63}$/
/** A capability probe is repeated after this long when the host said no, as it may be updated. */
const PROBE_RETRY_MS = 5 * 60_000

/** A refusal the window may show: a diagnostic code (the host's own, or this shell's). */
export class StandingRuleRefusal extends Error {
  constructor(readonly code: string) {
    super(code)
    this.name = 'StandingRuleRefusal'
  }
}

export type StandingRulesHost = Readonly<{
  /** One operation for the workspace whose host runs here; resolves with the host's `data`. */
  call(workspaceId: string, operation: string, input: unknown): Promise<unknown>
}>

type Route = Readonly<{
  path: string
  operation: string
  scope: 'standing-rule:read' | 'standing-rule:write'
  kind: 'read' | 'command'
  /** The operation's parameters or payload from the window's input, or undefined when refused. */
  shape: (input: Record<string, unknown>) => Record<string, unknown> | undefined
}>

const text = (value: unknown, pattern: RegExp) =>
  typeof value === 'string' && pattern.test(value) ? value : undefined
const label = (value: unknown) =>
  typeof value === 'string' && value.trim() && value.trim().length <= 160 ? value.trim() : undefined
const revision = (value: unknown) =>
  typeof value === 'number' && Number.isInteger(value) && value >= 1 ? value : undefined

const ROUTES: Readonly<Record<string, Route>> = {
  list: {
    path: '/v1/standing-rules/list',
    operation: 'standing-rule.list',
    scope: 'standing-rule:read',
    kind: 'read',
    shape: (input) => {
      const profileId = text(input.profileId, PROFILE_ID)
      return profileId ? { profileId } : undefined
    },
  },
  grant: {
    path: '/v1/standing-rules/grant',
    operation: 'standing-rule.grant',
    scope: 'standing-rule:write',
    kind: 'command',
    shape: (input) => {
      const profileId = text(input.profileId, PROFILE_ID)
      const tool = text(input.tool, SLUG)
      const action = text(input.action, SLUG)
      const scope = text(input.scope, SCOPE)
      const named = label(input.label)
      // The approval it came from is a note on the rule: one the host would not accept is left off.
      const source = text(input.sourceInteractionId, INTERACTION_ID)
      if (!profileId || !tool || !action || !scope || !named) return undefined
      return {
        profileId,
        tool,
        action,
        scope,
        label: named,
        ...(source ? { sourceInteractionId: source } : {}),
      }
    },
  },
  edit: {
    path: '/v1/standing-rules/edit',
    operation: 'standing-rule.edit',
    scope: 'standing-rule:write',
    kind: 'command',
    shape: (input) => {
      const profileId = text(input.profileId, PROFILE_ID)
      const ruleId = text(input.ruleId, RULE_ID)
      const expectedRevision = revision(input.expectedRevision)
      const scope = input.scope === undefined ? undefined : text(input.scope, SCOPE)
      const named = input.label === undefined ? undefined : label(input.label)
      if (!profileId || !ruleId || !expectedRevision) return undefined
      if ((input.scope !== undefined && !scope) || (input.label !== undefined && !named))
        return undefined
      return {
        profileId,
        ruleId,
        expectedRevision,
        ...(scope ? { scope } : {}),
        ...(named ? { label: named } : {}),
      }
    },
  },
  revoke: {
    path: '/v1/standing-rules/revoke',
    operation: 'standing-rule.revoke',
    scope: 'standing-rule:write',
    kind: 'command',
    shape: (input) => {
      const profileId = text(input.profileId, PROFILE_ID)
      const ruleId = text(input.ruleId, RULE_ID)
      return profileId && ruleId ? { profileId, ruleId } : undefined
    },
  },
}

export function createStandingRulesHost(options: {
  host: () => PiDeviceLocalHost | undefined
  fetchImpl?: typeof fetch
  now?: () => number
}): StandingRulesHost {
  const doFetch = options.fetchImpl ?? fetch
  const now = () => options.now?.() ?? Date.now()
  // Per running host: whether it serves the capability, and when that was last asked.
  const probes = new WeakMap<PiDeviceLocalHost, { available: boolean; at: number }>()

  const envelope = (host: PiDeviceLocalHost, route: Route, fields: Record<string, unknown>) => {
    const at = now()
    const common = {
      caller: { servicePrincipalId: PI_DEVICE_PRINCIPAL_ID },
      contractVersion: CONTRACT_VERSION,
      correlation: { traceId: opaqueId('trc', at) },
      operation: route.operation,
      requestId: opaqueId('req', at),
      workspaceId: host.pairing.controlPlaneWorkspaceId,
    }
    if (route.kind === 'read')
      return { ...common, parameters: fields, requestedAt: new Date(at).toISOString() }
    return {
      ...common,
      commandId: opaqueId('cmd', at),
      idempotencyKey: `adea-standing-rule:${opaqueId('k', at)}`,
      issuedAt: new Date(at).toISOString(),
      payload: fields,
      payloadHash: createHash('sha256').update(canonicalJson(fields)).digest('hex'),
    }
  }

  /** The host's answer: `data` on success; a refusal names only its diagnostic code. */
  const post = async (
    host: PiDeviceLocalHost,
    route: Route,
    fields: Record<string, unknown>
  ): Promise<Readonly<{ status: number; data?: unknown; code?: string }>> => {
    const body = envelope(host, route, fields)
    const serialized = JSON.stringify(body)
    if (serialized.length > MAX_BODY_BYTES) throw new StandingRuleRefusal('request_too_large')
    const { token } = signPiDeviceAssertion({
      audience: CONTROL_PLANE_AUDIENCE,
      keyId: PI_DEVICE_LOCAL_KEY_ID,
      issuer: piHostAssertionIssuer(host.pairing),
      controlPlaneWorkspaceId: host.pairing.controlPlaneWorkspaceId,
      signingKey: host.identity.localServiceKey,
      scopes: [route.scope],
      now: now(),
      lifetimeMs: CREDENTIAL_LIFETIME_MS,
    })
    let response: Response
    try {
      response = await doFetch(new URL(route.path, host.hostOrigin), {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          'x-correlation-id': body.correlation.traceId,
        },
        body: serialized,
        redirect: 'manual',
        signal: AbortSignal.timeout(HOST_TIMEOUT_MS),
      })
    } catch {
      host.recheck()
      throw new StandingRuleRefusal('pi_device_unavailable')
    }
    if (response.status >= 500) host.recheck()
    const answer: unknown = await response.json().catch(() => null)
    if (!isRecord(answer) || answer.requestId !== body.requestId) return { status: response.status }
    if (response.ok) return { status: response.status, data: answer.data }
    const code = isRecord(answer.error) ? answer.error.code : undefined
    return typeof code === 'string' && DIAGNOSTIC.test(code)
      ? { status: response.status, code }
      : { status: response.status }
  }

  const runningHost = (workspaceId: string) => {
    const running = options.host()
    if (!running || running.workspaceId !== workspaceId || !running.ready())
      throw new StandingRuleRefusal('pi_device_unavailable')
    return running
  }

  // The probe lists the Octy lead's rules: a host without the routes answers 404.
  const PROBE_PROFILE = DEVICE_LEAD_PROFILE_PIN.profileId
  const available = async (host: PiDeviceLocalHost): Promise<boolean> => {
    const known = probes.get(host)
    if (known && (known.available || now() - known.at < PROBE_RETRY_MS)) return known.available
    const answer = await post(host, ROUTES.list!, { profileId: PROBE_PROFILE })
    const served = answer.status !== 404
    if (answer.status < 500) probes.set(host, { available: served, at: now() })
    return served && answer.status < 500
  }

  return {
    async call(workspaceId, operation, input) {
      const host = runningHost(workspaceId)
      if (operation === 'available') return { available: await available(host) }
      const route = Object.hasOwn(ROUTES, operation) ? ROUTES[operation] : undefined
      const fields = route && isRecord(input) ? route.shape(input) : undefined
      if (!route || !fields) throw new StandingRuleRefusal('invalid_request')
      if (!(await available(host))) throw new StandingRuleRefusal('standing_rules_unsupported')
      const answer = await post(host, route, fields)
      if (answer.status >= 200 && answer.status < 300 && isRecord(answer.data)) return answer.data
      throw new StandingRuleRefusal(answer.code ?? 'pi_device_unavailable')
    },
  }
}
