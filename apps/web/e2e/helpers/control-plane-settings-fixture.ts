import { createApiClient, type AgentHqApiClient } from '@adea-ai/api-client'
import type {
  AgentHqModelConnectionsClient,
  ApiModelChoice,
  ApiModelConnection,
  ApiWorkspaceModelDefaults,
} from '@adea-ai/api-client/model-connections'
import { ModelMetadataUnavailable } from '@adea-ai/api-client/model-projections'
import { runtimeInventoryFixtureResponse } from './runtime-inventory-fixture'

function record(method: string, path: string, body: unknown) {
  const root = document.querySelector('#harness-root')
  const requests = JSON.parse(root?.getAttribute('data-requests') ?? '[]') as unknown[]
  requests.push({ body, method, path })
  root?.setAttribute('data-requests', JSON.stringify(requests))
}

/**
 * An in-memory stand-in for Adea's workspace Skills routes and the desktop
 * app's provider key answers, for the settings harness. `scoped` serves a
 * workspace skill, a read-only system skill and the machine's provider keys;
 * `unavailable` answers the Skills routes the way a deployment without a
 * signing key does (`503 CONTROL_PLANE_UNAVAILABLE`) and provider keys the way
 * a page outside the desktop app does (no route, `404`). Each request's
 * method, path and body are appended to `data-requests` on the harness root
 * so the spec can assert what left the page.
 */
