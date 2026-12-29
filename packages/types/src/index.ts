import type { TaskExecutionLocation } from './task-execution'
import type { TaskFollowUp } from './task-follow-up'
import type { TaskLeadJob } from './task-lead-job'
import {
  isRetainedChildRole,
  isRetainedChildTerminalState,
  type RetainedChildTerminalState,
} from './retained-child-observation'

// Module-level constant tables in these modules are marked pure, so a browser
// consumer of this barrel ships only the ones it reads (the management catalog
// is about 10 KB minified). Server code imports that catalog from /management.
export * from './agent-profile-execution'
export * from './artifact-reference'
export * from './desktop-permissions'
export * from './device-lead-profile'
export * from './execution-location'
export * from './external-agent-reference'
export * from './group-participation'
export * from './harness-launch-options'
export * from './harness-catalog'
export * from './identifiers'
export * from './management'
export * from './migration-snapshot'
export * from './native-session-inventory'
export * from './octy-proactive'
export type * from './portable-export'
export * from './retained-child-observation'
export * from './readable-names'
export * from './sealed-text'

export type WorkspaceSceneId = 'home' | 'work'

export type WorkspaceViewMode = 'perspective' | 'orthographic'

/**
 * The workspace sidebar's groupings of the active workspace (ADR 0011), in
 * menu order. The one source for the shared nav's `NavGroupMode`, the
 * workspace store's `SidebarGroupBy` and the persisted-state validator.
 */
export const sidebarGroupModes = ['project', 'status', 'recent'] as const

export type SidebarGroupMode = (typeof sidebarGroupModes)[number]

export function isSidebarGroupMode(value: unknown): value is SidebarGroupMode {
  return typeof value === 'string' && (sidebarGroupModes as readonly string[]).includes(value)
}

export const workspacePermissions = [
  'workspace.create',
  'workspace.read',
  'workspace.update',
  'workspace.archive',
  'workspace.delete',
  'workspace.events.read',
  'membership.read',
  'membership.manage',
  'runtime.invoke',
  'billing.manage',
] as const

export type WorkspacePermission = (typeof workspacePermissions)[number]

/**
 * `draft` is an agent imported from a setup bundle (#443) and not enabled yet: it is listed and can
 * be customized, but takes no turns and joins no conversation until the person enables it. Only a
 * machine's own agents can be drafts today; the signed-in roster has no draft state.
 */
export type AgentLifecycleState = 'active' | 'archived' | 'configuration_error' | 'draft'
/** Read-time availability; only the exact saved pin is checked, never a newer version. */
export type AgentProfileState =
  | 'available'
  | 'deprecated'
  | 'missing'
  | 'revoked'
  | 'incompatible'
  | 'unapproved'
  | 'unavailable'

export type UserPrincipalRef = Readonly<{ kind: 'user'; userId: string }>
export type ServicePrincipalRef = Readonly<{ kind: 'service'; serviceId: string }>
export type RuntimeNodePrincipalRef = Readonly<{
  kind: 'runtime_node'
  runtimeNodeId: string
}>
export type AgentPrincipalRef = Readonly<{ agentId: string; kind: 'agent' }>
export type WorkerPrincipalRef = Readonly<{ kind: 'worker'; workerId: string }>
export type SystemPrincipalRef = Readonly<{ kind: 'system'; systemId: string }>

export type PrincipalRef =
  | UserPrincipalRef
  | ServicePrincipalRef
  | RuntimeNodePrincipalRef
  | AgentPrincipalRef
  | WorkerPrincipalRef
  | SystemPrincipalRef

export function isPrincipalRef(value: unknown): value is PrincipalRef {
  if (!value || typeof value !== 'object' || !('kind' in value)) return false
  const candidate = value as Record<string, unknown>
  if (Object.keys(candidate).length !== 2) return false
  const hasId = (key: string) =>
    typeof candidate[key] === 'string' && candidate[key].trim().length > 0

  switch (candidate.kind) {
    case 'user':
      return hasId('userId')
    case 'service':
      return hasId('serviceId')
    case 'runtime_node':
      return hasId('runtimeNodeId')
    case 'agent':
      return hasId('agentId')
    case 'worker':
      return hasId('workerId')
    case 'system':
      return hasId('systemId')
    default:
      return false
  }
}

