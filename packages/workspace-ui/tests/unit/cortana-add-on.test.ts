import { expect, test } from 'bun:test'
import {
  CORTANA_ADD_ON_ENTRY_ID,
  addOnPermissionCopy,
  cortanaContextDisposition,
  cortanaProposalDecision,
  cortanaProposalStatusCopy,
  proposalsNeedingOwner,
  resolveAddOnActivation,
  trustedFirstPartyAddOns,
  type CortanaOutcomeCode,
  type CortanaProposalView,
} from '../../src/cortana-add-on'
import { resolveAppActivation } from '../../src/app-library'
import type { WorkspacePlugin } from '../../src/platform'

const permissions = [...trustedFirstPartyAddOns[CORTANA_ADD_ON_ENTRY_ID]!.requestedPermissions]

const plugin = (overrides: Partial<WorkspacePlugin> = {}): WorkspacePlugin =>
  ({
    auth: 'workspace',
    category: 'productivity',
    capabilities: ['context'],
    description: 'Memory and context for agents',
    iconKey: 'cortana',
    id: 'cortana',
    kind: 'connector',
    name: 'Cortana',
    ownership: 'public',
    publisher: 'Adea',
    source: 'adea-first-party',
    sourceRevision: 'rev-1',
    surfaces: ['app'],
    installed: true,
    installationStatus: 'installed',
    installationPlan: {
      planVersion: 2,
      strategy: 'component-adapter',
      compatibility: 'full',
      allowedToActivate: false,
      approvalRequired: true,
    },
    appSurface: {
      bundledEntryId: CORTANA_ADD_ON_ENTRY_ID,
      supportedPlatforms: ['darwin', 'linux', 'win32'],
      capabilities: ['context'],
      requestedPermissions: permissions,
      railContribution: 'none',
      digest: 'a'.repeat(64),
    },
    ...overrides,
  }) as WorkspacePlugin

test('the compiled Cortana add-on activates only through the full fail-closed order', () => {
  expect(resolveAddOnActivation(plugin())).toEqual({
    status: 'activatable',
    entryId: CORTANA_ADD_ON_ENTRY_ID,
    requestedPermissions: permissions,
  })
  const surface = plugin().appSurface!
  const cases: [Partial<WorkspacePlugin>, string][] = [
    [{ appSurface: { ...surface, bundledEntryId: undefined } }, 'catalog-only'],
    [{ installed: false }, 'not-installed'],
    [{ appSurface: { ...surface, bundledEntryId: 'adea.addon.other' } }, 'untrusted-entry'],
    [{ appSurface: { ...surface, digest: undefined } }, 'integrity-failure'],
    [
      { appSurface: { ...surface, requestedPermissions: [...permissions, 'network-any'] } },
      'integrity-failure',
    ],
    [{ installationPlan: undefined }, 'plan-unverified'],
    [{ sourceRevision: undefined }, 'stale'],
  ]
  for (const [override, reason] of cases)
    expect(resolveAddOnActivation(plugin(override))).toEqual({
      status: 'activation-unavailable',
      reason,
    } as never)
})

test('the add-on is not an app entry and never mounts a view', () => {
  expect(resolveAppActivation(plugin())).toEqual({
    status: 'activation-unavailable',
    reason: 'untrusted-entry',
  })
})

test('every requested permission has consent copy', () => {
  for (const permission of permissions) expect(addOnPermissionCopy[permission]).toBeTruthy()
})

test('agent turns continue on every Cortana outcome; only ok and degraded add context', () => {
  const codes: (CortanaOutcomeCode | 'not-installed')[] = [
    'not-installed',
    'ok',
    'degraded',
    'unavailable',
    'unauthorized',
    'stale',
    'insufficient',
    'over_budget',
    'incompatible',
    'cancelled',
    'rate_limited',
    'timed_out',
    'host_offline',
    'ambiguous_write',
  ]
  for (const code of codes) {
    const disposition = cortanaContextDisposition(code)
    expect(disposition.continueTurn).toBe(true)
    expect(disposition.useBundle).toBe(code === 'ok' || code === 'degraded')
  }
  expect(cortanaContextDisposition('degraded').degraded).toBe(true)
  expect(cortanaContextDisposition('unauthorized').ownerAction).toBe(true)
  expect(cortanaContextDisposition('not-installed').ownerAction).toBe(false)
})

const view = (state: CortanaProposalView['record']['state']): CortanaProposalView => ({
  record: {
    proposal: {
      contract_version: 'cortana.memory-proposal.v1',
      proposal_id: 'mwp_1',
      mapping_ref: 'map_1',
      principal_ref: 'agent-a',
      project_ref: 'proj-a',
      idempotency_key: 'turn-1',
      content_type: 'semantic',
      title: 'Release deploy',
      content: 'The release deploy runs from the staging host.',
      provenance: { turn: 'turn-1' },
      acl: ['proj-a'],
      created_at: '2026-10-31T00:00:00Z',
      expires_at: '2026-11-02T00:00:00Z',
      proposal_digest: 'b'.repeat(64),
    },
    state,
    updated_at: '2026-10-31T00:00:00Z',
  },
})

test('a decision echoes the reviewed digest and refuses self-approval', () => {
  expect(
    cortanaProposalDecision(view({ state: 'pending_approval' }), 'approved', 'octy-hq', 'a1')
  ).toEqual({
    proposal_id: 'mwp_1',
    proposal_digest: 'b'.repeat(64),
    decision: 'approved',
    approver_ref: 'octy-hq',
    approval_ref: 'a1',
  })
  expect(() =>
    cortanaProposalDecision(view({ state: 'pending_approval' }), 'approved', 'agent-a', 'a1')
  ).toThrow('CORTANA_APPROVER_INVALID')
  expect(() =>
    cortanaProposalDecision(view({ state: 'expired' }), 'approved', 'octy-hq', 'a1')
  ).toThrow('CORTANA_PROPOSAL_NOT_PENDING')
})

test('the owner queue holds pending and parked proposals only', () => {
  const parked = view({ state: 'reconciliation_required', approver_ref: 'o', approval_ref: 'a' })
  const done = view({
    state: 'applied',
    approver_ref: 'o',
    approval_ref: 'a',
    memory_id: 'm',
    memory_revision: 2,
  })
  expect(proposalsNeedingOwner([view({ state: 'pending_approval' }), parked, done])).toHaveLength(2)
  expect(cortanaProposalStatusCopy('reconciliation_required')).toContain(
    'Check whether it was saved'
  )
})