export function controlPlaneSettingsClient(
  mode: 'scoped' | 'unavailable',
  workspaceId = 'workspace-settings-e2e'
): AgentHqApiClient {
  let skillLifecycle = 'published'
  const machine = providerMachine()
  const connections = machine.keys
  const skills = () => ({
    canManage: true,
    items: [
      {
        createdAt: '2026-10-06T12:00:00.000Z',
        displayName: 'Release notes',
        id: 'skl_01JABCDEF0123456789ABCDEFG',
        kind: 'skill',
        latestVersion: {
          contentDigest: `sha256:${'c'.repeat(64)}`,
          createdAt: '2026-10-06T12:00:00.000Z',
          lifecycle: skillLifecycle,
          revision: skillLifecycle === 'published' ? 2 : 3,
          version: '1.0.0',
          versionId: 'skv_01JABCDEF0123456789ABCDEFG',
        },
        owner: 'workspace',
        readOnly: false,
      },
      {
        createdAt: '2026-10-06T12:00:00.000Z',
        displayName: 'Code review',
        id: 'skl_01JABCDEF0123456789ABCDEFH',
        kind: 'skill',
        latestVersion: {
          contentDigest: `sha256:${'d'.repeat(64)}`,
          createdAt: '2026-10-06T12:00:00.000Z',
          lifecycle: 'published',
          revision: 1,
          version: '2.1.0',
          versionId: 'skv_01JABCDEF0123456789ABCDEFH',
        },
        owner: 'system',
        readOnly: true,
      },
    ],
  })
  const client = createApiClient({
    baseUrl: '/api',
    fetchImpl: async (input, init) => {
      const url = new URL(String(input), window.location.origin)
      const method = init?.method ?? 'GET'
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null
      // Record the secret's length only: the harness page must never hold it.
      record(
        method,
        url.pathname,
        typeof body?.secret === 'string'
          ? { ...body, secret: `<${body.secret.length} characters>` }
          : body
      )
      if (mode === 'unavailable' && url.pathname.includes('/provider-keys'))
        return Response.json({ code: 'NOT_FOUND' }, { status: 404 })
      if (mode === 'unavailable')
        return Response.json(
          { code: 'CONTROL_PLANE_UNAVAILABLE', message: 'Control Plane is not configured' },
          { status: 503 }
        )
      // General reads the owner's archived workspaces (#1175). The harness keeps none, so the list is
      // empty; the request above is recorded like every other, and specs assert it by method and path.
      if (url.pathname === '/api/workspaces/archived' && method === 'GET')
        return Response.json({ workspaces: [] })
      // General also reads the workspace's archived projects; the harness keeps none either.
      if (/^\/api\/v1\/workspaces\/[^/]+\/projects$/u.test(url.pathname) && method === 'GET')
        return Response.json([])
      const runtimeInventory = await runtimeInventoryFixtureResponse(url, init?.signal ?? undefined)
      if (runtimeInventory) return runtimeInventory
      const path = url.pathname.replace(/^\/api\/workspaces\/[^/]+\//u, '')
      if (path === 'skills' && method === 'GET') return Response.json(skills())
      if (path === 'skills/profiles') return Response.json({ canManage: true, items: [] })
      if (path.endsWith('/deprecate')) {
        skillLifecycle = 'deprecated'
        return Response.json({ changed: [], item: skills().items[0] })
      }
      if (path === 'provider-keys' && method === 'GET')
        return Response.json({ canManage: true, connections })
      if (path === 'provider-keys' && method === 'POST') {
        const provider = String(body?.provider)
        machine.sequence += 1
        const connection: FixtureKey = {
          connectorRef: `connector:${provider}`,
          createdAt: '2026-10-06T13:00:00.000Z',
          credentialId: `crd_01JABCDEF0123456789ABCDE${String(machine.sequence).padStart(2, '0')}`,
          provider,
          revision: 1,
          status: 'active',
        }
        connections.push(connection)
        machine.publish()
        return Response.json({ connection }, { status: 201 })
      }
      const keyAction = /^provider-keys\/([^/]+)\/(rotate|revoke)$/u.exec(path)
      const target = keyAction && connections.find((item) => item.credentialId === keyAction[1])
      if (keyAction && !target) return Response.json({ code: 'NOT_FOUND' }, { status: 404 })
      if (keyAction?.[2] === 'rotate' && target) {
        target.revision += 1
        target.rotatedAt = '2026-10-07T00:00:00.000Z'
        machine.publish()
        return Response.json({ connection: target })
      }
      if (keyAction?.[2] === 'revoke' && target) {
        target.status = 'revoked'
        target.revision += 1
        machine.publish()
        return Response.json({ connection: target })
      }
      return Response.json({ code: 'NOT_FOUND' }, { status: 404 })
    },
  })
  if (mode === 'scoped') client.useMachineModelConnections(workspaceId, machine.models)
  return client
}

type FixtureKey = {
  connectorRef: string
  createdAt: string
  credentialId: string
  provider: string
  revision: number
  status: 'active' | 'revoked'
  rotatedAt?: string
}

type FixtureConnection = ApiModelConnection & { credentialRef: string; credentialRevision: number }

/** What each provider's account serves in the fixture. */
const FIXTURE_MODELS: Record<string, readonly string[]> = {
  openai: ['gpt-5.5', 'gpt-5-mini'],
  anthropic: ['claude-sonnet-5-5'],
}

/** Refuses the named call when the spec asked it to fail. */
function refuse(name: string) {
  if (failing(name)) throw new ModelMetadataUnavailable()
}

function harnessRoot() {
  return document.querySelector('#harness-root')
}

/** Model calls the spec asked to fail, from `data-model-fail` (comma-separated). */
function failing(name: string): boolean {
  return (harnessRoot()?.getAttribute('data-model-fail') ?? '').split(',').includes(name)
}

/**
 * The machine behind the provider keys, with the device pi-host's semantics: the vault's keys,
 * model connections whose ref is derived from the registration's idempotency key (a repeat answers
 * the same connection, and a revoked or other-revision one refuses), readiness that follows the
 * key's current revision, and defaults saved only on their expected revision. Its state is
 * mirrored to `data-model-state` on the harness root after every change, and `data-model-fail`
 * makes the named call refuse: `inventory`, `register`, `save`, `revoke`, or `race` (the next save
 * loses to another writer, which moves the revision).
 *
 * `data-model-seed="registered"` starts with the OpenAI key registered and every role on it, plus
 * an Anthropic key and connection that nothing uses; otherwise the OpenAI key is in the vault
 * with no model connection, as a key saved before automatic setup.
 */
function providerMachine() {
  const seeded = harnessRoot()?.getAttribute('data-model-seed') === 'registered'
  const keys: FixtureKey[] = [
    {
      connectorRef: 'connector:openai',
      createdAt: '2026-10-06T12:00:00.000Z',
      credentialId: 'crd_01JABCDEF0123456789ABCDEFG',
      provider: 'openai',
      revision: 1,
      status: 'active',
    },
  ]
  const connections: FixtureConnection[] = []
  let defaults: ApiWorkspaceModelDefaults = { revision: 0 }
  const state = { sequence: 0 }

  const connect = (key: FixtureKey, connectionRef: string): FixtureConnection => ({
    connectionRef,
    revision: 1,
    provider: key.provider,
    accountRef: `${key.provider}-account`,
    authKind: 'api_key',
    fundingSource: 'byo_api',
    status: 'active',
    models: [],
    credentialRef: key.credentialId,
    credentialRevision: key.revision,
  })

  if (seeded) {
    keys.push({
      connectorRef: 'connector:anthropic',
      createdAt: '2026-10-06T12:30:00.000Z',
      credentialId: 'crd_01JABCDEF0123456789ABCDEFH',
      provider: 'anthropic',
      revision: 1,
      status: 'active',
    })
    connections.push(connect(keys[0]!, 'mconn_seed_openai'))
    connections.push(connect(keys[1]!, 'mconn_seed_anthropic'))
    defaults = {
      revision: 4,
      lead: { connectionRef: 'mconn_seed_openai', providerModel: 'gpt-5.5' },
      child: { connectionRef: 'mconn_seed_openai', providerModel: 'gpt-5-mini' },
      direct: { connectionRef: 'mconn_seed_openai', providerModel: 'gpt-5-mini' },
    }
  }

  const view = (connection: FixtureConnection): ApiModelConnection => {
    const { credentialRef, credentialRevision, ...rest } = connection
    const key = keys.find((item) => item.credentialId === credentialRef)
    // The host's own order of reasons: a revoked connection or key, then a newer key revision.
    const reasonCode =
      connection.status !== 'active'
        ? 'CONNECTION_REVOKED'
        : key?.status !== 'active'
          ? 'CREDENTIAL_REVOKED'
          : key.revision !== credentialRevision
            ? 'CREDENTIAL_REVISION_CHANGED'
            : 'READY'
    return {
      ...rest,
      models: (FIXTURE_MODELS[connection.provider] ?? ['fixture-model']).map((providerModel) => ({
        providerModel,
        readiness: { ready: reasonCode === 'READY', reasonCode, remedy: null },
      })),
    }
  }

  const publish = () =>
    harnessRoot()?.setAttribute(
      'data-model-state',
      JSON.stringify({
        connections: connections.map(({ connectionRef, provider, status, credentialRevision }) => ({
          connectionRef,
          provider,
          status,
          credentialRevision,
        })),
        defaults,
      })
    )

  const models: AgentHqModelConnectionsClient = {
    async listModelConnections() {
      refuse('inventory')
      return {
        availability: 'available',
        canManage: true,
        target: null,
        connections: connections.map(view),
      }
    },
    async getWorkspaceModelDefaults() {
      return { availability: 'available', canManage: true, defaults: { ...defaults } }
    },
    async createModelConnection(_workspaceId, input) {
      refuse('register')
      const key = keys.find((item) => item.credentialId === input.credentialRef)
      if (!key || key.status !== 'active') throw new ModelMetadataUnavailable('CREDENTIAL_REVOKED')
      if (key.revision !== input.credentialRevision)
        throw new ModelMetadataUnavailable('CREDENTIAL_REVISION_CHANGED' as never)
      const connectionRef = `mconn_${input.idempotencyKey.replace(/[^a-z0-9]/giu, '').slice(-24)}`
      const existing = connections.find((item) => item.connectionRef === connectionRef)
      if (existing) {
        if (existing.status === 'revoked' || existing.credentialRevision !== key.revision)
          throw new ModelMetadataUnavailable('SELECTION_CHANGED' as never)
        return { connection: view(existing) }
      }
      const connection = connect(key, connectionRef)
      connections.push(connection)
      publish()
      return { connection: view(connection) }
    },
    async revokeModelConnection(_workspaceId, input) {
      refuse('revoke')
      const index = connections.findIndex((item) => item.connectionRef === input.connectionRef)
      const current = connections[index]
      if (!current) throw new ModelMetadataUnavailable('CONNECTION_MISSING' as never)
      if (current.status !== 'revoked') {
        if (current.revision !== input.expectedRevision)
          throw new ModelMetadataUnavailable('SELECTION_CHANGED' as never)
        connections[index] = { ...current, status: 'revoked', revision: current.revision + 1 }
      }
      publish()
      return { connection: view(connections[index]!) }
    },
    async setWorkspaceModelDefaults(_workspaceId, input) {
      refuse('save')
      if (failing('race')) {
        // Another window saves first; only the first save after the flag is set loses.
        harnessRoot()?.setAttribute(
          'data-model-fail',
          (harnessRoot()?.getAttribute('data-model-fail') ?? '')
            .split(',')
            .filter((name) => name !== 'race')
            .join(',')
        )
        defaults = { ...defaults, revision: defaults.revision + 1 }
        publish()
        throw new ModelMetadataUnavailable('DEFAULTS_REVISION_CONFLICT' as never)
      }
      if (input.expectedRevision !== defaults.revision)
        throw new ModelMetadataUnavailable('DEFAULTS_REVISION_CONFLICT' as never)
      const next: Record<string, unknown> = { ...defaults, revision: defaults.revision + 1 }
      for (const role of ['lead', 'child', 'direct'] as const) {
        const choice: ApiModelChoice | undefined = input[role]
        if (choice) next[role] = choice
      }
      defaults = next as ApiWorkspaceModelDefaults
      publish()
      return { availability: 'available', canManage: true, defaults: { ...defaults } }
    },
    async resolveWorkspaceModelSelection() {
      throw new ModelMetadataUnavailable()
    },
    async getModelSelectionFunding() {
      throw new ModelMetadataUnavailable()
    },
  }
  publish()
  return {
    keys,
    models,
    publish,
    get sequence() {
      return state.sequence
    },
    set sequence(value: number) {
      state.sequence = value
    },
  }
}