export function isUserPrincipalRef(principal: PrincipalRef): principal is UserPrincipalRef {
  return principal.kind === 'user'
}

export type AgentSummary = {
  /** Structural designation only; model/profile readiness is resolved separately. */
  isWorkspaceLead?: boolean
  /**
   * Answers its direct conversations itself, on the workspace's Pi host, like the lead: a named
   * agent a machine keeps for its own Home. Absent, only the lead's conversations take turns.
   */
  runsLeadTurns?: boolean
  /**
   * Keeps memory: facts the person saved for it, given to it in every one of its conversations
   * and in no other agent's (`/agents/<id>/memory`). Absent where nothing serves that route.
   */
  keepsMemory?: boolean
  /**
   * Holds its own profile settings: instructions, the skills turned on for it, an optional model and
   * effort, and where it runs (`/agents/<id>/profile`). Absent where nothing serves that route.
   */
  profileSettings?: boolean
  /**
   * The named model and effort the agent runs with in a signed-in workspace (adea#437), when one
   * was picked; absent runs with the workspace default.
   */
  modelProfileId?: string
  /**
   * An agent that lives with a provider (a Grok Bot, an OpenAI dot), linked from this machine
   * (#387). It answers in the provider, with the provider's one memory for every chat it is in
   * (`sharedContext`); `state` is pending until it answered a check through Adea's relay.
   */
  external?: Readonly<{
    provider: 'grok_bot' | 'openai_dot'
    state: 'pending' | 'ready' | 'revoked'
    webhookSet: boolean
    sharedContext: boolean
    /** Whether the provider can take part in a group conversation (one answer per message). */
    groups?: boolean
    /**
     * Whose account it answers on, in a signed-in workspace: in a group, the only person who can
     * ask it (#388). Absent on this machine's own workspace.
     */
    ownerUserId?: string
  }>
  avatarRef?: string
  characterRef?: string
  createdAt: string
  id: string
  lifecycleState: AgentLifecycleState
  name: string
  presentationMetadata: Readonly<Record<string, string>>
  profile: Readonly<{
    id: string
    state: AgentProfileState
    version: string
    revision?: number
    /** Timestamp of this response's check attempt, including unavailable results. */
    checkedAt?: string
  }>
  /**
   * Presentation and project-placement revision. Edits carry the revision they opened
   * against; profile pins are versioned separately by `profile.revision`.
   */
  revision?: number
  roleSummary?: string
  projectId?: string
  updatedAt: string
  workspaceId: string
}

/** The theme-provided accents a workspace may choose; `null` keeps the theme default. */
export const workspaceAccentIds = ['violet', 'blue', 'green', 'amber', 'cyan', 'pink'] as const
export type WorkspaceAccentId = (typeof workspaceAccentIds)[number]

/**
 * What a workspace stores as its accent: a theme accent id, or a custom colour
 * as lowercase `#rrggbb`. Custom colours are contrast-gated where they paint
 * (see `deriveAccentRoles`), so storage only needs the shape.
 */
export type WorkspaceAccent = WorkspaceAccentId | `#${string}`
const WORKSPACE_ACCENT_COLOR = /^#[0-9a-f]{6}$/

export function isWorkspaceAccent(value: unknown): value is WorkspaceAccent {
  return (
    typeof value === 'string' &&
    ((workspaceAccentIds as readonly string[]).includes(value) ||
      WORKSPACE_ACCENT_COLOR.test(value))
  )
}

/**
 * A workspace mark. `monogram` is the legacy automatic workspace icon; `home`
 * and `box` are the built-in defaults. `icon` names one of the shell's curated
 * icons (a lowercase key; an unknown key draws the default box, so a newer
 * client's choice never breaks an older one) and `image` is an uploaded picture
 * stored as a small `data:image/webp|png;base64,…` URL.
 */
