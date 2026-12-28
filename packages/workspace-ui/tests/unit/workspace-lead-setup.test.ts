import { describe, expect, test } from 'bun:test'
import { DEVICE_LEAD_PROFILE_PIN, type AgentSummary } from '@adea-ai/types'
import type {
  ApiModelConnectionsResponse,
  ApiWorkspaceModelDefaults,
} from '@adea-ai/api-client/model-connections'
import type { ConnectableHarness } from '@adea-ai/types/dev-runtime'
import { readDirectLaunchModel } from '../../src/direct-session-model'
import { signInRows, signInStatusText } from '../../src/harness-sign-ins-model'
import { projectWorkspaceLeadSetup } from '../../src/workspace-lead-setup'

const connectionRef = `mconn_${'a'.repeat(32)}`
const lead = {
  id: 'lead-1',
  isWorkspaceLead: true,
  lifecycleState: 'active',
  profile: {
    id: DEVICE_LEAD_PROFILE_PIN.profileId,
    state: 'available',
    version: DEVICE_LEAD_PROFILE_PIN.profileVersion,
  },
  name: 'Workspace lead',
  presentationMetadata: {},
  createdAt: '2026-10-01T00:00:00.000Z',
  updatedAt: '2026-10-01T00:00:00.000Z',
  workspaceId: 'workspace-1',
} as AgentSummary

const defaults: ApiWorkspaceModelDefaults = {
  revision: 1,
  lead: { connectionRef, providerModel: 'fixture-model' },
}

function inventory(ready: boolean): ApiModelConnectionsResponse {
  return {
    availability: 'available',
    canManage: true,
    target: {
      location: 'local_device',
      harness: 'pi_durable',
      harnessVersion: '1.0.0',
      providerBinding: 'pi_durable_models',
    },
    connections: [
      {
        connectionRef,
        revision: 1,
        provider: 'fixture-provider',
        accountRef: 'provider-account',
        authKind: 'api_key',
        fundingSource: 'byo_api',
        status: 'active',
        models: [
          {
            providerModel: 'fixture-model',
            readiness: ready
              ? { ready: true, reasonCode: 'READY', remedy: null }
              : { ready: false, reasonCode: 'QUOTA_EXHAUSTED', remedy: null },
          },
        ],
      },
    ],
  }
}

