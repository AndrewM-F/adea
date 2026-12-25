// Encoded response contracts for the route families the Adea client decodes, in client-usage order:
// workspaces, projects, agents, tasks, channels, artifacts, runtime nodes and marketplace
// (adea#286 R1, R2, C2; adea#287 A2, D6). Each schema mirrors a client type in packages/types
// (summaries) or packages/api-client/src (responses). Objects are closed, so a serialized Effect
// class, Cause or internal tag is a contract break.
//
// Fields typed `any` are opaque to the client at this layer and are listed in the audit as not yet
// narrowed: `TaskSummary.execution`, `ArtifactSummary.provenance`, the runtime node discovery.

import {
  any,
  arr,
  bool,
  lit,
  nullable,
  num,
  obj,
  oneOf,
  problems,
  rec,
  re,
  str,
  union,
  type Problem,
  type Schema,
} from './schema'

const RUNTIME_NODE_REF = /^rnr_[0-9A-HJKMNP-TV-Z]{26}$/

// packages/types/src/index.ts: workspace accent and logo, WorkspaceSummary
const accent = union(
  oneOf(['violet', 'blue', 'green', 'amber', 'cyan', 'pink']),
  re(/^#[0-9a-f]{6}$/, 'a lowercase #rrggbb colour')
)
const logo = union(
  obj({ kind: lit('monogram') }),
  obj({ kind: oneOf(['home', 'box']) }),
  obj({ kind: lit('emoji'), value: str }),
  obj({ kind: lit('icon'), value: str }),
  obj({
    kind: lit('image'),
    value: re(/^data:image\/(?:webp|png);base64,[A-Za-z0-9+/]+={0,2}$/, 'a stored image data URL'),
  })
)
export const workspaceSummary = obj(
  {
    accent: nullable(accent),
    id: str,
    logo,
    name: str,
    scene: oneOf(['home', 'work']),
    sortOrder: num,
    updatedAt: str,
    version: num,
  },
  {
    canDelete: bool,
    canArchive: bool,
    canEdit: bool,
    tasksReadOnly: bool,
    isPersonal: bool,
    deletionPending: bool,
  }
)

// packages/types: principal refs
const principal = union(
  obj({ kind: lit('user'), userId: str }),
  obj({ kind: lit('service'), serviceId: str }),
  obj({ kind: lit('runtime_node'), runtimeNodeId: str }),
  obj({ agentId: str, kind: lit('agent') }),
  obj({ kind: lit('worker'), workerId: str }),
  obj({ kind: lit('system'), systemId: str })
)

// packages/types: AgentSummary
export const agentSummary = obj(
  {
    createdAt: str,
    id: str,
    lifecycleState: oneOf(['active', 'archived', 'configuration_error']),
    name: str,
    presentationMetadata: rec(str),
    profile: obj(
      {
        id: str,
        state: oneOf([
          'available',
          'deprecated',
          'missing',
          'revoked',
          'incompatible',
          'unapproved',
          'unavailable',
        ]),
        version: str,
      },
      { revision: num, checkedAt: str }
    ),
    updatedAt: str,
    workspaceId: str,
  },
  {
    isWorkspaceLead: bool,
    keepsMemory: bool,
    modelProfileId: str,
    avatarRef: str,
    characterRef: str,
    revision: num,
    roleSummary: str,
    projectId: str,
  }
)

// packages/types: ProjectSummary
export const projectSummary = obj(
  {
    accent: nullable(accent),
    createdAt: str,
    iconKey: str,
    id: str,
    lifecycleState: oneOf(['active', 'archived']),
    name: str,
    sortOrder: num,
    sourceKind: oneOf(['none', 'repository']),
    updatedAt: str,
    version: num,
    visibility: oneOf(['workspace', 'members']),
    workspaceId: str,
  },
  { tasksReadOnly: bool }
)

// packages/types: WorkspaceMemberSummary (other members' view; no email, no credentials)
export const workspaceMemberSummary = obj({
  displayName: nullable(str),
  role: oneOf(['owner', 'admin', 'member']),
  userId: str,
})

// packages/types: ExecutionAttemptSummary and TaskExecutionLocation (the only kind is local_device today)
const executionAttempt = obj({
  attempt: num,
  change: oneOf(['initial', 'sticky_retry', 'authorized_reroute']),
  locationKind: lit('local_device'),
  recordedAt: str,
  runtimeNodeId: str,
})
const taskExecutionLocation = obj({ attempts: arr(executionAttempt), current: executionAttempt })

// packages/types: TaskSummary
export const taskSummary = obj(
  {
    artifactRefs: arr(str),
    conversation: obj({}, { channelId: str, messageId: str, threadRootMessageId: str }),
    createdAt: str,
    creator: principal,
    dependencyIds: arr(str),
    id: str,
    kind: oneOf(['bug', 'feature', 'chore']),
    lifecycleState: oneOf([
      'created',
      'queued',
      'in_progress',
      'in_review',
      'completed',
      'cancelled',
      'archived',
    ]),
    priority: oneOf(['low', 'normal', 'high', 'urgent']),
    title: str,
    updatedAt: str,
    version: num,
    workspaceId: str,
  },
  {
    agentId: str,
    controlPlaneExecutionRef: str,
    controlPlaneWorkflowRef: str,
    // packages/types TaskExecutionLocation; absent until the task has a recorded execution
    execution: taskExecutionLocation,
    objective: str,
    objectiveContentRefId: str,
    projectId: str,
    readOnly: bool,
  }
)

// packages/types: ChannelSummary
export const channelSummary = obj(
  {
    createdAt: str,
    id: str,
    isPrimaryProjectChannel: bool,
    kind: oneOf(['project', 'direct_agent', 'group']),
    lifecycleState: oneOf(['active', 'archived']),
    participants: arr(principal),
    sortOrder: num,
    title: str,
    updatedAt: str,
    version: num,
    visibility: oneOf(['workspace', 'participants']),
    workspaceId: str,
  },
  { agentId: str, projectId: str, taskId: str }
)

// packages/types: ArtifactSummary
export const artifactSummary = obj(
  {
    availability: oneOf(['pending', 'available', 'unavailable', 'quarantined', 'failed']),
    checksumSha256: str,
    createdAt: str,
    deletionState: oneOf(['active', 'deleted']),
    filename: str,
    id: str,
    location: obj(
      { type: oneOf(['object_store', 'runtime_node', 'external_harness']) },
      { externalHarnessId: str, reference: str, runtimeNodeId: str }
    ),
    mediaType: str,
    owner: principal,
    provenance: rec(any),
    retentionPolicy: oneOf(['ephemeral', 'standard', 'retain']),
    sensitivity: oneOf(['workspace', 'sensitive', 'restricted']),
    sizeBytes: num,
    sourceArtifactRef: str,
    sourcePrincipal: principal,
    updatedAt: str,
    version: num,
    workspaceId: str,
  },
  { agentId: str, deletedAt: str, executionRef: str, taskId: str }
)

// packages/db/src/runtime-nodes.ts: RuntimeNodeView, the list route's wire row. The client's
// `listRuntimeNodes` (packages/api-client/src/client/client.ts) drops `keys` and `trustMetadata` and
// adds `deviceOnline` before the inventory cache, so the wire row is wider than `ApiRuntimeNode`.
// `trustMetadata` is an opaque JSON object at the client's own type (JsonObject), so it is a record here.
const runtimeNodeKey = obj({
  algorithm: oneOf(['ed25519', 'x25519']),
  fingerprint: str,
  keyId: str,
  keyVersion: num,
  publicKey: str,
  retiredAt: nullable(str),
  role: oneOf(['signing', 'command_encryption']),
  verifiedAt: nullable(str),
})
export const runtimeNode = obj({
  controlPlaneRuntimeNodeRefId: str,
  displayName: str,
  health: oneOf(['healthy', 'stale', 'unknown']),
  id: str,
  keys: arr(runtimeNodeKey),
  kind: lit('local_device'),
  lastProofAt: nullable(str),
  lastSeenAt: nullable(str),
  machine: obj({ key: str, matchedBy: oneOf(['host', 'name', 'single']) }),
  pairedAt: str,
  pairingState: oneOf(['paired', 'revoked']),
  platform: str,
  revocationReason: nullable(str),
  revokedAt: nullable(str),
  softwareVersion: str,
  trustMetadata: rec(any),
})

// packages/api-client/src/client/types.ts: marketplace installation (get and uninstall)
const marketplaceState = oneOf([
  'pending-authorization',
  'unavailable',
  'rejected-by-policy',
  'installed',
  'superseded',
  'uninstalled',
])
export const marketplaceInstallation = obj(
  {
    installationId: str,
    pluginId: str,
    releaseId: str,
    canonicalContentDigest: str,
    catalogId: str,
    requestedHarness: str,
    state: marketplaceState,
    installedBy: str,
    installedAt: str,
    updatedAt: str,
  },
  { installationInstanceId: str, packageDigest: str, uninstalledBy: str, uninstalledAt: str }
)

// packages/types: WorkspaceInvitationSummary (the token never appears in it)
const workspaceInvitationSummary = obj(
  {
    createdAt: str,
    email: str,
    expiresAt: str,
    id: str,
    invitedByUserId: str,
    role: oneOf(['admin', 'member']),
    state: oneOf(['pending', 'accepted', 'revoked', 'expired']),
    workspaceId: str,
  },
  { acceptedAt: str, revokedAt: str }
)

// Response bodies, one per route the client decodes.
const schemas = {
  // workspaces (client: ApiWorkspaceBootstrapResponse, ApiWorkspaceResponse, ApiWorkspaceMembersResponse, ApiWorkspaceCreateResponse)
  workspaceBootstrap: obj(
    {
      activeWorkspace: nullable(workspaceSummary),
      principal: obj({ temporary: bool }, { displayName: str, userId: str }),
      sessionRotated: bool,
      workspaces: arr(workspaceSummary),
    },
    { temporaryCredential: str }
  ),
  workspace: obj({
    workspace: workspaceSummary,
    agents: arr(agentSummary),
    tasks: arr(taskSummary),
  }),
  workspaceMembers: obj({ members: arr(workspaceMemberSummary) }),
  // packages/types: WorkspaceInvitationSummary; the create answer adds the one-time token and accept path
  workspaceInvitationCreate: obj({
    acceptPath: str,
    invitation: workspaceInvitationSummary,
    token: str,
  }),
  workspaceLead: obj({ lead: nullable(agentSummary) }),
  workspaceCreate: obj({ created: bool, workspace: workspaceSummary }),
  workspaceUpdate: obj({ workspace: workspaceSummary }),
  workspaceReopen: obj({ workspace: workspaceSummary }),
  workspaceDelete: obj({ deleted: lit(true), workspaceId: str, workspaces: arr(workspaceSummary) }),
  workspaceInvitation: obj({ invitation: workspaceInvitationSummary }),
  workspaceInvitationAccept: obj({ joined: bool, workspaceId: str }),
  workspaceArchive: obj({ archived: lit(true), workspaceId: str }),
  archivedWorkspaces: obj({ workspaces: arr(workspaceSummary) }),
  // projects (client: listProjects returns an array; getProject returns ApiProjectResponse)
  projectList: arr(projectSummary),
  project: obj({ project: projectSummary }),
  // agents (client: ApiAgentResponse)
  agent: obj({ agent: agentSummary }),
  // tasks (client: ApiTaskResponse)
  task: obj({ task: taskSummary }),
  // channels (client: ApiChannelResponse)
  channel: obj({ channel: channelSummary }),
  channelList: arr(channelSummary),
  // artifacts (client: ApiArtifactResponse)
  artifact: obj({ artifact: artifactSummary }),
  artifactList: arr(artifactSummary),
  // artifact reference delivery: the echoed reference is the exact ArtifactReferenceTarget.
  // The evidence projection the delivery returns (packages/types ArtifactReferenceEvidence), not the summary.
  artifactReference: obj({
    artifact: nullable(
      obj({
        availability: oneOf(['pending', 'available', 'unavailable', 'quarantined', 'failed']),
        checksumSha256: str,
        id: str,
        sensitivity: oneOf(['workspace', 'sensitive', 'restricted']),
        version: num,
        workspaceId: str,
      })
    ),
    reference: obj({
      artifactId: str,
      audienceWorkspaceId: str,
      checksumSha256: str,
      sourceWorkspaceId: str,
      version: num,
    }),
  }),
  // device online as the client derives it (runtimeNodeDeviceOnline in packages/api-client); the
  // unknown branch names the dependency the client reports when discovery cannot prove the state.
  runtimeDeviceOnline: union(
    obj({ state: oneOf(['online', 'offline']) }),
    obj({
      state: lit('unknown'),
      dependency: lit('control_plane.runtime_connection_discovery.device_online'),
    })
  ),
  // runtime nodes (client: ApiRuntimeNodesResponse)
  runtimeNodes: obj({ nodes: arr(runtimeNode) }),
  // device relay queued command (client: relay-device-fetch.ts collect; route reshapes the Durable Object answer).
  // `result` is the sealed answer the client opens, so it is opaque here by the client's own design.
  // device relay presence (client: parsePiDeviceRelayPresence in packages/types/src/pi-device-relay.ts)
  relayPresence: obj({
    machines: arr(
      obj({
        deviceId: re(RUNTIME_NODE_REF, 'a runtime node ref'),
        online: bool,
        lastSeenAt: nullable(str),
      })
    ),
  }),
  relayQueued: union(
    obj({
      state: lit('queued'),
      deviceId: re(RUNTIME_NODE_REF, 'a runtime node ref'),
      expiresAt: str,
    }),
    obj({
      state: lit('answered'),
      deviceId: re(RUNTIME_NODE_REF, 'a runtime node ref'),
      status: num,
      result: any,
    })
  ),
  // hosted Sim (client: simConfiguration; launch grants as parseSimLaunchGrant in packages/spatial/src/sim-bridge/launch.ts)
  simConfiguration: obj({ frameOrigin: nullable(str), allowLoopbackHttp: bool }),
  simLaunch: union(
    obj({ status: lit('denied'), reason: oneOf(['unauthenticated', 'not_entitled']) }),
    obj({ status: lit('unavailable'), reason: oneOf(['not_configured', 'service_unavailable']) }),
    obj({
      status: lit('granted'),
      code: str,
      expiresAt: str,
      surface: oneOf(['hq', 'character-designer', 'room-designer']),
      frameOrigin: str,
    })
  ),
  // marketplace (client: ApiMarketplaceInstallationResponse, ApiMarketplaceUninstallResponse)
  marketplaceInstall: obj(
    {
      canonicalContentDigest: str,
      installationId: str,
      pluginId: str,
      releaseId: str,
      requiredConnectors: arr(str),
      requiredCredentials: arr(str),
      state: oneOf([
        'pending-authorization',
        'unavailable',
        'rejected-by-policy',
        'installed',
        'superseded',
      ]),
    },
    { installationInstanceId: str, message: str, packageDigest: str }
  ),
  marketplaceInstallation: obj({ installation: marketplaceInstallation }),
  marketplaceUninstall: obj({ installation: marketplaceInstallation, replayed: bool }),
}

export type Family = keyof typeof schemas

export function familyProblems(family: Family, value: unknown): Problem[] {
  return problems(schemas[family] as Schema, value, family)
}

/** Each family's schema, for tests that need to reject a mutated body. */
export const familySchemas = schemas

export const familyFixtures = {
  workspace: {
    workspace: {
      id: 'ws_1',
      name: 'Home',
      scene: 'home',
      sortOrder: 0,
      updatedAt: '2026-01-01T00:00:00.000Z',
      version: 1,
      accent: null,
      logo: { kind: 'monogram' },
    },
    agents: [],
    tasks: [],
  },
  workspaceMembers: { members: [{ displayName: null, role: 'owner', userId: 'user_1' }] },
  projectList: [],
  channelList: [],
  runtimeNodes: { nodes: [] },
} as const