export type WorkspaceLogo =
  | Readonly<{ kind: 'monogram' }>
  | Readonly<{ kind: 'home' | 'box' }>
  | Readonly<{ kind: 'emoji'; value: string }>
  | Readonly<{ kind: 'icon'; value: string }>
  | Readonly<{ kind: 'image'; value: string }>

/** The shape of a curated-icon key: lowercase words joined by hyphens. */
const WORKSPACE_LOGO_ICON_KEY = /^[a-z][a-z0-9-]{0,31}$/
/** The longest stored image mark, in characters. Matches the client's 48 KiB resize budget. */
export const WORKSPACE_LOGO_IMAGE_MAX_LENGTH = 48 * 1024
const WORKSPACE_LOGO_IMAGE = /^data:image\/(?:webp|png);base64,[A-Za-z0-9+/]+={0,2}$/

export function isWorkspaceLogoIconKey(value: unknown): value is string {
  return typeof value === 'string' && WORKSPACE_LOGO_ICON_KEY.test(value)
}

export function isWorkspaceLogoImage(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= WORKSPACE_LOGO_IMAGE_MAX_LENGTH &&
    WORKSPACE_LOGO_IMAGE.test(value)
  )
}

export type WorkspaceSummary = {
  /** Presentation capability only; permanent deletion rechecks ownership on the server. */
  canDelete?: boolean
  /** Presentation capability only; archive rechecks ownership and Home protection on the server. */
  canArchive?: boolean
  /** Presentation capability only: false when this caller may not change the workspace's identity. */
  canEdit?: boolean
  /** This caller's persistent personal workspace; independent of its presentation. */
  isPersonal?: boolean
  deletionPending?: boolean
  accent: WorkspaceAccent | null
  id: string
  logo: WorkspaceLogo
  name: string
  scene: WorkspaceSceneId
  /** The caller's own order for their workspaces; lower sorts first. */
  sortOrder: number
  /**
   * This caller changes tasks only in the projects they edit, not across the workspace.
   * Presentation only: the server checks every write.
   */
  tasksReadOnly?: true
  updatedAt: string
  version: number
}

/** Fields a workspace update may change; at least one is required. */
export type WorkspaceUpdate = Readonly<{
  accent?: WorkspaceAccent | null
  logo?: WorkspaceLogo
  name?: string
  scene?: WorkspaceSceneId
}>

export type ProjectLifecycleState = 'active' | 'archived'

/**
 * Whether a project is backed by a repository. Only this boolean-level fact
 * leaves the device; repository paths, remotes and branches never do.
 */
export type ProjectSourceKind = 'none' | 'repository'

/**
 * Who can see a project (ADR 0012): every workspace member, or only its listed
 * project members plus the workspace's owners and admins.
 */
export type ProjectVisibility = 'workspace' | 'members'

/** A project member's role in a members-only project: read-only or read-write. */
export type ProjectMemberRole = 'viewer' | 'editor'

export type ProjectSummary = Readonly<{
  /**
   * The accent the project's icon paints with: a theme accent id, a custom
   * lowercase `#rrggbb`, or null to inherit the workspace (and so the app) accent.
   */
  accent: WorkspaceAccent | null
  createdAt: string
  iconKey: string
  id: string
  lifecycleState: ProjectLifecycleState
  name: string
  sortOrder: number
  sourceKind: ProjectSourceKind
  /** In the project list: this reader may not add or change its tasks. Presentation only. */
  tasksReadOnly?: true
  updatedAt: string
  /**
   * Monotonic optimistic revision; every write to the project row increments
   * it, so an observed value is stale after any later write — including two
   * writes in the same millisecond. Timestamps remain display-only.
   */
  version: number
  visibility: ProjectVisibility
  workspaceId: string
}>

export type ProjectMemberSummary = Readonly<{
  createdAt: string
  displayName: string | null
  projectId: string
  role: ProjectMemberRole
  updatedAt: string
  userId: string
}>

