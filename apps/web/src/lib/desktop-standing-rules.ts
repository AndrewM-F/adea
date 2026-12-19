// An agent's standing rules (#448): the Rules section of its Customize dialog and Always allow on
// its approvals, kept by this machine's Pi host's Control Plane
// (apps/desktop/shell/src/pi-device/local-standing-rules.ts). Every reply is decoded strictly to
// the fields the window shows; a refusal is its code only.
import type { OctyRule, OctyRulesService } from '@adea-ai/workspace-ui/platform'

import { invoke } from './desktop-bridge'

type Fields = Record<string, unknown>

function record(value: unknown): Fields {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new Error('corrupt_state')
  return value as Fields
}
const text = (value: unknown): string => {
  if (typeof value !== 'string') throw new Error('corrupt_state')
  return value
}

function decodeRule(value: unknown): OctyRule {
  const item = record(value)
  if (item.source !== 'approval' && item.source !== 'settings') throw new Error('corrupt_state')
  if (typeof item.revision !== 'number' || !Number.isInteger(item.revision) || item.revision < 1)
    throw new Error('corrupt_state')
  const revokedAt = typeof item.revokedAt === 'string' ? item.revokedAt : undefined
  return {
    ruleId: text(item.ruleId),
    tool: text(item.tool),
    action: text(item.action),
    scope: text(item.scope),
    label: text(item.label),
    source: item.source,
    createdAt: text(item.createdAt),
    revision: item.revision,
    ...(revokedAt === undefined ? {} : { revokedAt }),
  }
}

const call = async (workspaceId: string, operation: string, input: Fields = {}) =>
  record(await invoke<unknown>('standing_rules', { workspaceId, operation, input }))

export const desktopStandingRulesService: OctyRulesService = Object.freeze({
  available: async (workspaceId) =>
    (await call(workspaceId, 'available').catch(() => ({}) as Fields)).available === true,
  list: async ({ workspaceId, profileId }) => {
    const rules = (await call(workspaceId, 'list', { profileId })).rules
    if (!Array.isArray(rules)) throw new Error('corrupt_state')
    return rules.map(decodeRule)
  },
  grant: async ({ workspaceId, profileId }, rule, sourceApprovalId) =>
    decodeRule(
      (
        await call(workspaceId, 'grant', {
          profileId,
          tool: rule.tool,
          action: rule.action,
          scope: rule.scope,
          label: rule.label,
          ...(sourceApprovalId ? { sourceInteractionId: sourceApprovalId } : {}),
        })
      ).rule
    ),
  edit: async ({ workspaceId, profileId }, ruleId, change) =>
    decodeRule(
      (
        await call(workspaceId, 'edit', {
          profileId,
          ruleId,
          scope: change.scope,
          label: change.label,
          expectedRevision: change.expectedRevision,
        })
      ).rule
    ),
  revoke: async ({ workspaceId, profileId }, ruleId) =>
    decodeRule((await call(workspaceId, 'revoke', { profileId, ruleId })).rule),
})
