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
import { DEVICE_LEAD_PROFILE_PIN } from '@adea-ai/types'

import { createLocalControlPlaneClient, type ControlPlaneRoute } from './local-control-plane-client'
import { isRecord, type PiDeviceLocalHost } from './local-credentials'

const PROFILE_ID = /^prf_[0-9A-HJKMNP-TV-Z]{26}$/
const RULE_ID = /^rul_[0-9A-HJKMNP-TV-Z]{26}$/
const INTERACTION_ID = /^int_[0-9A-HJKMNP-TV-Z]{26}$/
const SLUG = /^[a-z][a-z0-9._-]{0,127}$/
const SCOPE = /^(\*|[a-z][a-z0-9._-]*:([^\s*]+\*?|\*))$/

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

type Route = ControlPlaneRoute<'standing-rule:read' | 'standing-rule:write'>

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
  const { available, post, runningHost } = createLocalControlPlaneClient({
    ...options,
    idempotencyPrefix: 'adea-standing-rule',
    // The Octy lead's rules.
    probe: { route: ROUTES.list!, fields: { profileId: DEVICE_LEAD_PROFILE_PIN.profileId } },
    refusal: (code) => new StandingRuleRefusal(code),
  })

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