export type WorkspaceMemberRole = 'owner' | 'admin' | 'member'

/** A workspace member as other members see them: no email, no credentials. */
export type WorkspaceMemberSummary = Readonly<{
  displayName: string | null
  role: WorkspaceMemberRole
  userId: string
}>

export type WorkspaceInvitationRole = 'admin' | 'member'
export type WorkspaceInvitationState = 'pending' | 'accepted' | 'revoked' | 'expired'

/** An invitation as its workspace's managers list it. The token is never included. */
export type WorkspaceInvitationSummary = Readonly<{
  acceptedAt?: string
  createdAt: string
  email: string
  expiresAt: string
  id: string
  invitedByUserId: string
  revokedAt?: string
  role: WorkspaceInvitationRole
  state: WorkspaceInvitationState
  workspaceId: string
}>

export type TaskLifecycleState =
  | 'created'
  | 'queued'
  | 'in_progress'
  | 'in_review'
  | 'completed'
  | 'cancelled'
  | 'archived'
export type TaskPriority = 'low' | 'normal' | 'high' | 'urgent'
export type TaskKind = 'bug' | 'feature' | 'chore'

export type ContentRefSummary = Readonly<{
  availability: 'available' | 'offline' | 'missing' | 'deleted'
  contentType: 'message_body' | 'task_objective' | 'task_input' | 'private_field'
  createdAt: string
  deletedAt?: string
  digestSha256: string
  id: string
  keyVersion: number
  messageId?: string
  revision: number
  schemaVersion: number
  sensitivity: 'sensitive' | 'restricted'
  storagePolicy: 'local_authority'
  synchronizationPolicy: ContentSynchronizationPolicy
  taskId?: string
  updatedAt: string
  workspaceId: string
}>

export type ContentSynchronizationPolicy = 'local_only' | 'e2e_optional' | 'adea_e2ee_sync'

/**
 * Reads a stored or received content synchronization policy. The end-to-end synchronized policy
 * was `agent_hq_e2ee_sync` before the product became Adea; desktops, older clients and portable
 * exports still carry that spelling, so it reads as `adea_e2ee_sync` forever. Anything else
 * unknown is null.
 */
export function normalizeContentSynchronizationPolicy(
  value: unknown
): ContentSynchronizationPolicy | null {
  if (value === 'agent_hq_e2ee_sync') return 'adea_e2ee_sync'
  return value === 'local_only' || value === 'e2e_optional' || value === 'adea_e2ee_sync'
    ? value
    : null
}

export {
  type ExecutionAttemptChange,
  type ExecutionAttemptSummary,
  type TaskExecutionLocation,
} from './task-execution'

export {
  LEAD_JOB_MOVES,
  TASK_LEAD_JOB_DELEGATION,
  TASK_LEAD_JOB_STATES,
  leadJobLifecycle,
  leadJobTitle,
  type TaskLeadJob,
  type TaskLeadJobState,
} from './task-lead-job'
export {
  TASK_FOLLOW_UP_LIMIT,
  TASK_FOLLOW_UP_MESSAGE_KEY,
  TASK_FOLLOW_UP_SCHEDULED_LIMIT,
  TASK_FOLLOW_UP_TITLE_LIMIT,
  applyTaskFollowUp,
  readTaskFollowUpCommand,
  scheduledTaskFollowUps,
  settleTaskFollowUps,
  type TaskFollowUp,
  type TaskFollowUpCommand,
  type TaskFollowUpOutcome,
  type TaskFollowUpState,
} from './task-follow-up'
export type TaskSummary = Readonly<{
  agentId?: string
  artifactRefs: readonly string[]
  controlPlaneExecutionRef?: string
  controlPlaneWorkflowRef?: string
  /** Where the work actually ran, per attempt (#671). Absent until a task has a
   *  recorded execution, so absence means "has not run" rather than "ran
   *  nowhere". */
  execution?: TaskExecutionLocation
  conversation: Readonly<{
    channelId?: string
    messageId?: string
    threadRootMessageId?: string
  }>
  createdAt: string
  creator: UserPrincipalRef
  dependencyIds: readonly string[]
  /** The dependencies that are archived, which no board lists. Absent when none. */
  archivedDependencyIds?: readonly string[]
  /** One-off checks the task scheduled for itself, waiting, fired or cancelled. Absent when none. */
  followUps?: readonly TaskFollowUp[]
  id: string
  /**
   * Present when the task is a job the workspace lead spun off from a conversation: the lead
   * turn's intent, the job's delegation and role, and the job's last observed state. The
   * conversation is the one that asked for it; the job reports its outcome back there.
   */
  job?: TaskLeadJob
  kind: TaskKind
  lifecycleState: TaskLifecycleState
  objective?: string
  objectiveContentRefId?: string
  priority: TaskPriority
  projectId?: string
  /** This reader may not change the task. Presentation only: the server checks every write. */
  readOnly?: true
  title: string
  /** A sealed name or text here did not open on this device; its placeholder is no one's words. */
  unopened?: true
  updatedAt: string
  version: number
  workspaceId: string
}>

