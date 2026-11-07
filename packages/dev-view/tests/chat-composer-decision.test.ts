import { describe, expect, test } from 'bun:test'

import {
  buildComposerDecisionRequest,
  composerPreferenceKey,
  loadComposerPreferences,
  resolveAndLaunchComposer,
  resolveDecisionLayer,
  resolvedLocationLabel,
  createControlPlaneDecisionLayerClient,
  DecisionLayerDeniedError,
  DecisionLayerUnavailableError,
  saveComposerPreferences,
  type DecisionLayerResolution,
  type DecisionResolutionRequest,
} from '../src/chat/composer'

const baseRequest = {
  caller: { servicePrincipalId: 'adea-desktop' },
  requestId: 'req_01',
  workspaceId: 'wsp_01',
  projectId: 'prj_01',
  correlation: { traceId: 'trc_01' },
  requestedAt: '2026-09-22T10:00:00.000Z',
  objective: 'Fix the login flow',
  agentProfile: { profileId: 'prf_01', profileVersionId: 'pfv_01' },
  availableRuntimes: [
    {
      runtimeDefinitionId: 'rtd_01',
      kind: 'local' as const,
      host: 'desktop' as const,
      transport: 'direct-local' as const,
      harnessIds: ['pi'],
      capabilities: ['workspace.read'],
    },
  ],
  entitlements: { modelAccess: 'provisioned' as const, grantedCapabilityNames: ['workspace.read'] },
  requiredCapabilities: ['workspace.read'],
  costLatencyPreference: 'balanced' as const,
  projectDefaults: {},
  profileDefaults: {},
}

const resolution: DecisionLayerResolution = {
  schemaVersion: 1,
  requestId: 'req_01',
  workspaceId: 'wsp_01',
  contractVersion: { major: 1, minor: 1 },
  resolvedAt: '2026-09-22T10:00:01.000Z',
  mode: 'auto',
  resolution: {
    harness: { harnessId: 'pi' },
    model: { modelId: 'model-1' },
    skills: { skillVersionIds: [] },
    capabilities: { capabilityNames: ['workspace.read'] },
    runtime: {
      runtimeDefinitionId: 'rtd_01',
      kind: 'local',
      host: 'desktop',
      transport: 'direct-local',
      harnessIds: ['pi'],
      capabilities: ['workspace.read'],
    },
    sandbox: { mode: 'managed', effectiveCapabilities: ['workspace.read'] },
    contextPackage: { mode: 'none' },
    delegation: {
      fanOut: 'none',
      promotion: 'review-required',
      identity: { servicePrincipalId: 'adea-desktop', workspaceId: 'wsp_01' },
      childCeiling: { runtimeDefinitionId: 'rtd_01', capabilityNames: ['workspace.read'] },
    },
  },
  trace: {},
  diagnostics: [],
  resolutionDigest: `sha256:${'a'.repeat(64)}`,
}

