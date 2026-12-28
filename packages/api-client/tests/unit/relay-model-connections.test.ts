import { expect, test } from 'bun:test'
import { ModelMetadataUnavailable, PI_DURABLE_MODEL_TARGET } from '../../src/model-projections'
import type { RelayDeviceAnswer } from '../../src/relay-device-fetch'
import { createRelayModelConnections } from '../../src/relay-model-connections'

const workspaceId = `wsp_${'0'.repeat(26)}`
const adeaWorkspaceId = 'workspace-adea'
const connectionRef = `mconn_${'a'.repeat(32)}`
const selectionRef = `msel_${'b'.repeat(32)}`
const now = 1_800_000_000_000

const connection = (status: 'active' | 'revoked') => ({
  connectionRef,
  revision: 2,
  provider: 'openai',
  accountRef: 'acct_1',
  authKind: 'api_key',
  fundingSource: 'byo_api',
  status,
  workspaceId,
  credentialRef: 'cred_secret_ref',
})

/** A machine that answers each model envelope with the given data, or refuses. */
function machine(data: Record<string, unknown>, refuse?: { status: number; code: string }) {
  const seen: { path: string; body: Record<string, unknown> }[] = []
  const call = async (request: { path: string; body?: unknown }): Promise<RelayDeviceAnswer> => {
    const body = request.body as Record<string, unknown>
    seen.push({ path: request.path, body })
    const attestation = { result: { signed: seen.length }, plaintext: `p${seen.length}` }
    if (refuse) return { status: refuse.status, body: { code: refuse.code }, attestation }
    return {
      status: 200,
      body: { requestId: body.requestId, correlation: body.correlation, data },
      attestation,
    }
  }
  return { seen, call }
}

const models = (call: ReturnType<typeof machine>['call'], canManage = true) =>
  createRelayModelConnections({ call, workspaceId, adeaWorkspaceId, canManage, now: () => now })

test('lists the machine connections for the Pi Durable target, projected for the product', async () => {
  const device = machine({
    connections: [
      {
        connection: connection('active'),
        models: [{ providerModel: 'gpt-5', readiness: { ready: true, reasonCode: 'READY' } }],
      },
    ],
  })
  const result = await models(device.call, false).listModelConnections(adeaWorkspaceId)
  expect(device.seen[0]!.path).toBe('/v1/model-connections/list')
  expect(device.seen[0]!.body.operation).toBe('model-connections.list')
  expect(device.seen[0]!.body.parameters).toEqual({ target: PI_DURABLE_MODEL_TARGET })
  expect(result.availability).toBe('available')
  expect(result.canManage).toBe(false)
  expect(result.connections[0]!.connectionRef).toBe(connectionRef)
  expect(result.connections[0]!.models[0]!.readiness.ready).toBe(true)
  // Only allow-listed fields reach the product.
  expect(JSON.stringify(result)).not.toContain('cred_secret_ref')
})

test('a native-only subscription login keeps the machine’s unsupported-auth reading for the Pi lead', async () => {
  const subscriptionRef = `mconn_${'c'.repeat(32)}`
  const device = machine({
    connections: [
      {
        connection: connection('active'),
        models: [{ providerModel: 'gpt-5', readiness: { ready: true, reasonCode: 'READY' } }],
      },
      {
        connection: {
          ...connection('active'),
          connectionRef: subscriptionRef,
          provider: 'anthropic',
          accountRef: 'claude-code-login',
          authKind: 'provider_subscription',
          fundingSource: 'external_subscription',
        },
        models: [
          {
            providerModel: 'claude-sonnet',
            readiness: { ready: false, reasonCode: 'AUTH_MODE_UNSUPPORTED' },
          },
        ],
      },
    ],
  })
  const result = await models(device.call).listModelConnections(adeaWorkspaceId)
  // The listing is asked for the Pi Durable target, which is the lead's runtime.
  expect(device.seen[0]!.body.parameters).toEqual({ target: PI_DURABLE_MODEL_TARGET })
  expect(
    result.connections.map((entry) => [
      entry.authKind,
      entry.models[0]!.readiness.ready,
      entry.models[0]!.readiness.reasonCode,
      entry.models[0]!.readiness.remedy?.action ?? null,
    ])
  ).toEqual([
    ['api_key', true, 'READY', null],
    ['provider_subscription', false, 'AUTH_MODE_UNSUPPORTED', 'choose_supported_auth'],
  ])
  // A lead selection the machine refuses for its auth mode keeps that reason, not a generic one.
  const refused = await models(machine({}, { status: 409, code: 'AUTH_MODE_UNSUPPORTED' }).call)
    .resolveWorkspaceModelSelection(adeaWorkspaceId, {
      role: 'lead',
      override: { connectionRef: subscriptionRef, providerModel: 'claude-sonnet' },
    })
    .catch((cause) => cause)
  expect(refused).toBeInstanceOf(ModelMetadataUnavailable)
  expect(refused.code).toBe('AUTH_MODE_UNSUPPORTED')
})