export type ConversationParticipantRef = UserPrincipalRef | AgentPrincipalRef
export type MessageSenderRef = ConversationParticipantRef | SystemPrincipalRef

export type ChannelSummary = Readonly<{
  agentId?: string
  createdAt: string
  id: string
  isPrimaryProjectChannel: boolean
  kind: 'project' | 'direct_agent' | 'group'
  /**
   * Who runs when a group message addresses Agents. `every_addressed_agent`: each addressed Agent
   * takes its own turn (a group kept on the person's own machine). Absent: only the group's lead
   * runs and other Agents are recorded as addressed.
   */
  groupTurns?: 'every_addressed_agent'
  lifecycleState: 'active' | 'archived'
  participants: readonly ConversationParticipantRef[]
  projectId?: string
  sortOrder: number
  taskId?: string
  title: string
  /** A sealed name or text here did not open on this device; its placeholder is no one's words. */
  unopened?: true
  updatedAt: string
  version: number
  visibility: 'workspace' | 'participants'
  workspaceId: string
}>

/**
 * One message field sealed under the workspace content key, with the binding it opens under: the
 * Control Plane workspace, the message the seal is bound to, and the field. Adea stores it and
 * never holds a key that opens it.
 */
export type SealedMessageBody = Readonly<{
  workspaceId: string
  messageId: string
  /** A chat message's body, an Octy prompt, its answer, or one child's conclusion for it. */
  field: 'body' | 'prompt' | 'answer' | `conclusion:${string}`
  ckv: number
  nonce: string
  ciphertext: string
}>

const SEAL_ID = /^[A-Za-z0-9._:-]{1,128}$/
const SEAL_BASE64URL = /^[A-Za-z0-9_-]+$/
const SEAL_CONCLUSION_FIELD = /^conclusion:dlg_[0-9A-HJKMNP-TV-Z]{26}$/

/** Whether a value is a well-formed sealed body; it says nothing of whether it opens. */
export function isSealedMessageBody(value: unknown): value is SealedMessageBody {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const body = value as Record<string, unknown>
  return (
    Object.keys(body).toSorted().join() === 'ciphertext,ckv,field,messageId,nonce,workspaceId' &&
    typeof body.workspaceId === 'string' &&
    SEAL_ID.test(body.workspaceId) &&
    typeof body.messageId === 'string' &&
    SEAL_ID.test(body.messageId) &&
    (body.field === 'body' ||
      body.field === 'prompt' ||
      body.field === 'answer' ||
      (typeof body.field === 'string' && SEAL_CONCLUSION_FIELD.test(body.field))) &&
    Number.isSafeInteger(body.ckv) &&
    (body.ckv as number) >= 1 &&
    typeof body.nonce === 'string' &&
    body.nonce.length === 16 &&
    SEAL_BASE64URL.test(body.nonce) &&
    typeof body.ciphertext === 'string' &&
    body.ciphertext.length <= 1_400_000 &&
    SEAL_BASE64URL.test(body.ciphertext)
  )
}

