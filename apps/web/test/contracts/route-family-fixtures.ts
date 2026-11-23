// Example bodies for the route families, each typed with the client's own response type from
// `@adea-ai/api-client`. The typecheck ties every fixture to the client type (C2); the encoded
// contract in `route-families-encoded.ts` then pins the same bodies at runtime (R1).

import type {
  AgentHqApiClient,
  ApiAgentResponse,
  ApiArtifactResponse,
  ApiChannelResponse,
  ApiMarketplaceInstallResponse,
  ApiProjectResponse,
  ApiTaskResponse,
  ApiWorkspaceResponse,
} from '@adea-ai/api-client'
import type { SimLaunchGrant } from '@adea-ai/spatial/sim-bridge'
import type {
  PiDeviceRelayPresence,
  PiDeviceRelayQueuedResult,
} from '@adea-ai/types/pi-device-relay'

const WORKSPACE_ID = 'ws_1'
const TIMESTAMP = '2026-01-01T00:00:00.000Z'
const USER = { kind: 'user', userId: 'user_1' } as const

export const agentBody = {
  agent: {
    createdAt: TIMESTAMP,
    id: 'agent_1',
    isWorkspaceLead: true,
    lifecycleState: 'active',
    name: 'Lead',
    presentationMetadata: {},
    profile: { id: 'profile_1', state: 'available', version: '1' },
    updatedAt: TIMESTAMP,
    workspaceId: WORKSPACE_ID,
  },
} satisfies ApiAgentResponse

export const taskBody = {
  task: {
    artifactRefs: [],
    conversation: {},
    createdAt: TIMESTAMP,
    creator: USER,
    dependencyIds: [],
    id: 'task_1',
    kind: 'feature',
    lifecycleState: 'created',
    priority: 'normal',
    title: 'Ship it',
    updatedAt: TIMESTAMP,
    version: 1,
    workspaceId: WORKSPACE_ID,
  },
} satisfies ApiTaskResponse

export const channelBody = {
  channel: {
    createdAt: TIMESTAMP,
    id: 'channel_1',
    isPrimaryProjectChannel: false,
    kind: 'group',
    lifecycleState: 'active',
    participants: [USER],
    sortOrder: 0,
    title: 'General',
    updatedAt: TIMESTAMP,
    version: 1,
    visibility: 'workspace',
    workspaceId: WORKSPACE_ID,
  },
} satisfies ApiChannelResponse

export const artifactBody = {
  artifact: {
    availability: 'available',
    checksumSha256: 'a'.repeat(64),
    createdAt: TIMESTAMP,
    deletionState: 'active',
    filename: 'notes.md',
    id: 'artifact_1',
    location: { type: 'object_store' },
    mediaType: 'text/markdown',
    owner: USER,
    provenance: {},
    retentionPolicy: 'standard',
    sensitivity: 'workspace',
    sizeBytes: 12,
    sourceArtifactRef: 'source_1',
    sourcePrincipal: USER,
    updatedAt: TIMESTAMP,
    version: 1,
    workspaceId: WORKSPACE_ID,
  },
} satisfies ApiArtifactResponse

export const workspaceBody = {
  workspace: {
    accent: null,
    id: WORKSPACE_ID,
    logo: { kind: 'monogram' },
    name: 'Home',
    scene: 'home',
    sortOrder: 0,
    updatedAt: TIMESTAMP,
    version: 1,
  },
  agents: [],
  tasks: [],
} satisfies ApiWorkspaceResponse

export const projectBody = {
  project: {
    accent: null,
    createdAt: TIMESTAMP,
    iconKey: 'folder',
    id: 'project_1',
    lifecycleState: 'active',
    name: 'Atlas',
    sortOrder: 0,
    sourceKind: 'none',
    updatedAt: TIMESTAMP,
    version: 1,
    visibility: 'workspace',
    workspaceId: WORKSPACE_ID,
  },
} satisfies ApiProjectResponse

export const marketplaceInstallBody = {
  canonicalContentDigest: `sha256:${'a'.repeat(64)}`,
  installationId: 'ins_0123456789abcdef0123456789',
  pluginId: 'plugin:acme:tool',
  releaseId: `release:${'b'.repeat(64)}`,
  requiredConnectors: [],
  requiredCredentials: [],
  state: 'installed',
} satisfies ApiMarketplaceInstallResponse

// Hosted Sim: the configuration body, and the three launch grant variants the client parses.
export const simConfigurationBody = {
  allowLoopbackHttp: false,
  frameOrigin: null,
} satisfies Awaited<ReturnType<AgentHqApiClient['simConfiguration']>>

export const simGrantedBody = {
  code: 'grant_code',
  expiresAt: TIMESTAMP,
  frameOrigin: 'https://sim.adea.test',
  status: 'granted',
  surface: 'hq',
} satisfies SimLaunchGrant

export const simDeniedBody = { reason: 'not_entitled', status: 'denied' } satisfies SimLaunchGrant

export const simUnavailableBody = {
  reason: 'not_configured',
  status: 'unavailable',
} satisfies SimLaunchGrant

// Device relay: the presence list the Durable Object answers with, and the queued member of the
// command result. The answered member is route-shaped (its `result` is the parsed body, not the
// client's string `body`), so it is pinned by the encoded contract only.
const RELAY_DEVICE = 'rnr_01HZX7Q0T6V8M2N4P6R8S0T2WA'

export const relayPresenceBody = {
  machines: [{ deviceId: RELAY_DEVICE, lastSeenAt: null, online: true }],
} satisfies { machines: PiDeviceRelayPresence[] }

export const relayQueuedBody = {
  deviceId: RELAY_DEVICE,
  expiresAt: TIMESTAMP,
  state: 'queued',
} satisfies PiDeviceRelayQueuedResult