test('a change runs as a command keyed by the request idempotency key', async () => {
  const lead = { connectionRef, providerModel: 'gpt-5' }
  const device = machine({ defaults: { workspaceId, revision: 2, lead } })
  const input = { expectedRevision: 1, lead }
  await models(device.call).setWorkspaceModelDefaults(adeaWorkspaceId, {
    ...input,
    idempotencyKey: 'defaults-1',
  })
  const body = device.seen[0]!.body
  expect(device.seen[0]!.path).toBe('/v1/model-connections/defaults/set')
  expect(body.idempotencyKey).toBe('defaults-1')
  expect(body.payload).toEqual(input)
  expect(typeof body.payloadHash).toBe('string')
})

test('a selection must match the requested override and target', async () => {
  const selection = {
    schemaVersion: 'model-selection/v1',
    workspaceId,
    selectionRef,
    selectionRevision: 1,
    connectionRef,
    provider: 'openai',
    providerModel: 'gpt-5',
    authKind: 'api_key',
    fundingSource: 'byo_api',
    ...PI_DURABLE_MODEL_TARGET,
  }
  const client = models(machine({ selection }).call)
  const { selection: resolved } = await client.resolveWorkspaceModelSelection(adeaWorkspaceId, {
    role: 'lead',
    override: { connectionRef, providerModel: 'gpt-5' },
  })
  expect(resolved.selectionRef).toBe(selectionRef)
  expect(resolved.target).toEqual(PI_DURABLE_MODEL_TARGET)
  await expect(
    client.resolveWorkspaceModelSelection(adeaWorkspaceId, {
      role: 'lead',
      override: { connectionRef, providerModel: 'other' },
    })
  ).rejects.toBeInstanceOf(ModelMetadataUnavailable)
  await expect(
    models(
      machine({ selection: { ...selection, harness: 'pi' } }).call
    ).resolveWorkspaceModelSelection(adeaWorkspaceId, { role: 'lead' })
  ).rejects.toBeInstanceOf(ModelMetadataUnavailable)
})

test('a refusal keeps only its readiness reason, and other workspaces are refused', async () => {
  const refused = models(machine({}, { status: 409, code: 'CREDENTIAL_REVOKED' }).call)
  const error = await refused.getWorkspaceModelDefaults(adeaWorkspaceId).catch((cause) => cause)
  expect(error).toBeInstanceOf(ModelMetadataUnavailable)
  expect(error.code).toBe('CREDENTIAL_REVOKED')
  const leaked = await models(machine({}, { status: 500, code: 'PROVIDER_SAID_SOMETHING' }).call)
    .getWorkspaceModelDefaults(adeaWorkspaceId)
    .catch((cause) => cause)
  expect(leaked.code).toBe('READINESS_UNAVAILABLE')
  const device = machine({ defaults: null })
  await expect(models(device.call).listModelConnections('other')).rejects.toBeInstanceOf(
    ModelMetadataUnavailable
  )
  expect(device.seen).toHaveLength(0)
})

test('funding is projected for the Adea workspace and expires on the session clock', async () => {
  const binding = {
    executionId: `exe_${'0'.repeat(26)}`,
    attemptId: `att_${'0'.repeat(26)}`,
    selectionRef,
    selectionRevision: 1,
  }
  const funding = (expiresAt: string) => ({
    schemaVersion: 'model-funding-display/v1',
    workspaceId,
    ...binding,
    state: 'ready',
    provider: 'openai',
    providerModel: 'gpt-5',
    accountRef: 'acct_1',
    authKind: 'api_key',
    fundingSource: 'byo_api',
    authorizationRef: 'auth_1',
    fundingOwner: {
      ownerRef: 'owner_1',
      kind: 'provider_account',
      displayName: 'Andrew',
      revision: 1,
      evidenceRef: 'ev_1',
    },
    authorityRevision: 1,
    expiresAt,
  })
  const ready = await models(
    machine({ funding: funding(new Date(now + 60_000).toISOString()) }).call
  ).getModelSelectionFunding(adeaWorkspaceId, binding)
  expect(ready.funding.workspaceId).toBe(adeaWorkspaceId)
  expect(ready.funding.state).toBe('ready')
  expect(JSON.stringify(ready)).not.toContain('auth_1')
  const expired = await models(
    machine({ funding: funding(new Date(now - 1).toISOString()) }).call
  ).getModelSelectionFunding(adeaWorkspaceId, binding)
  expect(expired.funding.state).toBe('blocked')
})