/**
 * A message whose body is a fact the product records rather than words anyone wrote: a lead's
 * child reaching a terminal state. Clients render it; it is stored in the clear because it holds
 * only the child's role and state.
 */
export type MessageBodyStatus = Readonly<{
  kind: 'lead_child'
  role: string
  state: RetainedChildTerminalState
}>

/** Whether a value is a well-formed status body. */
export function isMessageBodyStatus(value: unknown): value is MessageBodyStatus {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const body = value as Record<string, unknown>
  return (
    Object.keys(body).toSorted().join() === 'kind,role,state' &&
    body.kind === 'lead_child' &&
    isRetainedChildRole(body.role) &&
    isRetainedChildTerminalState(body.state)
  )
}

/**
 * A message as Adea serves it. Its body is sealed, a recorded status, or a content ref; Adea never
 * holds it in plaintext.
 */
export type MessageSummary = Readonly<{
  artifactIds: readonly string[]
  bodyContentRefId?: string
  /** A sealed body, which only the user's approved sessions and devices can open. */
  bodySealed?: SealedMessageBody
  /** A status the product recorded, such as a child's terminal state. */
  bodyStatus?: MessageBodyStatus
  channelId: string
  createdAt: string
  deleted: boolean
  deletedAt?: string
  editedAt?: string
  executionRef?: string
  externalSessionRef?: string
  id: string
  /** Sender-only hint that an explicit group-address request can be read. */
  hasGroupAddressRequest?: true
  mentions: readonly ConversationParticipantRef[]
  replyToMessageId?: string
  sender: MessageSenderRef
  sequence: number
  taskId?: string
  threadRootMessageId?: string
  updatedAt: string
  version: number
  workspaceId: string
}>

/**
 * A message as a client displays it: `bodyText` is the sealed body this device opened, or a
 * recorded status in words. It never comes from the server.
 */
export type OpenedMessage = MessageSummary & Readonly<{ bodyText?: string }>

export type ThreadReadStateSummary = Readonly<{
  lastReadSequence: number
  latestSequence: number
  manuallyUnread: boolean
  readAt?: string
  threadRootMessageId: string
  unreadCount: number
  updatedAt?: string
}>

export type ChannelReadStateSummary = Readonly<{
  channelId: string
  lastReadSequence: number
  /** When the newest top-level message this reader can see was sent; absent for an empty channel. */
  latestActivityAt?: string
  latestTopLevelSequence: number
  manuallyUnread: boolean
  readAt?: string
  threadUnreadCount: number
  threads: readonly ThreadReadStateSummary[]
  topLevelUnreadCount: number
  unread: boolean
  updatedAt?: string
  workspaceId: string
}>

/**
 * Counts-only unread status for one workspace the user belongs to (ADR 0011).
 * It names no channel, message, or person, so it can be read for workspaces
 * the user is not currently in.
 */
export type AccountWorkspaceSummary = Readonly<{
  /** Live mentions of the user in unread top-level messages. */
  mentions: number
  /** Accessible active channels with an unread top-level message or a manual unread mark. */
  unreadChannels: number
  workspaceId: string
}>

export type AccountSummary = Readonly<{ workspaces: readonly AccountWorkspaceSummary[] }>

/** What a phone's home screen widget and ongoing notification show: two counts and no content. */
export type AccountGlance = Readonly<{ needsYou: number; working: number }>

export type WorkspaceSearchResult = Readonly<{
  channelId?: string
  id: string
  kind: 'action' | 'agent' | 'artifact' | 'channel' | 'message' | 'project' | 'settings' | 'task'
  label: string
  messageId?: string
  projectId?: string
  secondary: string
  taskId?: string
  threadRootMessageId?: string
  unavailablePrivateContent?: boolean
  workspaceId: string
}>

export type WorkspaceSearchPage = Readonly<{
  nextOffset?: number
  results: readonly WorkspaceSearchResult[]
}>