describe('lead-specific setup projection', () => {
  test('no lead is missing, or provisioning_failed when the protected route failed', () => {
    expect(
      projectWorkspaceLeadSetup({ lead: null, connections: inventory(true), defaults }).state
    ).toBe('missing')
    expect(
      projectWorkspaceLeadSetup({
        lead: null,
        provisioning: 'failed',
        connections: inventory(true),
        defaults,
      }).state
    ).toBe('provisioning_failed')
  })

  test('an active available-profile roster agent that is not the lead never reads as ready', () => {
    const other = { ...lead, id: 'agent-2', isWorkspaceLead: false } as AgentSummary
    expect(
      projectWorkspaceLeadSetup({ lead: other, connections: inventory(true), defaults }).state
    ).toBe('missing')
  })

  test('an archived lead is inactive, not ready', () => {
    expect(
      projectWorkspaceLeadSetup({
        lead: { ...lead, lifecycleState: 'archived' } as AgentSummary,
        connections: inventory(true),
        defaults,
      }).state
    ).toBe('inactive')
  })

  test('a lead whose profile is not available stays profile-blocked even with a ready model', () => {
    expect(
      projectWorkspaceLeadSetup({
        lead: { ...lead, profile: { ...lead.profile, state: 'missing' } } as AgentSummary,
        connections: inventory(true),
        defaults,
      }).state
    ).toBe('profile_unavailable')
  })

  test("a lead pinned to a profile the machine can't run says so, even with a ready model", () => {
    for (const profile of [
      { ...lead.profile, id: 'lead-profile' },
      { ...lead.profile, version: 'pfv_other' },
    ])
      expect(
        projectWorkspaceLeadSetup({
          lead: { ...lead, profile } as AgentSummary,
          connections: inventory(true),
          defaults,
        })
      ).toEqual({
        state: 'profile_not_on_device',
        detail:
          "This machine can't run this agent's profile. Choose the built-in Octy profile in Customize.",
      })
  })

  test('funding fails closed: no lead default, unavailable inventory, or a non-ready model', () => {
    expect(
      projectWorkspaceLeadSetup({ lead, connections: inventory(true), defaults: null }).state
    ).toBe('funding_blocked')
    expect(
      projectWorkspaceLeadSetup({
        lead,
        connections: { ...inventory(true), availability: 'unavailable' },
        defaults,
      }).state
    ).toBe('funding_blocked')
    expect(projectWorkspaceLeadSetup({ lead, connections: inventory(false), defaults }).state).toBe(
      'funding_blocked'
    )
  })

  test('setup_ready only when the existing lead role model is eligible for an active lead', () => {
    const result = projectWorkspaceLeadSetup({ lead, connections: inventory(true), defaults })
    expect(result.state).toBe('setup_ready')
    if (result.state === 'setup_ready')
      expect(result.model.choice.providerModel).toBe('fixture-model')
  })

  test('a blocked lead never blocks a direct session: it keeps its own role and model', async () => {
    const directConnection = `mconn_${'b'.repeat(32)}`
    const connections: ApiModelConnectionsResponse = {
      ...inventory(false),
      connections: [
        ...inventory(false).connections,
        {
          ...inventory(true).connections[0]!,
          connectionRef: directConnection,
          models: [
            {
              providerModel: 'direct-model',
              readiness: { ready: true, reasonCode: 'READY', remedy: null },
            },
          ],
        },
      ],
    }
    const withDirect: ApiWorkspaceModelDefaults = {
      ...defaults,
      direct: { connectionRef: directConnection, providerModel: 'direct-model' },
    }
    expect(projectWorkspaceLeadSetup({ lead, connections, defaults: withDirect }).state).toBe(
      'funding_blocked'
    )
    const client = (value: ApiWorkspaceModelDefaults | null) => ({
      getWorkspaceModelDefaults: async () => ({
        availability: 'available' as const,
        canManage: true,
        defaults: value,
      }),
      listModelConnections: async () => connections,
    })
    expect(await readDirectLaunchModel(client(withDirect), 'workspace-1')).toEqual({
      kind: 'model',
      modelId: 'direct-model',
    })
    // With no direct default, the session starts on the harness default, whatever the lead's state.
    expect(await readDirectLaunchModel(client(defaults), 'workspace-1')).toEqual({
      kind: 'harness_default',
    })
  })
  test('with the lead setup-blocked, a signed-in native child is startable and a signed-out one shows its sign-in remedy', async () => {
    // Native child fixture: this machine's discovery found Claude Code signed in with a
    // subscription and Codex installed but not signed in.
    const nativeChildren: ConnectableHarness[] = [
      {
        harnessId: 'claude-code',
        displayName: 'Claude Code',
        accountHosts: ['api.anthropic.com'],
        auth: 'ready',
      },
      {
        harnessId: 'codex',
        displayName: 'Codex',
        accountHosts: ['api.openai.com'],
        auth: 'required',
      },
    ]
    // The Claude subscription login is listed for the Pi lead's target too, where the machine says
    // it cannot be used: the lead stays blocked before any inference.
    const subscriptionRef = `mconn_${'c'.repeat(32)}`
    const connections: ApiModelConnectionsResponse = {
      ...inventory(true),
      connections: [
        {
          ...inventory(true).connections[0]!,
          connectionRef: subscriptionRef,
          provider: 'anthropic',
          accountRef: 'claude-code-login',
          authKind: 'provider_subscription',
          fundingSource: 'external_subscription',
          models: [
            {
              providerModel: 'claude-sonnet',
              readiness: { ready: false, reasonCode: 'AUTH_MODE_UNSUPPORTED', remedy: null },
            },
          ],
        },
      ],
    }
    const leadDefaults: ApiWorkspaceModelDefaults = {
      revision: 1,
      lead: { connectionRef: subscriptionRef, providerModel: 'claude-sonnet' },
    }
    const setup = projectWorkspaceLeadSetup({ lead, connections, defaults: leadDefaults })
    expect(setup.state).toBe('funding_blocked')
    expect(setup.detail).toContain('Choose a ready model')

    // Direct work to the signed-in native child starts on the harness's own sign-in and model:
    // the blocked lead and its model listing are never consulted.
    const rows = signInRows(nativeChildren)
    expect(rows.map((row) => [row.provider.harnessId, row.state])).toEqual([
      ['claude-code', 'signed_in'],
      ['codex', 'sign_in'],
    ])
    expect(signInStatusText(rows[0]!)).toBe('Signed in')
    let listed = false
    const client = {
      getWorkspaceModelDefaults: async () => ({
        availability: 'available' as const,
        canManage: true,
        defaults: leadDefaults,
      }),
      listModelConnections: async () => {
        listed = true
        return connections
      },
    }
    expect(await readDirectLaunchModel(client, 'workspace-1')).toEqual({ kind: 'harness_default' })
    expect(listed).toBe(false)

    // The signed-out native child names its own remedy, sign in, not the lead's model remedy.
    expect(signInStatusText(rows[1]!)).toBe('Not signed in')
    expect(signInRows([{ ...nativeChildren[1]!, auth: 'expired' }])[1]!.state).toBe('expired')
    // Neither child's sign-in changes the lead's state.
    expect(projectWorkspaceLeadSetup({ lead, connections, defaults: leadDefaults })).toEqual(setup)
  })
})