describe('chat decision-layer consumer', () => {
  test('Auto pins no local selection and Customize forwards explicit pins', () => {
    const auto = buildComposerDecisionRequest({ ...baseRequest, mode: 'auto' })
    expect(auto.contractVersion).toEqual({ major: 1, minor: 1 })
    // The UI's Mode travels to the Control Plane, which refuses pins in Auto.
    expect(auto.mode).toBe('auto')
    expect(auto.explicitPins).toEqual({})

    const customize = buildComposerDecisionRequest({
      ...baseRequest,
      mode: 'customize',
      explicitPins: { harness: { harnessId: 'pi' }, model: { modelId: 'model-1' } },
    })
    expect(customize.mode).toBe('customize')
    expect(customize.explicitPins).toEqual({
      harness: { harnessId: 'pi' },
      model: { modelId: 'model-1' },
    })
    expect(() =>
      buildComposerDecisionRequest({
        ...baseRequest,
        mode: 'auto',
        explicitPins: { model: { modelId: 'local-choice' } },
      })
    ).toThrow('Auto mode cannot carry explicit selection pins')

    // The location pin travels the same way (#37/#186): choosing a registered
    // runtime is an explicit selection, and it is refused in Auto mode for the
    // same reason the other pins are.
    const located = buildComposerDecisionRequest({
      ...baseRequest,
      mode: 'customize',
      explicitPins: { runtime: { runtimeDefinitionId: 'rtd_01' } },
    })
    expect(located.explicitPins).toEqual({ runtime: { runtimeDefinitionId: 'rtd_01' } })
    expect(() =>
      buildComposerDecisionRequest({
        ...baseRequest,
        mode: 'auto',
        explicitPins: { runtime: { runtimeDefinitionId: 'rtd_01' } },
      })
    ).toThrow('Auto mode cannot carry explicit selection pins')
  })

  test('the resolved location is labelled from the resolution, not from the request (#37/#186)', () => {
    const on = (host: 'desktop' | 'vps') =>
      resolvedLocationLabel({
        ...resolution,
        resolution: {
          ...resolution.resolution,
          runtime: { ...resolution.resolution.runtime, host },
        },
      })
    // Every runtime is the Local composition; the host names the machine.
    expect(on('desktop')).toBe('This device')
    expect(on('vps')).toBe('Your VPS')
    expect(resolvedLocationLabel(resolution)).toBe('This device')
  })

  test('the production client speaks decision.resolve and maps a denial to its diagnostic', async () => {
    const sent: Array<Readonly<Record<string, unknown>>> = []
    const client = (status: number, body: unknown) =>
      createControlPlaneDecisionLayerClient({
        apiContractVersion: { major: 3, minor: 0 },
        transport: async (path, envelope) => {
          expect(path).toBe('/v1/decisions/resolve')
          sent.push(envelope)
          return { status, body }
        },
      })
    const request = buildComposerDecisionRequest({ ...baseRequest, mode: 'auto' })

    await expect(
      resolveDecisionLayer(client(200, { data: resolution }), request)
    ).resolves.toMatchObject({ kind: 'resolved', resolution: { mode: 'auto' } })
    // The envelope carries the identity at the Control API version; the decision
    // inputs, including the Mode, ride as parameters.
    expect(sent[0]).toMatchObject({
      operation: 'decision.resolve',
      contractVersion: { major: 3, minor: 0 },
      caller: baseRequest.caller,
      requestId: baseRequest.requestId,
      workspaceId: baseRequest.workspaceId,
      projectId: baseRequest.projectId,
      requestedAt: baseRequest.requestedAt,
      parameters: { mode: 'auto', objective: 'Fix the login flow', explicitPins: {} },
    })
    expect(sent[0]?.parameters).not.toHaveProperty('contractVersion')
    expect(sent[0]?.parameters).not.toHaveProperty('caller')

    await expect(
      resolveDecisionLayer(
        client(422, { error: { code: 'AUTO_MODE_EXPLICIT_PIN', class: 'validation' } }),
        request
      )
    ).resolves.toMatchObject({ kind: 'failure', diagnostics: ['AUTO_MODE_EXPLICIT_PIN'] })
    await expect(
      client(422, { error: { code: 'DELEGATION_BEYOND_POLICY' } }).resolve(request)
    ).rejects.toBeInstanceOf(DecisionLayerDeniedError)
    for (const code of ['REQUIRED_CAPABILITY_NOT_RESOLVED', 'SANDBOX_PIN_MISMATCH'])
      await expect(
        resolveDecisionLayer(client(422, { error: { class: 'validation', code } }), request)
      ).resolves.toMatchObject({ kind: 'failure', action: 'retry', diagnostics: [code] })
    await expect(resolveDecisionLayer(client(401, {}), request)).resolves.toMatchObject({
      kind: 'failure',
      status: 'auth_required',
      action: 'sign_in',
    })
    await expect(resolveDecisionLayer(client(503, {}), request)).resolves.toMatchObject({
      kind: 'failure',
      status: 'unavailable',
      action: 'retry',
    })
  })

  test('submits to the client and hands the validated response to the #400 launch adapter', async () => {
    const requests: DecisionResolutionRequest[] = []
    let launch: DecisionLayerResolution | undefined
    const outcome = await resolveAndLaunchComposer(
      {
        client: {
          resolve: async (request) => {
            requests.push(request)
            return resolution
          },
        },
        onResolved: (value) => {
          launch = value
        },
      },
      buildComposerDecisionRequest({ ...baseRequest, mode: 'auto' })
    )
    expect(outcome.kind).toBe('resolved')
    expect(requests).toHaveLength(1)
    expect(launch?.resolution.harness.harnessId).toBe('pi')
  })

  test('fails closed with one typed recovery when the channel or resolution is unavailable', async () => {
    await expect(
      resolveDecisionLayer(
        undefined,
        buildComposerDecisionRequest({ ...baseRequest, mode: 'auto' })
      )
    ).resolves.toMatchObject({
      kind: 'failure',
      status: 'unavailable',
      action: 'retry',
    })

    await expect(
      resolveDecisionLayer(
        {
          resolve: async () => ({ ...resolution, diagnostics: ['MODEL_ACCESS_NOT_ENTITLED'] }),
        },
        buildComposerDecisionRequest({ ...baseRequest, mode: 'auto' })
      )
    ).resolves.toMatchObject({
      kind: 'failure',
      status: 'unavailable',
      diagnostics: ['MODEL_ACCESS_NOT_ENTITLED'],
    })

    await expect(
      resolveDecisionLayer(
        {
          resolve: async () => {
            throw new DecisionLayerUnavailableError('auth_required', 'Sign in to continue.')
          },
        },
        buildComposerDecisionRequest({ ...baseRequest, mode: 'auto' })
      )
    ).resolves.toMatchObject({ kind: 'failure', status: 'auth_required', action: 'sign_in' })
  })

  test('scopes preferences per user and project and stores no credential values', () => {
    const values = new Map<string, string>()
    const store = {
      read: (key: string) => values.get(key),
      write: (key: string, value: string) => values.set(key, value),
    }
    saveComposerPreferences(store, {
      schemaVersion: 1,
      accountId: 'account-1',
      workspaceId: 'workspace-1',
      projectId: 'project-1',
      mode: 'customize',
      agentProfileId: 'profile-1',
      favorites: ['pi'],
      recents: ['pi'],
    })
    expect(
      values.has(
        composerPreferenceKey({
          accountId: 'account-1',
          workspaceId: 'workspace-1',
          projectId: 'project-2',
        })
      )
    ).toBe(false)
    expect(
      values.get(
        composerPreferenceKey({
          accountId: 'account-1',
          workspaceId: 'workspace-1',
          projectId: 'project-1',
        })
      )
    ).not.toContain('token')
    expect(
      loadComposerPreferences(store, {
        accountId: 'account-1',
        workspaceId: 'workspace-1',
        projectId: 'project-1',
      })
    ).toMatchObject({ mode: 'customize', projectId: 'project-1' })
  })
})