export type ArtifactLocation = Readonly<{
  externalHarnessId?: string
  reference?: string
  runtimeNodeId?: string
  type: 'object_store' | 'runtime_node' | 'external_harness'
}>

export type ArtifactSummary = Readonly<{
  agentId?: string
  availability: 'pending' | 'available' | 'unavailable' | 'quarantined' | 'failed'
  checksumSha256: string
  createdAt: string
  deletedAt?: string
  deletionState: 'active' | 'deleted'
  executionRef?: string
  filename: string
  id: string
  location: ArtifactLocation
  mediaType: string
  owner: PrincipalRef
  provenance: Readonly<Record<string, unknown>>
  retentionPolicy: 'ephemeral' | 'standard' | 'retain'
  sensitivity: 'workspace' | 'sensitive' | 'restricted'
  sizeBytes: number
  sourceArtifactRef: string
  sourcePrincipal: PrincipalRef
  taskId?: string
  /** A sealed name or text here did not open on this device; its placeholder is no one's words. */
  unopened?: true
  updatedAt: string
  version: number
  workspaceId: string
}>

/**
 * Content types the desktop local content store holds. `memory_entry`
 * (ADR 0012) is local-only for now: the cloud `ContentRefSummary` union and
 * its schema admit it when encrypted replica publication for memory lands.
 */
export type LocalContentType = ContentRefSummary['contentType'] | 'memory_entry'

/**
 * A workspace memory entry (ADR 0012, "Memory"): a short plain-text note owned
 * by exactly one workspace. The text is restricted local content held by the
 * desktop local content store under content type `memory_entry`; agent-written
 * entries arrive as `pending` proposals and become memory only when the user
 * accepts them.
 */
export type WorkspaceMemoryEntry = Readonly<{
  id: string
  workspaceId: string
  text: string
  source: 'user' | 'agent'
  /** Who created the entry, as the desktop store recorded it. Immutable. */
  origin: WorkspaceMemoryOrigin
  status: 'active' | 'pending'
  createdAt: string
  updatedAt: string
  revision: number
}>

/**
 * Where a memory entry came from (ADR 0012). The desktop store derives it from
 * the trusted path that created the entry, never from caller input: a note
 * written in Workspace settings is `user`; an agent proposal records the
 * harness run that submitted it. An agent entry stored before runs were
 * recorded is `provenance: 'unknown'` and stays so; nothing infers a run for it.
 */
export type WorkspaceMemoryOrigin =
  | Readonly<{ kind: 'user' }>
  | Readonly<{
      kind: 'agent'
      provenance: 'recorded'
      /** The harness family of the installation that ran, or null when it could not be resolved. */
      harnessId: string | null
      /** The agent profile the run launched with. */
      agentProfileId: string
      runtimeSessionId: string
      runId: string
    }>
  | Readonly<{ kind: 'agent'; provenance: 'unknown' }>

/** One authorized workspace's memory as the desktop store reports it. */
export type WorkspaceMemorySnapshot = Readonly<{
  /** Newest first (creation time, then id). */
  entries: readonly WorkspaceMemoryEntry[]
  /** The per-workspace launch-injection switch; on by default. */
  injectionEnabled: boolean
  /** Records present for the workspace that failed authentication and are
   *  therefore reported, never shown. */
  unreadable: number
}>

/** Workspace memory bounds; docs/specs/local-content.md is the contract. */
export const workspaceMemoryLimits = /* @__PURE__ */ Object.freeze({
  /** Characters per entry text (UTF-16 code units, as a textarea counts). */
  entryMaxChars: 2_000,
  /** Active plus pending entries one workspace may hold. */
  entriesPerWorkspace: 200,
  /** Pending agent proposals one workspace may hold at once. */
  pendingPerWorkspace: 20,
  /** UTF-8 bytes of the compiled launch preamble. */
  preambleMaxBytes: 16 * 1024,
})

/** Maximum UTF-16 code units in one serialized workspace SSE frame, including its blank line. */
export const MAX_WORKSPACE_EVENT_FRAME_LENGTH = 64 * 1024
